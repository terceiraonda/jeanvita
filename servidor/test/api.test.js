const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const { openDb } = require('../src/db');
const { criarPush } = require('../src/push');
const { createApp } = require('../src/app');
const { lojaAberta } = require('../src/horario');
const { criarEntrega, taxaPorDistancia } = require('../src/entrega');
let kmFalso = 3; // distância devolvida pelo "Google" falso

let server, base, db, adm, cli, tmp;
const api = async (method, url, body, token) => {
  const r = await fetch(base + url, {
    method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => null) };
};

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pz-'));
  db = openDb(':memory:');
  db.prepare("UPDATE config SET valor = 'aberta' WHERE chave = 'loja_aberta_manual'").run();
  db.prepare('INSERT INTO admins (email, senha_hash) VALUES (?, ?)').run('a@a.com', bcrypt.hashSync('senhaforte1', 4));
  db.prepare("UPDATE config SET valor = 'Rua da Pizzaria, 1, Campinas' WHERE chave = 'endereco_loja'").run();
  db.prepare("UPDATE config SET valor = 'Campinas - SP' WHERE chave = 'cidade_uf'").run();
  const entrega = criarEntrega(db, async () => Math.round(kmFalso * 1000));
  const app = createApp({ db, push: criarPush(db), uploadsDir: tmp, entrega });
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
  adm = (await api('POST', '/api/admin/login', { email: 'a@a.com', senha: 'senhaforte1' })).body.token;
});
after(() => { server.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('admin: rotas exigem login e login errado falha', async () => {
  assert.equal((await api('GET', '/api/admin/produtos')).status, 401);
  assert.equal((await api('POST', '/api/admin/login', { email: 'a@a.com', senha: 'errada' })).status, 401);
  assert.ok(adm);
});

test('admin cadastra categoria, produtos, bairro, cupom', async () => {
  const cat = (await api('POST', '/api/admin/categorias', { nome: 'Pizzas', ordem: 1, meio_a_meio: true, ativa: true }, adm)).body;
  const mk = async (nome, p) => (await api('POST', '/api/admin/produtos', { categoria_id: cat.id, nome, disponivel: true, tamanhos: [{ nome: 'Grande', preco_centavos: p }] }, adm)).body;
  global.p1 = await mk('Margherita', 5000);
  global.p2 = await mk('Quatro Queijos', 6000);
  assert.equal((await api('POST', '/api/admin/produtos', { categoria_id: cat.id, nome: 'X', tamanhos: [] }, adm)).status, 400);
  await api('POST', '/api/admin/cupons', { codigo: 'VITA10', tipo: 'percentual', valor: 10, minimo_centavos: 0, ativo: true }, adm);
  const menu = (await api('GET', '/api/cardapio')).body;
  assert.equal(menu.categorias[0].produtos.length, 2);
});

test('cliente: login, pedido meio a meio com cupom e preço calculado no servidor', async () => {
  const l = await api('POST', '/api/auth/cliente', { nome: 'Maria', telefone: '(11) 91234-5678' });
  cli = l.body.token;
  const r = await api('POST', '/api/pedidos', {
    tipo: 'entrega', endereco: 'Rua A, 10, Centro', forma_pagamento: 'dinheiro', troco_para_centavos: 10000, cupom: 'vita10',
    itens: [{ produto_id: p1.id, tamanho: 'Grande', sabores: [p2.id], quantidade: 1, preco: 1 }],
  }, cli);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  // meio a meio = 6000; cupom 10% = 600; 3 km => taxa R$ 10,00
  assert.equal(r.body.subtotal_centavos, 6000);
  assert.equal(r.body.desconto_cupom_centavos, 600);
  assert.equal(r.body.taxa_entrega_centavos, 1000);
  assert.equal(r.body.distancia_m, 3000);
  assert.equal(r.body.total_centavos, 6400);
  assert.match(r.body.itens[0].produto_nome, /1\/2 Margherita \+ 1\/2 Quatro Queijos/);
  global.pedidoId = r.body.id;
});

test('pedido inválido é rejeitado', async () => {
  const bad = (b) => api('POST', '/api/pedidos', b, cli);
  const it = [{ produto_id: p1.id, tamanho: 'Grande', quantidade: 1 }];
  assert.equal((await bad({ tipo: 'entrega', forma_pagamento: 'pix', itens: it })).status, 400); // sem endereço
  assert.equal((await bad({ tipo: 'retirada', forma_pagamento: 'cheque', itens: it })).status, 400);
  assert.equal((await bad({ tipo: 'retirada', forma_pagamento: 'pix', itens: [{ ...it[0], quantidade: -1 }] })).status, 400);
  assert.equal((await bad({ tipo: 'retirada', forma_pagamento: 'pix', itens: it, cupom: 'NAOEXISTE' })).status, 400);
  assert.equal((await bad({ tipo: 'retirada', forma_pagamento: 'pix', itens: it, pontos_usar: 50 })).status, 400);
  assert.equal((await api('POST', '/api/pedidos', {}, undefined)).status, 401);
});

test('status: push/entrega gera pontos; retirada não sai para entrega; cliente não vê pedido alheio', async () => {
  assert.equal((await api('PATCH', `/api/admin/pedidos/${pedidoId}/status`, { status: 'pronto_retirada' }, adm)).status, 400);
  assert.equal((await api('PATCH', `/api/admin/pedidos/${pedidoId}/status`, { status: 'saiu_para_entrega' }, adm)).status, 200);
  assert.equal((await api('PATCH', `/api/admin/pedidos/${pedidoId}/status`, { status: 'entregue' }, adm)).status, 200);
  assert.equal((await api('PATCH', `/api/admin/pedidos/${pedidoId}/status`, { status: 'em_preparo' }, adm)).status, 409);
  const me = (await api('GET', '/api/cliente/me', null, cli)).body;
  assert.equal(me.pontos, 54); // (6000-600)/100 * 1
  const outro = (await api('POST', '/api/auth/cliente', { nome: 'João', telefone: '11999990000' })).body.token;
  assert.equal((await api('GET', `/api/pedidos/${pedidoId}`, null, outro)).status, 404);
  const rel = (await api('GET', '/api/admin/relatorios', null, adm)).body;
  assert.equal(rel.pedidos, 1);
  assert.equal(rel.faturamento_centavos, 6400);
});

test('resgate de pontos e cancelamento devolve pontos', async () => {
  const r = await api('POST', '/api/pedidos', { tipo: 'retirada', forma_pagamento: 'pix', pontos_usar: 50, itens: [{ produto_id: p1.id, tamanho: 'Grande', quantidade: 1 }] }, cli);
  assert.equal(r.status, 201);
  assert.equal(r.body.desconto_pontos_centavos, 500);
  assert.equal((await api('GET', '/api/cliente/me', null, cli)).body.pontos, 4);
  await api('PATCH', `/api/admin/pedidos/${r.body.id}/status`, { status: 'cancelado' }, adm);
  assert.equal((await api('GET', '/api/cliente/me', null, cli)).body.pontos, 54);
});

test('config admin não vaza segredos; loja fechada bloqueia pedido', async () => {
  const c = (await api('GET', '/api/admin/config', null, adm)).body;
  assert.equal(c.jwt_secret, undefined);
  assert.equal(c.vapid_private, undefined);
  assert.equal((await api('GET', '/api/config')).body.vapid_private, undefined);
  await api('PUT', '/api/admin/config', { loja_aberta_manual: 'fechada' }, adm);
  const r = await api('POST', '/api/pedidos', { tipo: 'retirada', forma_pagamento: 'pix', itens: [{ produto_id: p1.id, tamanho: 'Grande', quantidade: 1 }] }, cli);
  assert.equal(r.status, 409);
});

test('horário de funcionamento (inclui virada da meia-noite)', () => {
  const h = Array(7).fill({ abre: '18:00', fecha: '02:00' });
  const cfg = { loja_aberta_manual: 'auto', horarios: JSON.stringify(h) };
  assert.equal(lojaAberta(cfg, new Date('2026-12-07T01:00:00Z')), true);  // 22h SP
  assert.equal(lojaAberta(cfg, new Date('2026-12-07T21:30:00Z')), true);  // 18:30 SP
  assert.equal(lojaAberta(cfg, new Date('2026-12-07T03:00:00Z')), true);  // 00:00 SP (turno anterior)
  assert.equal(lojaAberta(cfg, new Date('2026-12-07T15:00:00Z')), false); // 12h SP
});

test('entradas estranhas não derrubam o servidor; cupom duplicado dá 409', async () => {
  const it = (extra) => [{ produto_id: p1.id, tamanho: 'Grande', quantidade: 1, ...extra }];
  await api('PUT', '/api/admin/config', { loja_aberta_manual: 'aberta' }, adm);
  assert.equal((await api('POST', '/api/pedidos', { tipo: 'retirada', forma_pagamento: 'pix', itens: [{ produto_id: { x: 1 }, tamanho: 'Grande', quantidade: 1 }] }, cli)).status, 400);
  assert.equal((await api('POST', '/api/pedidos', { tipo: 'retirada', forma_pagamento: 'pix', itens: it({ tamanho: ['a'] }) }, cli)).status, 400);
  assert.equal((await api('POST', '/api/admin/cupons', { codigo: 'VITA10', tipo: 'valor', valor: 5, minimo_centavos: 0, ativo: true }, adm)).status, 409);
});

test('faixas de entrega: grátis até 1 km, R$10 até 5 km, R$15 até 10 km, acima não entrega', () => {
  const cfg = { entrega_faixa1_ate_m: '1000', entrega_faixa2_ate_m: '5000', entrega_faixa2_taxa_centavos: '1000', entrega_faixa3_taxa_centavos: '1500', entrega_limite_m: '10000' };
  const t = (m) => taxaPorDistancia(cfg, m);
  assert.equal(t(0), 0); assert.equal(t(1000), 0);
  assert.equal(t(1001), 1000); assert.equal(t(5000), 1000);
  assert.equal(t(5001), 1500); assert.equal(t(10000), 1500);
  assert.throws(() => t(10001), /Ainda não entregamos/);
});

test('API de entrega: calcula, usa cache, recusa além de 10 km e valida faixas no painel', async () => {
  const calc = async (endereco) => api('POST', '/api/entrega/calcular', { endereco }, cli);
  kmFalso = 0.8; let r = await calc('Av. Brasil, 500, Taquaral');
  assert.equal(r.status, 200); assert.equal(r.body.taxa_centavos, 0); assert.equal(r.body.distancia_texto, '0,8 km');
  kmFalso = 7; r = await calc('Rua Longe, 99, Distrito');
  assert.equal(r.body.taxa_centavos, 1500);
  kmFalso = 12; r = await calc('Rua Muito Longe, 1, Outra Cidade');
  assert.equal(r.status, 400); assert.match(r.body.erro, /Ainda não entregamos/);
  kmFalso = 1; r = await calc('av. brasil,   500, TAQUARAL'); // mesmo endereço (cache): continua 0,8 km
  assert.equal(r.body.distancia_texto, '0,8 km');
  assert.equal((await calc('curto')).status, 400);
  assert.equal((await api('PUT', '/api/admin/config', { entrega_faixa1_ate_m: 6000 }, adm)).status, 400);
  assert.equal((await api('PUT', '/api/admin/config', { entrega_limite_m: 15000 }, adm)).status, 200);
  assert.equal((await api('POST', '/api/admin/entrega/testar', { endereco: 'Rua X, 10, Centro' }, adm)).status, 200);
});

test('Google Routes: lê a resposta e trata erros sem chave', async () => {
  const antes = global.fetch;
  process.env.GOOGLE_MAPS_API_KEY = 'chave-falsa';
  const { criarEntrega: criar } = require('../src/entrega');
  const db2 = openDb(':memory:');
  db2.prepare("UPDATE config SET valor = 'Rua A, 1' WHERE chave = 'endereco_loja'").run();
  db2.prepare("UPDATE config SET valor = 'Campinas - SP' WHERE chave = 'cidade_uf'").run();
  try {
    let corpo;
    global.fetch = async (url, o) => { corpo = JSON.parse(o.body); assert.equal(o.headers['X-Goog-Api-Key'], 'chave-falsa'); return { ok: true, json: async () => [{ originIndex: 0, destinationIndex: 0, condition: 'ROUTE_EXISTS', distanceMeters: 2345 }] }; };
    const e = criar(db2);
    assert.equal((await e.calcular('Rua B, 20, Bairro', 1)).distancia_m, 2345);
    assert.match(corpo.destinations[0].waypoint.address, /Rua B, 20, Bairro, Campinas - SP, Brasil/);
    global.fetch = async () => ({ ok: true, json: async () => [{ condition: 'ROUTE_NOT_FOUND' }] });
    await assert.rejects(criar(db2).calcular('Rua Inexistente, 9999, Bairro', 1), /Não encontramos esse endereço/);
    global.fetch = async () => ({ ok: false, status: 403, text: async () => 'x' });
    await assert.rejects(criar(db2).calcular('Rua C, 30, Bairro', 1), /Não foi possível calcular/);
    delete process.env.GOOGLE_MAPS_API_KEY;
    await assert.rejects(criar(db2).calcular('Rua D, 40, Bairro', 1), /não configurado/);
  } finally { global.fetch = antes; delete process.env.GOOGLE_MAPS_API_KEY; }
});
