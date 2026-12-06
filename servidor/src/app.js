const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { getConfig } = require('./db');
const { lojaAberta } = require('./horario');
const { calcularPedido, validarCupom, ErroPedido } = require('./pricing');
const { ErroEntrega, kmTexto, cepFormatado } = require('./entrega');

const STATUS = ['recebido', 'em_preparo', 'saiu_para_entrega', 'pronto_retirada', 'entregue', 'cancelado'];
const MENSAGENS = {
  recebido: 'Recebemos o seu pedido!',
  em_preparo: 'Seu pedido está sendo preparado 🍕',
  saiu_para_entrega: 'Seu pedido saiu para entrega 🛵',
  pronto_retirada: 'Seu pedido está pronto para retirada!',
  entregue: 'Pedido finalizado. Buon appetito!',
  cancelado: 'Seu pedido foi cancelado.',
};
const EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };

function createApp({ db, push, uploadsDir, entrega }) {
  const app = express();
  const secret = db.prepare("SELECT valor FROM config WHERE chave = 'jwt_secret'").get().valor;
  fs.mkdirSync(uploadsDir, { recursive: true });
  app.disable('x-powered-by');
  app.use(cors());
  app.use(express.json({ limit: '100kb' }));
  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' });
    next();
  });
  app.use('/uploads', express.static(uploadsDir, { setHeaders: (r) => r.set('Content-Disposition', 'inline') }));
  app.use('/admin', express.static(path.join(__dirname, '..', 'publico', 'admin')));
  app.use(express.static(path.join(__dirname, '..', 'publico', 'app'), { setHeaders: (r, f) => { if (f.endsWith('sw.js')) r.set('Cache-Control', 'no-cache'); } }));

  const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  const bool = (v) => (v ? 1 : 0);
  const sign = (payload, exp) => jwt.sign(payload, secret, { expiresIn: exp });

  // ---------- autenticação ----------
  const falhas = new Map(); // limitador simples de tentativas de login
  const bloqueado = (ip) => {
    const f = falhas.get(ip);
    return f && f.n >= 5 && Date.now() - f.t < 15 * 60 * 1000;
  };
  const adminAuth = (req, res, next) => {
    const token = (req.headers.authorization || '').replace(/^Bearer /, '') || req.query.token;
    try {
      const p = jwt.verify(token, secret);
      if (p.role !== 'admin') throw new Error();
      req.admin = p;
      next();
    } catch { res.status(401).json({ erro: 'Não autorizado.' }); }
  };
  const clienteAuth = (req, res, next) => {
    try {
      const p = jwt.verify((req.headers.authorization || '').replace(/^Bearer /, ''), secret);
      if (p.role !== 'cliente') throw new Error();
      const c = db.prepare('SELECT * FROM clientes WHERE id = ?').get(p.cid);
      if (!c) throw new Error();
      req.cliente = c;
      next();
    } catch { res.status(401).json({ erro: 'Faça login para continuar.' }); }
  };

  // ---------- tempo real (SSE) para o painel ----------
  const streams = new Set();
  const emitir = (evento, dados) => {
    for (const r of streams) r.write(`event: ${evento}\ndata: ${JSON.stringify(dados)}\n\n`);
  };

  // ---------- helpers de pedido ----------
  function pedidoCompleto(id) {
    const p = db.prepare('SELECT * FROM pedidos WHERE id = ?').get(id);
    if (!p) return null;
    p.itens = db.prepare('SELECT * FROM itens_pedido WHERE pedido_id = ?').all(id)
      .map((i) => ({ ...i, adicionais: JSON.parse(i.adicionais_json), adicionais_json: undefined }));
    return p;
  }

  // =====================================================
  // API PÚBLICA (app do cliente)
  // =====================================================
  app.get('/api/config', (req, res) => {
    const cfg = getConfig(db);
    res.json({
      nome: cfg.nome_loja, telefone: cfg.telefone_loja, endereco: cfg.endereco_loja,
      aberta: lojaAberta(cfg), horarios: JSON.parse(cfg.horarios),
      retirada_ativa: cfg.retirada_ativa === '1', entrega_ativa: cfg.entrega_ativa === '1',
      pedido_minimo_centavos: Number(cfg.pedido_minimo_centavos),
      pontos_por_real: Number(cfg.pontos_por_real), centavos_por_ponto: Number(cfg.centavos_por_ponto),
      formas_pagamento: ['dinheiro', 'cartao', 'pix'], pagamento_no_app: false,
      pix_chave: cfg.pix_chave,
      entrega_faixas: {
        faixa1_ate_m: Number(cfg.entrega_faixa1_ate_m), faixa2_ate_m: Number(cfg.entrega_faixa2_ate_m), faixa2_taxa_centavos: Number(cfg.entrega_faixa2_taxa_centavos),
        faixa3_taxa_centavos: Number(cfg.entrega_faixa3_taxa_centavos), limite_m: Number(cfg.entrega_limite_m),
      },
      vapid_public_key: push.publicKey,
    });
  });

  app.get('/api/cardapio', (req, res) => {
    const cats = db.prepare('SELECT * FROM categorias WHERE ativa = 1 ORDER BY ordem, id').all();
    for (const c of cats) {
      c.produtos = db.prepare('SELECT id, nome, descricao, imagem FROM produtos WHERE categoria_id = ? AND disponivel = 1 ORDER BY ordem, id').all(c.id);
      for (const p of c.produtos) p.tamanhos = db.prepare('SELECT nome, preco_centavos FROM tamanhos WHERE produto_id = ? ORDER BY preco_centavos').all(p.id);
      c.produtos = c.produtos.filter((p) => p.tamanhos.length);
    }
    res.json({
      categorias: cats.filter((c) => c.produtos.length),
      adicionais: db.prepare('SELECT id, nome, preco_centavos FROM adicionais WHERE disponivel = 1 ORDER BY nome').all(),
    });
  });

  app.post('/api/auth/cliente', h((req, res) => {
    const nome = String(req.body.nome || '').trim().slice(0, 80);
    const telefone = String(req.body.telefone || '').replace(/\D/g, '');
    if (nome.length < 2) return res.status(400).json({ erro: 'Informe seu nome.' });
    if (telefone.length < 10 || telefone.length > 13) return res.status(400).json({ erro: 'Telefone inválido.' });
    let c = db.prepare('SELECT * FROM clientes WHERE telefone = ?').get(telefone);
    if (!c) {
      const r = db.prepare('INSERT INTO clientes (nome, telefone) VALUES (?, ?)').run(nome, telefone);
      c = db.prepare('SELECT * FROM clientes WHERE id = ?').get(r.lastInsertRowid);
    }
    res.json({ token: sign({ role: 'cliente', cid: c.id }, '90d'), cliente: { id: c.id, nome: c.nome, telefone: c.telefone, pontos: c.pontos } });
  }));

  app.get('/api/cliente/me', clienteAuth, (req, res) => {
    const c = req.cliente;
    res.json({ id: c.id, nome: c.nome, telefone: c.telefone, pontos: c.pontos });
  });

  app.post('/api/cupons/validar', clienteAuth, h((req, res) => {
    const subtotal = Number(req.body.subtotal_centavos) || 0;
    const { cupom, desconto } = validarCupom(db, req.body.codigo, subtotal);
    res.json({ codigo: cupom.codigo, desconto_centavos: desconto });
  }));

  // Monta o endereço do pedido a partir do CEP (validado no servidor) + número e complemento
  const entregaDoPedido = async (req) => {
    if (req.body.tipo !== 'entrega') return null;
    const r = await entrega.calcular(req.body.cep, req.cliente.id);
    const numero = String(req.body.numero || '').trim().slice(0, 10);
    if (!numero) throw new ErroPedido('Informe o número do endereço.');
    const rua = String(req.body.rua || '').trim().slice(0, 100) || r.rua;
    if (rua.length < 3) throw new ErroPedido('Informe o nome da rua.');
    const compl = String(req.body.complemento || '').trim().slice(0, 60);
    return { ...r, endereco: `${rua}, ${numero}${compl ? ' - ' + compl : ''}, ${r.bairro}, ${r.cidade}-${r.uf}, CEP ${cepFormatado(r.cep)}` };
  };

  app.post('/api/entrega/calcular', clienteAuth, h(async (req, res) => {
    const r = await entrega.calcular(req.body.cep, req.cliente.id);
    res.json({ cep: r.cep, rua: r.rua, bairro: r.bairro, cidade: r.cidade, uf: r.uf, distancia_m: r.distancia_m, distancia_texto: kmTexto(r.distancia_m), taxa_centavos: r.taxa_centavos });
  }));

  app.post('/api/pedidos/calcular', clienteAuth, h(async (req, res) => {
    const r = calcularPedido(db, req.body, req.cliente, await entregaDoPedido(req));
    res.json({ distancia_m: r.distancia, subtotal_centavos: r.subtotal, taxa_entrega_centavos: r.taxa, desconto_cupom_centavos: r.descCupom, desconto_pontos_centavos: r.descPontos, total_centavos: r.total });
  }));

  app.post('/api/pedidos', clienteAuth, h(async (req, res) => {
    const cfg = getConfig(db);
    if (!lojaAberta(cfg)) return res.status(409).json({ erro: 'A pizzaria está fechada no momento.' });
    const ent = await entregaDoPedido(req);
    const id = db.transaction(() => {
      const cliente = db.prepare('SELECT * FROM clientes WHERE id = ?').get(req.cliente.id);
      const r = calcularPedido(db, req.body, cliente, ent);
      const ganhos = Math.floor((r.subtotal - r.descCupom - r.descPontos) / 100) * Number(cfg.pontos_por_real);
      const ins = db.prepare(`INSERT INTO pedidos (cliente_id, tipo, status, distancia_m, endereco, nome_cliente, telefone,
        forma_pagamento, troco_para_centavos, subtotal_centavos, taxa_entrega_centavos, desconto_cupom_centavos, desconto_pontos_centavos,
        total_centavos, cupom_codigo, pontos_usados, pontos_ganhos, observacao)
        VALUES (?,?, 'recebido', ?,?,?,?, ?,?,?,?,?,?, ?,?,?,?,?)`).run(
        cliente.id, req.body.tipo, r.distancia, r.endereco, cliente.nome, cliente.telefone,
        req.body.forma_pagamento, r.troco, r.subtotal, r.taxa, r.descCupom, r.descPontos,
        r.total, r.cupom?.codigo ?? null, r.pontosUsados, ganhos, String(req.body.observacao || '').slice(0, 300));
      const pid = ins.lastInsertRowid;
      const insItem = db.prepare('INSERT INTO itens_pedido (pedido_id, produto_nome, tamanho, quantidade, preco_unit_centavos, adicionais_json, observacao) VALUES (?,?,?,?,?,?,?)');
      for (const i of r.itens) insItem.run(pid, i.produto_nome, i.tamanho, i.quantidade, i.preco_unit_centavos, JSON.stringify(i.adicionais), i.observacao);
      if (r.cupom) db.prepare('UPDATE cupons SET usos = usos + 1 WHERE id = ?').run(r.cupom.id);
      if (r.pontosUsados) db.prepare('UPDATE clientes SET pontos = pontos - ? WHERE id = ?').run(r.pontosUsados, cliente.id);
      return pid;
    })();
    const pedido = pedidoCompleto(id);
    emitir('pedido', { id, status: pedido.status, novo: true });
    res.status(201).json(pedido);
  }));

  app.get('/api/pedidos', clienteAuth, (req, res) => {
    const ids = db.prepare('SELECT id FROM pedidos WHERE cliente_id = ? ORDER BY id DESC LIMIT 30').all(req.cliente.id);
    res.json(ids.map((r) => pedidoCompleto(r.id)));
  });
  app.get('/api/pedidos/:id', clienteAuth, (req, res) => {
    const p = pedidoCompleto(Number(req.params.id));
    if (!p || p.cliente_id !== req.cliente.id) return res.status(404).json({ erro: 'Pedido não encontrado.' });
    res.json(p);
  });

  app.post('/api/push/inscrever', clienteAuth, (req, res) => {
    const { endpoint, keys } = req.body.subscription || {};
    if (!endpoint || !keys?.p256dh || !keys?.auth || !/^https:\/\//.test(endpoint)) return res.status(400).json({ erro: 'Inscrição inválida.' });
    db.prepare(`INSERT INTO push_subs (cliente_id, endpoint, p256dh, auth) VALUES (?,?,?,?)
      ON CONFLICT(endpoint) DO UPDATE SET cliente_id = excluded.cliente_id, p256dh = excluded.p256dh, auth = excluded.auth`)
      .run(req.cliente.id, endpoint, keys.p256dh, keys.auth);
    res.status(201).json({ ok: true });
  });
  app.post('/api/push/cancelar', clienteAuth, (req, res) => {
    db.prepare('DELETE FROM push_subs WHERE endpoint = ? AND cliente_id = ?').run(String(req.body.endpoint || ''), req.cliente.id);
    res.json({ ok: true });
  });

  // =====================================================
  // API ADMIN
  // =====================================================
  app.post('/api/admin/login', h((req, res) => {
    if (bloqueado(req.ip)) return res.status(429).json({ erro: 'Muitas tentativas. Tente novamente em 15 minutos.' });
    const a = db.prepare('SELECT * FROM admins WHERE email = ?').get(String(req.body.email || '').toLowerCase().trim());
    // compara sempre para não revelar se o e-mail existe
    const ok = bcrypt.compareSync(String(req.body.senha || ''), a ? a.senha_hash : '$2a$10$invalidinvalidinvalidinvaliduO7q6JkF0gQ7yS8Yl6o3Jx3m0b0K2');
    if (!a || !ok) {
      const f = falhas.get(req.ip) || { n: 0, t: Date.now() };
      falhas.set(req.ip, { n: f.n + 1, t: Date.now() });
      return res.status(401).json({ erro: 'E-mail ou senha incorretos.' });
    }
    falhas.delete(req.ip);
    res.json({ token: sign({ role: 'admin', id: a.id }, '12h'), email: a.email });
  }));

  const admin = express.Router();
  admin.use(adminAuth);
  app.use('/api/admin', admin);

  admin.post('/senha', h((req, res) => {
    const a = db.prepare('SELECT * FROM admins WHERE id = ?').get(req.admin.id);
    if (!bcrypt.compareSync(String(req.body.senha_atual || ''), a.senha_hash)) return res.status(400).json({ erro: 'Senha atual incorreta.' });
    const nova = String(req.body.senha_nova || '');
    if (nova.length < 8) return res.status(400).json({ erro: 'A nova senha deve ter ao menos 8 caracteres.' });
    db.prepare('UPDATE admins SET senha_hash = ? WHERE id = ?').run(bcrypt.hashSync(nova, 10), a.id);
    res.json({ ok: true });
  }));

  // CRUD genérico para tabelas simples
  function crud(rota, tabela, campos, ordem) {
    admin.get(`/${rota}`, (req, res) => res.json(db.prepare(`SELECT * FROM ${tabela} ORDER BY ${ordem}`).all()));
    const valores = (b) => campos.map(([nome, tipo]) => {
      let v = b[nome];
      if (tipo === 'texto') { v = String(v ?? '').trim(); if (!v) throw new ErroPedido(`Campo obrigatório: ${nome}`); }
      else if (tipo === 'textoOpc') v = v == null || v === '' ? null : String(v).trim();
      else if (tipo === 'int') { v = Number(v); if (!Number.isInteger(v) || v < 0) throw new ErroPedido(`Valor inválido: ${nome}`); }
      else if (tipo === 'intOpc') { if (v == null || v === '') v = null; else { v = Number(v); if (!Number.isInteger(v) || v < 0) throw new ErroPedido(`Valor inválido: ${nome}`); } }
      else if (tipo === 'bool') v = bool(v);
      return v;
    });
    admin.post(`/${rota}`, h((req, res) => {
      const r = db.prepare(`INSERT INTO ${tabela} (${campos.map((c) => c[0]).join(',')}) VALUES (${campos.map(() => '?').join(',')})`).run(...valores(req.body));
      res.status(201).json(db.prepare(`SELECT * FROM ${tabela} WHERE id = ?`).get(r.lastInsertRowid));
    }));
    admin.put(`/${rota}/:id`, h((req, res) => {
      const r = db.prepare(`UPDATE ${tabela} SET ${campos.map((c) => `${c[0]} = ?`).join(',')} WHERE id = ?`).run(...valores(req.body), req.params.id);
      if (!r.changes) return res.status(404).json({ erro: 'Não encontrado.' });
      res.json(db.prepare(`SELECT * FROM ${tabela} WHERE id = ?`).get(req.params.id));
    }));
    admin.delete(`/${rota}/:id`, h((req, res) => {
      db.prepare(`DELETE FROM ${tabela} WHERE id = ?`).run(req.params.id);
      res.json({ ok: true });
    }));
  }
  crud('categorias', 'categorias', [['nome', 'texto'], ['ordem', 'int'], ['meio_a_meio', 'bool'], ['ativa', 'bool']], 'ordem, id');
  crud('adicionais', 'adicionais', [['nome', 'texto'], ['preco_centavos', 'int'], ['disponivel', 'bool']], 'nome');
  crud('cupons', 'cupons', [['codigo', 'texto'], ['tipo', 'texto'], ['valor', 'int'], ['minimo_centavos', 'int'], ['usos_max', 'intOpc'], ['validade', 'textoOpc'], ['ativo', 'bool']], 'id DESC');

  // Produtos (com tamanhos e upload de imagem)
  const upload = multer({
    storage: multer.diskStorage({
      destination: uploadsDir,
      filename: (req, file, cb) => cb(null, crypto.randomBytes(12).toString('hex') + EXT[file.mimetype]),
    }),
    limits: { fileSize: 3 * 1024 * 1024 },
    fileFilter: (req, file, cb) => cb(EXT[file.mimetype] ? null : new ErroPedido('Envie uma imagem JPG, PNG ou WEBP.'), !!EXT[file.mimetype]),
  });
  const produtoComTamanhos = (p) => ({ ...p, tamanhos: db.prepare('SELECT id, nome, preco_centavos FROM tamanhos WHERE produto_id = ? ORDER BY preco_centavos').all(p.id) });

  admin.get('/produtos', (req, res) => {
    res.json(db.prepare('SELECT * FROM produtos ORDER BY categoria_id, ordem, id').all().map(produtoComTamanhos));
  });
  function salvarProduto(id, b) {
    const nome = String(b.nome || '').trim();
    if (!nome) throw new ErroPedido('Informe o nome do produto.');
    if (!db.prepare('SELECT 1 FROM categorias WHERE id = ?').get(b.categoria_id)) throw new ErroPedido('Categoria inválida.');
    const tams = Array.isArray(b.tamanhos) ? b.tamanhos : [];
    if (!tams.length) throw new ErroPedido('Cadastre ao menos um tamanho/preço.');
    for (const t of tams) {
      if (!String(t.nome || '').trim() || !Number.isInteger(t.preco_centavos) || t.preco_centavos < 0) throw new ErroPedido('Tamanho ou preço inválido.');
    }
    return db.transaction(() => {
      const vals = [b.categoria_id, nome, String(b.descricao || '').trim(), bool(b.disponivel), Number(b.ordem) || 0];
      if (id) db.prepare('UPDATE produtos SET categoria_id=?, nome=?, descricao=?, disponivel=?, ordem=? WHERE id=?').run(...vals, id);
      else id = db.prepare('INSERT INTO produtos (categoria_id, nome, descricao, disponivel, ordem) VALUES (?,?,?,?,?)').run(...vals).lastInsertRowid;
      db.prepare('DELETE FROM tamanhos WHERE produto_id = ?').run(id);
      for (const t of tams) db.prepare('INSERT INTO tamanhos (produto_id, nome, preco_centavos) VALUES (?,?,?)').run(id, String(t.nome).trim(), t.preco_centavos);
      return id;
    })();
  }
  admin.post('/produtos', h((req, res) => {
    const id = salvarProduto(null, req.body);
    res.status(201).json(produtoComTamanhos(db.prepare('SELECT * FROM produtos WHERE id = ?').get(id)));
  }));
  admin.put('/produtos/:id', h((req, res) => {
    if (!db.prepare('SELECT 1 FROM produtos WHERE id = ?').get(req.params.id)) return res.status(404).json({ erro: 'Não encontrado.' });
    salvarProduto(Number(req.params.id), req.body);
    res.json(produtoComTamanhos(db.prepare('SELECT * FROM produtos WHERE id = ?').get(req.params.id)));
  }));
  admin.delete('/produtos/:id', h((req, res) => {
    db.prepare('DELETE FROM produtos WHERE id = ?').run(req.params.id);
    res.json({ ok: true });
  }));
  admin.post('/produtos/:id/imagem', upload.single('imagem'), h((req, res) => {
    if (!req.file) return res.status(400).json({ erro: 'Nenhuma imagem enviada.' });
    const p = db.prepare('SELECT imagem FROM produtos WHERE id = ?').get(req.params.id);
    if (!p) { fs.unlink(req.file.path, () => {}); return res.status(404).json({ erro: 'Produto não encontrado.' }); }
    if (p.imagem) fs.unlink(path.join(uploadsDir, path.basename(p.imagem)), () => {});
    db.prepare('UPDATE produtos SET imagem = ? WHERE id = ?').run(`/uploads/${req.file.filename}`, req.params.id);
    res.json({ imagem: `/uploads/${req.file.filename}` });
  }));

  // Configurações
  admin.get('/config', (req, res) => {
    const { jwt_secret, vapid_private, ...cfg } = getConfig(db); // nunca expor segredos
    res.json({ ...cfg, horarios: JSON.parse(cfg.horarios) });
  });
  admin.put('/config', h((req, res) => {
    const b = req.body;
    const set = db.prepare('INSERT OR REPLACE INTO config (chave, valor) VALUES (?, ?)');
    const textos = ['nome_loja', 'telefone_loja', 'endereco_loja', 'pix_chave'];
    const inteiros = ['pedido_minimo_centavos', 'pontos_por_real', 'centavos_por_ponto', 'entrega_faixa1_ate_m', 'entrega_faixa2_ate_m', 'entrega_faixa2_taxa_centavos', 'entrega_faixa3_taxa_centavos', 'entrega_limite_m'];
    db.transaction(() => {
      for (const k of textos) if (b[k] !== undefined) set.run(k, String(b[k]).trim().slice(0, 200));
      for (const k of inteiros) if (b[k] !== undefined) {
        const n = Number(b[k]);
        if (!Number.isInteger(n) || n < 0 || (k === 'centavos_por_ponto' && n < 1)) throw new ErroPedido(`Valor inválido: ${k}`);
        set.run(k, String(n));
      }
      if (b.cep_loja !== undefined) {
        const cep = String(b.cep_loja).replace(/\D/g, '');
        if (cep.length !== 8) throw new ErroPedido('CEP da pizzaria inválido (8 números).');
        set.run('cep_loja', cep);
      }
      const novo = { ...getConfig(db), ...Object.fromEntries(inteiros.filter((k) => b[k] !== undefined).map((k) => [k, String(b[k])])) };
      if (!(Number(novo.entrega_faixa1_ate_m) < Number(novo.entrega_faixa2_ate_m) && Number(novo.entrega_faixa2_ate_m) < Number(novo.entrega_limite_m))) throw new ErroPedido('As distâncias devem crescer: grátis até < faixa 2 até < limite.');
      if (b.loja_aberta_manual !== undefined) {
        if (!['auto', 'aberta', 'fechada'].includes(b.loja_aberta_manual)) throw new ErroPedido('Modo inválido.');
        set.run('loja_aberta_manual', b.loja_aberta_manual);
      }
      for (const k of ['retirada_ativa', 'entrega_ativa']) if (b[k] !== undefined) set.run(k, b[k] ? '1' : '0');
      if (b.horarios !== undefined) {
        const ok = Array.isArray(b.horarios) && b.horarios.length === 7 && b.horarios.every((d) => d === null || (/^\d{2}:\d{2}$/.test(d.abre) && /^\d{2}:\d{2}$/.test(d.fecha)));
        if (!ok) throw new ErroPedido('Horários inválidos.');
        set.run('horarios', JSON.stringify(b.horarios));
      }
    })();
    const { jwt_secret, vapid_private, ...cfg } = getConfig(db);
    res.json({ ...cfg, horarios: JSON.parse(cfg.horarios) });
  }));

  admin.post('/entrega/testar', h(async (req, res) => {
    const r = await entrega.calcular(req.body.cep, 0);
    res.json({ rua: r.rua, bairro: r.bairro, cidade: r.cidade, uf: r.uf, distancia_texto: kmTexto(r.distancia_m), taxa_centavos: r.taxa_centavos });
  }));

  // Pedidos
  admin.get('/pedidos', (req, res) => {
    const st = String(req.query.status || '');
    const filtro = st === 'ativos' ? "WHERE status NOT IN ('entregue','cancelado')" : STATUS.includes(st) ? 'WHERE status = ?' : '';
    const ids = db.prepare(`SELECT id FROM pedidos ${filtro} ORDER BY id DESC LIMIT 200`).all(...(STATUS.includes(st) ? [st] : []));
    res.json(ids.map((r) => pedidoCompleto(r.id)));
  });
  admin.patch('/pedidos/:id/status', h(async (req, res) => {
    const { status } = req.body;
    if (!STATUS.includes(status)) return res.status(400).json({ erro: 'Status inválido.' });
    const p = db.prepare('SELECT * FROM pedidos WHERE id = ?').get(req.params.id);
    if (!p) return res.status(404).json({ erro: 'Pedido não encontrado.' });
    if (['entregue', 'cancelado'].includes(p.status)) return res.status(409).json({ erro: 'Este pedido já foi encerrado.' });
    if (status === 'saiu_para_entrega' && p.tipo !== 'entrega') return res.status(400).json({ erro: 'Pedido de retirada não sai para entrega.' });
    if (status === 'pronto_retirada' && p.tipo !== 'retirada') return res.status(400).json({ erro: 'Pedido de entrega não fica pronto para retirada.' });
    db.transaction(() => {
      db.prepare("UPDATE pedidos SET status = ?, atualizado_em = datetime('now') WHERE id = ?").run(status, p.id);
      if (status === 'entregue') {
        db.prepare("UPDATE pedidos SET pagamento_status = 'pago' WHERE id = ?").run(p.id);
        db.prepare('UPDATE clientes SET pontos = pontos + ? WHERE id = ?').run(p.pontos_ganhos, p.cliente_id);
      }
      if (status === 'cancelado') { // devolve pontos e uso de cupom
        db.prepare('UPDATE clientes SET pontos = pontos + ? WHERE id = ?').run(p.pontos_usados, p.cliente_id);
        if (p.cupom_codigo) db.prepare('UPDATE cupons SET usos = MAX(usos - 1, 0) WHERE codigo = ?').run(p.cupom_codigo);
      }
    })();
    emitir('pedido', { id: p.id, status });
    push.enviarParaCliente(p.cliente_id, {
      titulo: getConfig(db).nome_loja, corpo: `Pedido #${p.id}: ${MENSAGENS[status]}`, url: `/?pedido=${p.id}`,
    }).catch(() => {});
    res.json(pedidoCompleto(p.id));
  }));

  admin.get('/stream', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders();
    res.write('retry: 3000\n\n');
    streams.add(res);
    const beat = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { clearInterval(beat); streams.delete(res); });
  });

  admin.get('/relatorios', (req, res) => {
    const dia = /^\d{4}-\d{2}-\d{2}$/.test(req.query.de || '') ? req.query.de : new Date().toISOString().slice(0, 10);
    const ate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.ate || '') ? req.query.ate : dia;
    const base = "FROM pedidos WHERE status != 'cancelado' AND date(datetime(criado_em, '-3 hours')) BETWEEN ? AND ?";
    const resumo = db.prepare(`SELECT COUNT(*) pedidos, COALESCE(SUM(total_centavos),0) faturamento ${base}`).get(dia, ate);
    res.json({
      de: dia, ate,
      pedidos: resumo.pedidos, faturamento_centavos: resumo.faturamento,
      ticket_medio_centavos: resumo.pedidos ? Math.round(resumo.faturamento / resumo.pedidos) : 0,
      por_pagamento: db.prepare(`SELECT forma_pagamento, COUNT(*) pedidos, SUM(total_centavos) total_centavos ${base} GROUP BY forma_pagamento`).all(dia, ate),
      por_tipo: db.prepare(`SELECT tipo, COUNT(*) pedidos, SUM(total_centavos) total_centavos ${base} GROUP BY tipo`).all(dia, ate),
      mais_vendidos: db.prepare(`SELECT i.produto_nome nome, SUM(i.quantidade) quantidade FROM itens_pedido i JOIN pedidos p ON p.id = i.pedido_id
        WHERE p.status != 'cancelado' AND date(datetime(p.criado_em, '-3 hours')) BETWEEN ? AND ? GROUP BY i.produto_nome ORDER BY quantidade DESC LIMIT 10`).all(dia, ate),
    });
  });

  // ---------- erros ----------
  app.use('/api', (req, res) => res.status(404).json({ erro: 'Rota não encontrada.' }));
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    if (err instanceof ErroPedido || err instanceof ErroEntrega) return res.status(err.status).json({ erro: err.message });
    if (err instanceof multer.MulterError) return res.status(400).json({ erro: err.code === 'LIMIT_FILE_SIZE' ? 'Imagem maior que 3 MB.' : 'Falha no envio da imagem.' });
    if (err.errcode === 2067 || err.errcode === 1555 || /UNIQUE constraint/.test(err.message || '')) return res.status(409).json({ erro: 'Já existe um registro com esse valor.' });
    if (/constraint/i.test(err.message || '')) return res.status(400).json({ erro: 'Dados inválidos.' });
    console.error(err);
    res.status(500).json({ erro: 'Erro interno do servidor.' });
  });
  return app;
}

module.exports = { createApp, STATUS };
