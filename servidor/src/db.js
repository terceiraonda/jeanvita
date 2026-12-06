// Usa o SQLite embutido no Node (node:sqlite, Node 22.5+): não precisa compilar nada.
const { DatabaseSync } = require('node:sqlite');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

const HORARIOS_PADRAO = [
  null,
  { abre: '18:00', fecha: '23:30' },
  { abre: '18:00', fecha: '23:30' },
  { abre: '18:00', fecha: '23:30' },
  { abre: '18:00', fecha: '23:30' },
  { abre: '18:00', fecha: '23:59' },
  { abre: '18:00', fecha: '23:59' },
];
// índice 0 = domingo
HORARIOS_PADRAO[0] = { abre: '18:00', fecha: '23:00' };

const CONFIG_PADRAO = {
  nome_loja: 'Pizzaria Vita La Mia Vita',
  telefone_loja: '',
  endereco_loja: '',
  horarios: JSON.stringify(HORARIOS_PADRAO),
  loja_aberta_manual: 'auto', // auto | aberta | fechada
  pedido_minimo_centavos: '0',
  pontos_por_real: '1',
  centavos_por_ponto: '10', // 100 pontos = R$ 10,00
  pix_chave: '',
  retirada_ativa: '1',
  entrega_ativa: '1',
  cep_loja: '09210360', // CEP da pizzaria: centro do raio de entrega
  entrega_faixa1_ate_m: '1000',        // até 1 km: grátis
  entrega_faixa2_ate_m: '5000',        // até 5 km: faixa 2
  entrega_faixa2_taxa_centavos: '1000',
  entrega_faixa3_taxa_centavos: '1500', // acima de 5 km até o limite
  entrega_limite_m: '10000',           // acima disso não entrega
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, senha_hash TEXT NOT NULL,
  criado_em TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS categorias (
  id INTEGER PRIMARY KEY, nome TEXT NOT NULL, ordem INTEGER NOT NULL DEFAULT 0,
  meio_a_meio INTEGER NOT NULL DEFAULT 0, ativa INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS produtos (
  id INTEGER PRIMARY KEY, categoria_id INTEGER NOT NULL REFERENCES categorias(id) ON DELETE CASCADE,
  nome TEXT NOT NULL, descricao TEXT NOT NULL DEFAULT '', imagem TEXT,
  disponivel INTEGER NOT NULL DEFAULT 1, ordem INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS tamanhos (
  id INTEGER PRIMARY KEY, produto_id INTEGER NOT NULL REFERENCES produtos(id) ON DELETE CASCADE,
  nome TEXT NOT NULL, preco_centavos INTEGER NOT NULL CHECK (preco_centavos >= 0));
CREATE TABLE IF NOT EXISTS adicionais (
  id INTEGER PRIMARY KEY, nome TEXT NOT NULL, preco_centavos INTEGER NOT NULL CHECK (preco_centavos >= 0),
  disponivel INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS cupons (
  id INTEGER PRIMARY KEY, codigo TEXT NOT NULL UNIQUE, tipo TEXT NOT NULL CHECK (tipo IN ('percentual','valor')),
  valor INTEGER NOT NULL CHECK (valor > 0), minimo_centavos INTEGER NOT NULL DEFAULT 0,
  usos_max INTEGER, usos INTEGER NOT NULL DEFAULT 0, validade TEXT, ativo INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS clientes (
  id INTEGER PRIMARY KEY, nome TEXT NOT NULL, telefone TEXT NOT NULL UNIQUE,
  pontos INTEGER NOT NULL DEFAULT 0, criado_em TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS pedidos (
  id INTEGER PRIMARY KEY, cliente_id INTEGER NOT NULL REFERENCES clientes(id),
  tipo TEXT NOT NULL CHECK (tipo IN ('retirada','entrega')),
  status TEXT NOT NULL DEFAULT 'recebido',
  bairro_id INTEGER, bairro_nome TEXT, endereco TEXT, distancia_m INTEGER,
  nome_cliente TEXT NOT NULL, telefone TEXT NOT NULL,
  forma_pagamento TEXT NOT NULL CHECK (forma_pagamento IN ('dinheiro','cartao','pix')),
  momento_pagamento TEXT NOT NULL DEFAULT 'na_entrega', -- futuro: 'no_app'
  pagamento_status TEXT NOT NULL DEFAULT 'pendente',    -- futuro: 'pago'
  troco_para_centavos INTEGER,
  subtotal_centavos INTEGER NOT NULL, taxa_entrega_centavos INTEGER NOT NULL DEFAULT 0,
  desconto_cupom_centavos INTEGER NOT NULL DEFAULT 0, desconto_pontos_centavos INTEGER NOT NULL DEFAULT 0,
  total_centavos INTEGER NOT NULL, cupom_codigo TEXT,
  pontos_usados INTEGER NOT NULL DEFAULT 0, pontos_ganhos INTEGER NOT NULL DEFAULT 0,
  observacao TEXT, criado_em TEXT NOT NULL DEFAULT (datetime('now')),
  atualizado_em TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS itens_pedido (
  id INTEGER PRIMARY KEY, pedido_id INTEGER NOT NULL REFERENCES pedidos(id) ON DELETE CASCADE,
  produto_nome TEXT NOT NULL, tamanho TEXT NOT NULL, quantidade INTEGER NOT NULL,
  preco_unit_centavos INTEGER NOT NULL, adicionais_json TEXT NOT NULL DEFAULT '[]', observacao TEXT);
CREATE TABLE IF NOT EXISTS push_subs (
  id INTEGER PRIMARY KEY, cliente_id INTEGER NOT NULL REFERENCES clientes(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cache_cep (cep TEXT PRIMARY KEY, logradouro TEXT, bairro TEXT, cidade TEXT, uf TEXT, lat REAL NOT NULL, lon REAL NOT NULL, precisao TEXT);
CREATE TABLE IF NOT EXISTS config (chave TEXT PRIMARY KEY, valor TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_pedidos_status ON pedidos(status);
CREATE INDEX IF NOT EXISTS idx_pedidos_cliente ON pedidos(cliente_id);
`;

// Valores aceitos pelo SQLite; o resto vira texto (evita erro 500 com dados estranhos do cliente)
const valor = (v) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v === null || ['number', 'string', 'bigint'].includes(typeof v) ? v : String(v));

// Camada fina que dá ao node:sqlite a mesma interface simples usada no resto do código
class Banco {
  constructor(file) { this.raw = new DatabaseSync(file); }
  exec(sql) { return this.raw.exec(sql); }
  pragma(txt) { this.raw.exec(`PRAGMA ${txt}`); }
  prepare(sql) {
    const st = this.raw.prepare(sql);
    const args = (a) => a.map(valor); // só parâmetros posicionais (?)
    return { run: (...a) => st.run(...args(a)), get: (...a) => st.get(...args(a)), all: (...a) => st.all(...args(a)) };
  }
  transaction(fn) {
    return (...a) => {
      this.raw.exec('BEGIN');
      try { const r = fn(...a); this.raw.exec('COMMIT'); return r; }
      catch (e) { this.raw.exec('ROLLBACK'); throw e; }
    };
  }
}

function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Banco(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  // migração para bancos criados antes da entrega por distância
  if (!db.prepare('PRAGMA table_info(pedidos)').all().some((c) => c.name === 'distancia_m')) db.exec('ALTER TABLE pedidos ADD COLUMN distancia_m INTEGER');
  const ins = db.prepare('INSERT OR IGNORE INTO config (chave, valor) VALUES (?, ?)');
  for (const [k, v] of Object.entries(CONFIG_PADRAO)) ins.run(k, v);
  ins.run('jwt_secret', crypto.randomBytes(48).toString('hex'));
  return db;
}

function getConfig(db) {
  const out = {};
  for (const r of db.prepare('SELECT chave, valor FROM config').all()) out[r.chave] = r.valor;
  return out;
}

module.exports = { openDb, getConfig, CONFIG_PADRAO };
