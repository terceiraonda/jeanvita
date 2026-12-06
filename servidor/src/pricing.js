// Cálculo de pedido 100% no servidor: o cliente nunca define preços.
const { getConfig } = require('./db');

class ErroPedido extends Error {
  constructor(msg) { super(msg); this.status = 400; }
}
const falha = (msg) => { throw new ErroPedido(msg); };
const inteiro = (v) => Number.isInteger(v);

function validarCupom(db, codigo, subtotal) {
  const c = db.prepare('SELECT * FROM cupons WHERE codigo = ? COLLATE NOCASE').get(String(codigo || '').trim());
  if (!c || !c.ativo) falha('Cupom inválido.');
  if (c.validade && c.validade < new Date().toISOString().slice(0, 10)) falha('Cupom expirado.');
  if (c.usos_max != null && c.usos >= c.usos_max) falha('Cupom esgotado.');
  if (subtotal < c.minimo_centavos) falha(`Pedido mínimo para este cupom: R$ ${(c.minimo_centavos / 100).toFixed(2).replace('.', ',')}.`);
  const desconto = c.tipo === 'percentual' ? Math.floor((subtotal * Math.min(c.valor, 100)) / 100) : c.valor;
  return { cupom: c, desconto: Math.min(desconto, subtotal) };
}

function calcularPedido(db, body, cliente) {
  const cfg = getConfig(db);
  const tipo = body.tipo;
  if (!['retirada', 'entrega'].includes(tipo)) falha('Tipo de pedido inválido.');
  if (tipo === 'retirada' && cfg.retirada_ativa !== '1') falha('Retirada indisponível no momento.');
  if (tipo === 'entrega' && cfg.entrega_ativa !== '1') falha('Entrega indisponível no momento.');
  if (!['dinheiro', 'cartao', 'pix'].includes(body.forma_pagamento)) falha('Forma de pagamento inválida.');
  if (!Array.isArray(body.itens) || body.itens.length === 0) falha('O carrinho está vazio.');
  if (body.itens.length > 30) falha('Itens demais no pedido.');

  const itens = [];
  let subtotal = 0;
  for (const it of body.itens) {
    const qtd = it.quantidade;
    if (!inteiro(qtd) || qtd < 1 || qtd > 50) falha('Quantidade inválida.');
    const prod = db.prepare(`SELECT p.*, c.meio_a_meio, c.ativa FROM produtos p JOIN categorias c ON c.id = p.categoria_id WHERE p.id = ?`).get(it.produto_id);
    if (!prod || !prod.disponivel || !prod.ativa) falha('Um dos produtos não está disponível.');
    const tam = db.prepare('SELECT * FROM tamanhos WHERE produto_id = ? AND nome = ?').get(prod.id, String(it.tamanho));
    if (!tam) falha(`Tamanho inválido para ${prod.nome}.`);

    let nome = prod.nome;
    let base = tam.preco_centavos;
    const extras = Array.isArray(it.sabores) ? it.sabores : [];
    if (extras.length > 1) falha('No máximo 2 sabores por pizza.');
    if (extras.length === 1) {
      if (!prod.meio_a_meio) falha(`${prod.nome} não permite meio a meio.`);
      const outro = db.prepare(`SELECT p.*, c.ativa FROM produtos p JOIN categorias c ON c.id = p.categoria_id WHERE p.id = ? AND p.categoria_id = ?`).get(extras[0], prod.categoria_id);
      if (!outro || !outro.disponivel || !outro.ativa) falha('O segundo sabor não está disponível.');
      const tam2 = db.prepare('SELECT * FROM tamanhos WHERE produto_id = ? AND nome = ?').get(outro.id, tam.nome);
      if (!tam2) falha(`${outro.nome} não existe no tamanho ${tam.nome}.`);
      base = Math.max(base, tam2.preco_centavos); // meio a meio cobra o sabor mais caro
      nome = `1/2 ${prod.nome} + 1/2 ${outro.nome}`;
    }

    const idsAdic = Array.isArray(it.adicionais) ? [...new Set(it.adicionais)] : [];
    if (idsAdic.length > 10) falha('Adicionais demais.');
    const adicionais = idsAdic.map((id) => {
      const a = db.prepare('SELECT * FROM adicionais WHERE id = ? AND disponivel = 1').get(id);
      if (!a) falha('Um dos adicionais não está disponível.');
      return { nome: a.nome, preco_centavos: a.preco_centavos };
    });
    const unit = base + adicionais.reduce((s, a) => s + a.preco_centavos, 0);
    subtotal += unit * qtd;
    itens.push({
      produto_nome: nome, tamanho: tam.nome, quantidade: qtd, preco_unit_centavos: unit,
      adicionais, observacao: String(it.observacao || '').slice(0, 200),
    });
  }

  if (subtotal < Number(cfg.pedido_minimo_centavos || 0)) {
    falha(`Pedido mínimo: R$ ${(Number(cfg.pedido_minimo_centavos) / 100).toFixed(2).replace('.', ',')}.`);
  }

  let taxa = 0, bairro = null, endereco = null;
  if (tipo === 'entrega') {
    bairro = db.prepare('SELECT * FROM bairros WHERE id = ? AND ativo = 1').get(body.bairro_id);
    if (!bairro) falha('Bairro não atendido.');
    endereco = String(body.endereco || '').trim().slice(0, 300);
    if (endereco.length < 5) falha('Informe o endereço de entrega.');
    taxa = bairro.taxa_centavos;
  }

  let cupom = null, descCupom = 0;
  if (body.cupom) ({ cupom, desconto: descCupom } = validarCupom(db, body.cupom, subtotal));

  let pontosUsados = 0, descPontos = 0;
  if (body.pontos_usar) {
    const p = body.pontos_usar;
    if (!inteiro(p) || p < 0) falha('Pontos inválidos.');
    if (p > cliente.pontos) falha('Você não tem pontos suficientes.');
    const porPonto = Number(cfg.centavos_por_ponto);
    const maxPontos = Math.floor((subtotal - descCupom) / porPonto);
    pontosUsados = Math.min(p, maxPontos);
    descPontos = pontosUsados * porPonto;
  }

  const total = subtotal - descCupom - descPontos + taxa;

  let troco = null;
  if (body.forma_pagamento === 'dinheiro' && body.troco_para_centavos != null) {
    troco = body.troco_para_centavos;
    if (!inteiro(troco) || troco < total) falha('O valor para troco deve ser maior ou igual ao total.');
  }

  return { itens, subtotal, taxa, bairro, endereco, cupom, descCupom, pontosUsados, descPontos, total, troco, cfg };
}

module.exports = { calcularPedido, validarCupom, ErroPedido };
