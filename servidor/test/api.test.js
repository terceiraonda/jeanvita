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
const { criarEntrega, taxaPorDistancia, servicosReais, haversineMetros } = require('../src/entrega');
// Serviços falsos: cada CEP fica a N km ao norte da pizzaria (CEP 09210360)
const kmPorCep = { '09210360': 0, '09015000': 3 };
const BASE = { lat: -23.64, lon: -46.53 };
const falsos = {
  viacep: async (cep) => (cep === '00000000' ? Promise.reject(Object.assign(new Error('CEP não encontrado. Confira os números.'), { status: 400 })) : { logradouro: `Rua ${cep}`, bairro: `Bairro ${cep}`, cidade: 'Santo André', uf: 'SP' }),
  geocodificar: async (q) => { const cep = /Rua (\d{8})/.exec(q)?.[1]; return cep && cep in kmPorCep ? { lat: BASE.lat + kmPorCep[cep] / 111.19, lon: BASE.lon } : null; },
};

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
  const entrega = criarEntrega(db, falsos);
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
    tipo: 'entrega', cep: '09015-000', numero: '10', complemento: 'ap 5', forma_pagamento: 'dinheiro', troco_para_centavos: 10000, cupom: 'vita10',
    itens: [{ produto_id: p1.id, tamanho: 'Grande', sabores: [p2.id], quantidade: 1, preco: 1 }],
  }, cli);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  // meio a meio = 6000; cupom 10% = 600; 3 km => taxa R$ 10,00
  assert.equal(r.body.subtotal_centavos, 6000);
  assert.equal(r.body.desconto_cupom_centavos, 600);
  assert.equal(r.body.taxa_entrega_centavos, 1000);
  assert.ok(Math.abs(r.body.distancia_m - 3000) < 5);
  assert.equal(r.body.endereco, 'Rua 09015000, 10 - ap 5, Bairro 09015000, Santo André-SP, CEP 09015-000');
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

test('API de entrega por CEP: calcula, usa cache, recusa além de 10 km e valida o painel', async () => {
  const calc = (cep) => api('POST', '/api/entrega/calcular', { cep }, cli);
  kmPorCep['01001000'] = 0.8; let r = await calc('01001-000');
  assert.equal(r.status, 200); assert.equal(r.body.taxa_centavos, 0); assert.equal(r.body.distancia_texto, '0,8 km'); assert.equal(r.body.bairro, 'Bairro 01001000');
  kmPorCep['09890000'] = 7; r = await calc('09890000');
  assert.equal(r.body.taxa_centavos, 1500);
  kmPorCep['13000000'] = 12; r = await calc('13000000');
  assert.equal(r.status, 400); assert.match(r.body.erro, /Ainda não entregamos/);
  kmPorCep['01001000'] = 9; r = await calc('01001000'); // já em cache: continua 0,8 km
  assert.equal(r.body.distancia_texto, '0,8 km');
  assert.equal((await calc('123')).status, 400);
  assert.equal((await calc('99999999')).status, 400); // sem localização no mapa
  assert.equal((await api('PUT', '/api/admin/config', { entrega_faixa1_ate_m: 6000 }, adm)).status, 400);
  assert.equal((await api('PUT', '/api/admin/config', { cep_loja: '123' }, adm)).status, 400);
  assert.equal((await api('PUT', '/api/admin/config', { entrega_limite_m: 15000 }, adm)).status, 200);
  const t = await api('POST', '/api/admin/entrega/testar', { cep: '09890-000' }, adm);
  assert.equal(t.status, 200); assert.equal(t.body.taxa_centavos, 1500);
  // pedido de entrega sem número é recusado
  assert.equal((await api('POST', '/api/pedidos', { tipo: 'entrega', cep: '09890000', forma_pagamento: 'pix', itens: [{ produto_id: p1.id, tamanho: 'Grande', quantidade: 1 }] }, cli)).status, 400);
});

test('bairro como plano B: se a rua não é achada no mapa, usa o centro do bairro', async () => {
  const db2 = openDb(':memory:');
  const consultas = [];
  const e = criarEntrega(db2, {
    viacep: async () => ({ logradouro: 'Rua Nova', bairro: 'Vila Linda', cidade: 'Santo André', uf: 'SP' }),
    geocodificar: async (q) => { consultas.push(q); return consultas.length <= 2 ? (q.startsWith('Rua Nova') && consultas.length === 1 ? { lat: -23.64, lon: -46.53 } : null) : { lat: -23.66, lon: -46.53 }; },
  });
  const r = await e.calcular('09000000', 1); // loja (rua achada) e destino (rua não achada -> bairro)
  assert.match(consultas[2], /^Vila Linda, Santo André, SP/);
  assert.ok(r.distancia_m > 2000 && r.distancia_m < 2400);
});

test('serviços reais: ViaCEP e Nominatim (resposta simulada)', async () => {
  const antes = global.fetch;
  try {
    let visto;
    global.fetch = async (url, o) => { visto = { url: String(url), o }; return { ok: true, status: 200, json: async () => ({ logradouro: 'Rua X', bairro: 'Y', localidade: 'Z', uf: 'SP' }) }; };
    assert.deepEqual(await servicosReais.viacep('09210360'), { logradouro: 'Rua X', bairro: 'Y', cidade: 'Z', uf: 'SP' });
    assert.match(visto.url, /viacep\.com\.br\/ws\/09210360\/json/);
    global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ erro: 'true' }) });
    await assert.rejects(servicosReais.viacep('99999999'), /CEP não encontrado/);
    global.fetch = async (url, o) => { visto = { url: String(url), o }; return { ok: true, json: async () => [{ lat: '-23.6', lon: '-46.5' }] }; };
    assert.deepEqual(await servicosReais.geocodificar('Rua X, Santo André'), { lat: -23.6, lon: -46.5 });
    assert.match(visto.url, /nominatim\.openstreetmap\.org\/search\?.*countrycodes=br/);
    assert.match(visto.o.headers['User-Agent'], /PizzariaApp/);
    global.fetch = async () => ({ ok: true, json: async () => [] });
    assert.equal(await servicosReais.geocodificar('nada'), null);
  } finally { global.fetch = antes; }
  assert.ok(Math.abs(haversineMetros({ lat: 0, lon: 0 }, { lat: 1, lon: 0 }) - 111195) < 100);
});
