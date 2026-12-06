(() => {
'use strict';
const $app = document.getElementById('app');

// ---------- utilidades (sem innerHTML com dados: evita XSS) ----------
const h = (tag, props = {}, ...filhos) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const f of filhos.flat()) if (f != null && f !== false) el.append(f.nodeType ? f : document.createTextNode(String(f)));
  return el;
};
// replaceChildren tolerante: ignora null/false e aceita listas aninhadas
const _rc = Element.prototype.replaceChildren;
Element.prototype.replaceChildren = function (...xs) {
  _rc.call(this, ...xs.flat(Infinity).filter((x) => x != null && x !== false).map((x) => (x.nodeType ? x : document.createTextNode(String(x)))));
};
const moeda = (c) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const paraCentavos = (s) => { const n = Number(String(s).replace(/\./g, '').replace(',', '.')); return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : NaN; };
const aviso = (msg) => { const a = h('div', { class: 'aviso' }, msg); document.body.append(a); setTimeout(() => a.remove(), 3200); };
const salvar = (k, v) => localStorage.setItem(k, JSON.stringify(v));
const ler = (k, padrao) => { try { return JSON.parse(localStorage.getItem(k)) ?? padrao; } catch { return padrao; } };

let token = localStorage.getItem('token');
let cliente = ler('cliente', null);
let cfg = null, menu = null, carrinho = ler('carrinho', []);
let tela = 'cardapio', catAtiva = null, pollTimer = null;
let eventoInstalar = null;

async function api(metodo, url, corpo) {
  const r = await fetch('/api' + url, { method: metodo, headers: { ...(corpo ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: corpo ? JSON.stringify(corpo) : undefined });
  const d = await r.json().catch(() => ({}));
  if (r.status === 401 && token) { sair(false); throw new Error('Sua sessão expirou. Entre novamente.'); }
  if (!r.ok) throw new Error(d.erro || 'Algo deu errado. Tente novamente.');
  return d;
}
function sair(avisar = true) {
  token = null; cliente = null; localStorage.removeItem('token'); localStorage.removeItem('cliente');
  if (avisar) aviso('Você saiu da conta.');
  desenhar();
}

// ---------- modal ----------
function modal(conteudo) {
  const dlg = h('dialog', {}, conteudo);
  dlg.addEventListener('close', () => dlg.remove());
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  document.body.append(dlg); dlg.showModal();
  return dlg;
}

// ---------- login ----------
function pedirLogin() {
  return new Promise((resolve) => {
    const nome = h('input', { autocomplete: 'name', value: cliente?.nome || '' });
    const tel = h('input', { type: 'tel', inputmode: 'tel', autocomplete: 'tel', placeholder: '(11) 91234-5678', value: cliente?.telefone || '' });
    const erro = h('div');
    let feito = false;
    const dlg = modal(h('form', {
      onsubmit: async (e) => {
        e.preventDefault();
        try {
          const d = await api('POST', '/auth/cliente', { nome: nome.value, telefone: tel.value });
          token = d.token; cliente = d.cliente; localStorage.setItem('token', token); salvar('cliente', cliente);
          feito = true; dlg.close(); resolve(true); desenhar();
        } catch (er) { erro.replaceChildren(h('div', { class: 'erro' }, er.message)); }
      },
    }, h('h2', { style: 'margin-top:0' }, 'Entrar para pedir'), h('p', { class: 'pequeno-texto' }, 'Use seu nome e telefone: assim você acompanha os pedidos e acumula pontos.'),
      h('label', {}, 'Seu nome'), nome, h('label', {}, 'Telefone com DDD'), tel, erro,
      h('button', { class: 'btn', style: 'margin-top:16px' }, 'Continuar')));
    dlg.addEventListener('close', () => { if (!feito) resolve(false); });
  });
}

// ---------- push ----------
const suportaPush = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const standalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
const ehIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent);
function chaveVapid(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}
async function pushAtivo() {
  if (!suportaPush() || Notification.permission !== 'granted') return false;
  const reg = await navigator.serviceWorker.ready;
  return !!(await reg.pushManager.getSubscription());
}
async function ativarPush() {
  if (!token && !(await pedirLogin())) return false;
  if (!suportaPush()) { aviso(ehIOS() && !standalone() ? 'No iPhone, toque em Compartilhar › "Adicionar à Tela de Início" e abra o app por lá.' : 'Este navegador não suporta notificações.'); return false; }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') { aviso('Notificações bloqueadas. Libere nas configurações do navegador.'); return false; }
  const reg = await navigator.serviceWorker.ready;
  const sub = (await reg.pushManager.getSubscription()) || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: chaveVapid(cfg.vapid_public_key) });
  await api('POST', '/push/inscrever', { subscription: sub.toJSON() });
  aviso('Notificações ativadas 🔔');
  return true;
}
async function reinscreverPush() { // mantém a inscrição ligada à conta atual
  try { if (token && (await pushAtivo())) { const s = await (await navigator.serviceWorker.ready).pushManager.getSubscription(); await api('POST', '/push/inscrever', { subscription: s.toJSON() }); } } catch { /* silencioso */ }
}

// ---------- carrinho ----------
const salvarCarrinho = () => salvar('carrinho', carrinho);
const qtdTotal = () => carrinho.reduce((s, i) => s + i.quantidade, 0);
const subtotalLocal = () => carrinho.reduce((s, i) => s + i.unit * i.quantidade, 0);

function abrirProduto(cat, p) {
  const sel = { tam: p.tamanhos[0], sabor2: '', adic: new Set(), qtd: 1 };
  const outros = cat.meio_a_meio ? cat.produtos.filter((x) => x.id !== p.id) : [];
  const corpo = h('div'), rodape = h('button', { class: 'btn', type: 'button' });
  let dlg;
  const outro = () => outros.find((x) => String(x.id) === sel.sabor2);
  const tamOutro = () => outro()?.tamanhos.find((t) => t.nome === sel.tam.nome);
  const unit = () => Math.max(sel.tam.preco_centavos, tamOutro()?.preco_centavos || 0) + [...sel.adic].reduce((s, id) => s + (menu.adicionais.find((a) => a.id === id)?.preco_centavos || 0), 0);
  function desenharProduto() {
    const opcoesTam = h('div', {}, p.tamanhos.map((t) => h('label', { class: 'opcao' + (t === sel.tam ? ' sel' : '') },
      h('input', { type: 'radio', name: 'tam', checked: t === sel.tam, onchange: () => { sel.tam = t; if (sel.sabor2 && !tamOutro()) sel.sabor2 = ''; desenharProduto(); } }), t.nome, h('span', { class: 'd' }, moeda(t.preco_centavos)))));
    const disp = outros.filter((x) => x.tamanhos.some((t) => t.nome === sel.tam.nome));
    const seletor = disp.length ? h('select', { onchange: (e) => { sel.sabor2 = e.target.value; desenharProduto(); } },
      h('option', { value: '' }, 'Inteira (só ' + p.nome + ')'), disp.map((x) => h('option', { value: x.id, selected: String(x.id) === sel.sabor2 }, `Meio a meio com ${x.nome}`))) : null;
    const adic = cat.meio_a_meio && menu.adicionais.length ? [h('label', {}, 'Adicionais e bordas'), menu.adicionais.map((a) => h('label', { class: 'opcao' + (sel.adic.has(a.id) ? ' sel' : '') },
      h('input', { type: 'checkbox', checked: sel.adic.has(a.id), onchange: (e) => { e.target.checked ? sel.adic.add(a.id) : sel.adic.delete(a.id); desenharProduto(); } }), a.nome, h('span', { class: 'd' }, '+ ' + moeda(a.preco_centavos))))] : null;
    const obs = h('input', { placeholder: 'Ex.: sem cebola', maxlength: 200, value: sel.obs || '', oninput: (e) => { sel.obs = e.target.value; } });
    corpo.replaceChildren(
      p.imagem ? h('img', { src: p.imagem, alt: '', style: 'width:100%;height:170px;object-fit:cover;border-radius:12px' }) : null,
      h('h2', { style: 'margin:10px 0 2px' }, p.nome), h('p', { class: 'pequeno-texto', style: 'margin:0 0 8px' }, p.descricao),
      p.tamanhos.length > 1 || p.tamanhos[0].nome !== 'Único' ? [h('label', {}, 'Tamanho'), opcoesTam] : null,
      seletor ? [h('label', {}, 'Sabores'), seletor, sel.sabor2 ? h('p', { class: 'pequeno-texto' }, 'No meio a meio vale o preço do sabor mais caro.') : null] : null,
      adic, h('label', {}, 'Observação'), obs,
      h('div', { class: 'linha', style: 'margin-top:14px' }, h('div', { class: 'qtd' },
        h('button', { type: 'button', onclick: () => { sel.qtd = Math.max(1, sel.qtd - 1); desenharProduto(); } }, '−'), h('strong', {}, sel.qtd),
        h('button', { type: 'button', onclick: () => { sel.qtd = Math.min(20, sel.qtd + 1); desenharProduto(); } }, '+'))));
    rodape.textContent = `Adicionar · ${moeda(unit() * sel.qtd)}`;
  }
  rodape.addEventListener('click', () => {
    carrinho.push({
      produto_id: p.id, tamanho: sel.tam.nome, sabores: sel.sabor2 ? [Number(sel.sabor2)] : [], adicionais: [...sel.adic], quantidade: sel.qtd, observacao: (sel.obs || '').trim(),
      nome: sel.sabor2 ? `½ ${p.nome} + ½ ${outro().nome}` : p.nome, detalhe: [sel.tam.nome !== 'Único' ? sel.tam.nome : null, ...[...sel.adic].map((id) => menu.adicionais.find((a) => a.id === id)?.nome)].filter(Boolean).join(' · '), unit: unit(),
    });
    salvarCarrinho(); dlg.close(); desenhar(); aviso('Adicionado ao carrinho 🍕');
  });
  desenharProduto();
  dlg = modal(h('div', {}, corpo, h('div', { style: 'margin-top:14px' }, rodape)));
}

// ---------- telas ----------
async function desenhar() {
  clearInterval(pollTimer);
  const topo = h('header', {},
    h('div', { class: 'linha1' }, h('h1', {}, '🍕 ' + (cfg?.nome || 'Pizzaria')), cfg ? h('span', { class: 'status ' + (cfg.aberta ? 'aberta' : 'fechada') }, cfg.aberta ? 'Aberto' : 'Fechado') : null,
      h('button', { class: 'icone', 'aria-label': 'Meus pedidos', onclick: () => { tela = 'pedidos'; desenhar(); } }, '🧾'),
      h('button', { class: 'icone', 'aria-label': 'Conta', onclick: () => { tela = 'conta'; desenhar(); } }, '👤')));
  const corpo = h('main');
  if (tela === 'cardapio' && menu) {
    topo.append(h('div', { class: 'chips' }, menu.categorias.map((c) => h('button', { class: c.id === catAtiva ? 'ativa' : '', onclick: () => { catAtiva = c.id; document.getElementById('cat-' + c.id)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); desenhar(); } }, c.nome))));
    telaCardapio(corpo);
  } else if (tela === 'checkout') telaCheckout(corpo);
  else if (tela === 'pedidos') telaPedidos(corpo);
  else if (tela === 'conta') telaConta(corpo);
  const barra = tela === 'cardapio' && qtdTotal() ? h('div', { class: 'barra' }, h('button', { class: 'btn', onclick: () => { tela = 'checkout'; desenhar(); } }, h('span', {}, `🛒 Ver carrinho (${qtdTotal()})`), h('span', {}, moeda(subtotalLocal())))) : null;
  const voltar = tela !== 'cardapio' ? h('main', { style: 'padding-bottom:0' }, h('button', { class: 'btn sec pequeno', onclick: () => { tela = 'cardapio'; desenhar(); } }, '← Cardápio')) : null;
  $app.replaceChildren(...[h("div", { class: "faixa" }), topo, voltar, corpo, barra].filter(Boolean));
}

function telaCardapio(el) {
  if (cfg && !cfg.aberta) el.append(h('div', { class: 'erro' }, 'Estamos fechados agora, mas você já pode montar o carrinho. Os pedidos abrem no nosso horário de funcionamento.'));
  if (!standalone() && eventoInstalar) el.append(h('div', { class: 'cartao linha' }, h('span', { class: 'espaco' }, 'Instale o app na tela inicial'), h('button', { class: 'btn pequeno', onclick: async () => { eventoInstalar.prompt(); eventoInstalar = null; desenhar(); } }, 'Instalar')));
  else if (ehIOS() && !standalone()) el.append(h('div', { class: 'cartao pequeno-texto' }, 'No iPhone: toque em Compartilhar › "Adicionar à Tela de Início" para instalar e receber notificações do pedido.'));
  for (const c of menu.categorias) {
    el.append(h('h2', { id: 'cat-' + c.id }, c.nome));
    for (const p of c.produtos) {
      const min = p.tamanhos[0].preco_centavos;
      el.append(h('div', { class: 'cartao prod', onclick: () => abrirProduto(c, p) },
        p.imagem ? h('img', { src: p.imagem, alt: '', loading: 'lazy' }) : h('div', { class: 'foto' }, '🍕'),
        h('div', { class: 'info' }, h('h3', {}, p.nome), h('p', {}, p.descricao), h('span', { class: 'preco' }, (p.tamanhos.length > 1 ? 'a partir de ' : '') + moeda(min)))));
    }
  }
  if (!menu.categorias.length) el.append(h('div', { class: 'vazio' }, 'Cardápio em breve.'));
}

function textoFaixas() {
  const f = cfg.entrega_faixas, km = (m) => (m / 1000).toString().replace('.', ',');
  return `Entrega: até ${km(f.faixa1_ate_m)} km grátis · até ${km(f.faixa2_ate_m)} km ${moeda(f.faixa2_taxa_centavos)} · até ${km(f.limite_m)} km ${moeda(f.faixa3_taxa_centavos)}`;
}

function telaCheckout(el) {
  if (!carrinho.length) { el.append(h('div', { class: 'vazio' }, 'Seu carrinho está vazio.')); return; }
  const prefs = ler('prefs', { tipo: cfg.entrega_ativa ? 'entrega' : 'retirada', cep: '', rua: '', numero: '', complemento: '', forma: 'dinheiro' });
  const e = { cupom: '', usarPontos: false, troco: '', obs: '', info: null, ...prefs };
  const resumo = h('div'), erro = h('div'), infoCep = h('div');
  async function consultarCep() {
    if (!token) { await pedirLogin(); return; } // após o login a tela é redesenhada e consulta o CEP sozinha
    infoCep.replaceChildren(h('p', { class: 'pequeno-texto' }, 'Consultando CEP…'));
    try {
      const r = await api('POST', '/entrega/calcular', { cep: e.cep });
      e.info = r; if (!e.rua || e.cepRua !== e.cep) { e.rua = r.rua; e.cepRua = e.cep; }
      salvarPrefs(); redesenhar();
    } catch (er) { e.info = null; infoCep.replaceChildren(h('div', { class: 'erro' }, er.message)); resumo.replaceChildren(); }
  }
  const salvarPrefs = () => salvar('prefs', { tipo: e.tipo, cep: e.cep, rua: e.rua, numero: e.numero, complemento: e.complemento, forma: e.forma });
  const corpoPedido = () => ({
    tipo: e.tipo, forma_pagamento: e.forma, cep: e.tipo === 'entrega' ? e.cep : undefined, rua: e.tipo === 'entrega' ? e.rua : undefined, numero: e.tipo === 'entrega' ? e.numero : undefined, complemento: e.tipo === 'entrega' ? e.complemento : undefined,
    cupom: e.cupom.trim() || undefined, pontos_usar: e.usarPontos ? pontosUsaveis() : undefined, observacao: e.obs || undefined,
    troco_para_centavos: e.forma === 'dinheiro' && e.troco.trim() ? paraCentavos(e.troco) : undefined,
    itens: carrinho.map(({ produto_id, tamanho, sabores, adicionais, quantidade, observacao }) => ({ produto_id, tamanho, sabores, adicionais, quantidade, observacao })),
  });
  const pontosUsaveis = () => Math.min(cliente?.pontos || 0, Math.floor(subtotalLocal() / cfg.centavos_por_ponto));
  async function recalcular() {
    const faltaEndereco = e.tipo === 'entrega' && (e.cep.replace(/\D/g, '').length !== 8 || !e.numero.trim() || !e.info);
    if (!token || faltaEndereco) { resumo.replaceChildren(h('div', { class: 'total' }, h('span', {}, 'Subtotal'), moeda(subtotalLocal())), h('p', { class: 'pequeno-texto' }, faltaEndereco ? 'Informe CEP e número para calcular a taxa de entrega.' : 'Entre para ver taxa de entrega e descontos.')); return; }
    try {
      const r = await api('POST', '/pedidos/calcular', corpoPedido());
      erro.replaceChildren();
      resumo.replaceChildren(h('div', { class: 'total' }, h('span', {}, 'Subtotal'), moeda(r.subtotal_centavos)),
        e.tipo === 'entrega' ? h('div', { class: 'total' }, h('span', {}, `Entrega (${(r.distancia_m / 1000).toFixed(1).replace('.', ',')} km)`), r.taxa_entrega_centavos ? moeda(r.taxa_entrega_centavos) : 'Grátis') : null,
        r.desconto_cupom_centavos ? h('div', { class: 'total' }, h('span', {}, 'Cupom'), '− ' + moeda(r.desconto_cupom_centavos)) : null,
        r.desconto_pontos_centavos ? h('div', { class: 'total' }, h('span', {}, 'Pontos'), '− ' + moeda(r.desconto_pontos_centavos)) : null,
        h('div', { class: 'total forte' }, h('span', {}, 'Total'), moeda(r.total_centavos)));
    } catch (er) { resumo.replaceChildren(h('div', { class: 'total' }, h('span', {}, 'Subtotal'), moeda(subtotalLocal()))); erro.replaceChildren(h('div', { class: 'erro' }, er.message)); }
  }
  const itens = h('div', { class: 'cartao' }, carrinho.map((i, idx) => h('div', { class: 'linha', style: 'padding:6px 0' },
    h('div', { class: 'espaco' }, h('strong', {}, `${i.quantidade}× ${i.nome}`), h('div', { class: 'pequeno-texto' }, i.detalhe, i.observacao ? ` · ${i.observacao}` : '')),
    h('span', {}, moeda(i.unit * i.quantidade)),
    h('button', { class: 'icone', 'aria-label': 'Remover', onclick: () => { carrinho.splice(idx, 1); salvarCarrinho(); desenhar(); } }, '🗑️'))));
  const radio = (nome, valor, texto, extra) => h('label', { class: 'opcao' + (e[nome] === valor ? ' sel' : '') }, h('input', { type: 'radio', name: nome, checked: e[nome] === valor, onchange: () => { e[nome] = valor; salvarPrefs(); redesenhar(); } }), texto, extra);
  const conteudo = h('div');
  function redesenhar() {
    conteudo.replaceChildren(
      h('h2', {}, 'Como você quer receber?'),
      cfg.retirada_ativa ? radio('tipo', 'retirada', '🏪 Retirar na pizzaria') : null, cfg.entrega_ativa ? radio('tipo', 'entrega', '🛵 Entrega') : null,
      e.tipo === 'entrega' ? [
        h('label', {}, 'CEP'), h('input', { inputmode: 'numeric', autocomplete: 'postal-code', maxlength: 9, placeholder: '00000-000', value: e.cep, oninput: (ev) => { const d = ev.target.value.replace(/\D/g, '').slice(0, 8); ev.target.value = d.length > 5 ? d.slice(0, 5) + '-' + d.slice(5) : d; e.cep = ev.target.value; e.info = null; salvarPrefs(); if (d.length === 8) consultarCep(); else infoCep.replaceChildren(); } }),
        infoCep,
        h('label', {}, 'Rua'), h('input', { value: e.rua, autocomplete: 'address-line1', oninput: (ev) => { e.rua = ev.target.value; salvarPrefs(); } }),
        h('div', { class: 'linha' }, h('div', { class: 'espaco' }, h('label', {}, 'Número'), h('input', { value: e.numero, inputmode: 'numeric', maxlength: 10, oninput: (ev) => { e.numero = ev.target.value; salvarPrefs(); }, onchange: () => recalcular() })),
          h('div', { class: 'espaco' }, h('label', {}, 'Complemento'), h('input', { value: e.complemento, maxlength: 60, placeholder: 'Opcional', oninput: (ev) => { e.complemento = ev.target.value; salvarPrefs(); } }))),
        h('p', { class: 'pequeno-texto' }, textoFaixas())]
        : cfg.endereco ? h('p', { class: 'pequeno-texto' }, 'Retirada em: ' + cfg.endereco) : null,
      h('h2', {}, 'Pagamento ' + (e.tipo === 'entrega' ? 'na entrega' : 'na retirada')),
      radio('forma', 'dinheiro', '💵 Dinheiro'), radio('forma', 'cartao', '💳 Cartão (maquininha)'), radio('forma', 'pix', '⚡ PIX'),
      e.forma === 'dinheiro' ? [h('label', {}, 'Troco para quanto? (opcional)'), h('input', { inputmode: 'decimal', placeholder: 'Ex.: 100,00', value: e.troco, oninput: (ev) => { e.troco = ev.target.value; } })] : null,
      e.forma === 'pix' && cfg.pix_chave ? h('p', { class: 'pequeno-texto' }, 'Você paga no ato do recebimento. Chave PIX da loja: ' + cfg.pix_chave) : null,
      h('p', { class: 'pequeno-texto' }, '💡 Em breve você poderá pagar pelo app.'),
      h('h2', {}, 'Desconto'),
      h('div', { class: 'linha' }, h('input', { placeholder: 'Cupom', value: e.cupom, style: 'text-transform:uppercase', oninput: (ev) => { e.cupom = ev.target.value; } }), h('button', { class: 'btn sec pequeno', type: 'button', onclick: recalcular }, 'Aplicar')),
      cliente?.pontos > 0 ? h('label', { class: 'opcao', style: 'margin-top:10px' }, h('input', { type: 'checkbox', checked: e.usarPontos, onchange: (ev) => { e.usarPontos = ev.target.checked; recalcular(); } }), `Usar meus ${cliente.pontos} pontos (até ${moeda(pontosUsaveis() * cfg.centavos_por_ponto)})`) : null,
      h('label', {}, 'Observação para o pedido'), h('input', { maxlength: 300, value: e.obs, oninput: (ev) => { e.obs = ev.target.value; } }));
    if (e.info) infoCep.replaceChildren(h('div', { class: 'ok' }, `📍 ${e.info.bairro} — ${e.info.cidade}/${e.info.uf} · cerca de ${e.info.distancia_texto} · ${e.info.taxa_centavos ? 'entrega ' + moeda(e.info.taxa_centavos) : 'entrega grátis'}`));
    recalcular();
  }
  const enviar = h('button', { class: 'btn', onclick: async () => {
    if (!cfg.aberta) { aviso('Estamos fechados agora.'); return; }
    if (!token && !(await pedirLogin())) return;
    enviar.disabled = true;
    try {
      const p = await api('POST', '/pedidos', corpoPedido());
      carrinho = []; salvarCarrinho(); cliente = await api('GET', '/cliente/me'); salvar('cliente', cliente);
      tela = 'pedidos'; desenhar(); aviso(`Pedido #${p.id} enviado! 🎉`);
      if (suportaPush() && Notification.permission === 'default') setTimeout(() => ofertarPush(), 800);
    } catch (er) { erro.replaceChildren(h('div', { class: 'erro' }, er.message)); enviar.disabled = false; window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' }); }
  } }, 'Enviar pedido');
  el.append(h('h2', {}, 'Seu pedido'), itens, conteudo, h('div', { class: 'cartao' }, resumo), erro, enviar);
  redesenhar();
  if (token && e.tipo === 'entrega' && e.cep.replace(/\D/g, '').length === 8) consultarCep();
}

function ofertarPush() {
  const dlg = modal(h('div', {}, h('h2', { style: 'margin-top:0' }, 'Quer saber quando sair a pizza?'), h('p', {}, 'Ative as notificações e avisamos a cada etapa do seu pedido.'),
    h('button', { class: 'btn', onclick: async () => { dlg.close(); await tentar(ativarPush); } }, 'Ativar notificações 🔔'),
    h('button', { class: 'btn sec', style: 'margin-top:8px', onclick: () => dlg.close() }, 'Agora não')));
}
const tentar = async (fn) => { try { return await fn(); } catch (er) { aviso(er.message); } };

const ROTULO = { recebido: 'Recebido', em_preparo: 'Em preparo', saiu_para_entrega: 'Saiu para entrega', pronto_retirada: 'Pronto para retirar', entregue: 'Entregue', cancelado: 'Cancelado' };
const FORMA = { dinheiro: 'Dinheiro', cartao: 'Cartão', pix: 'PIX' };
function telaPedidos(el) {
  el.append(h('h2', { style: 'margin-top:0' }, 'Meus pedidos'));
  if (!token) { el.append(h('div', { class: 'vazio' }, 'Entre para ver seus pedidos.'), h('button', { class: 'btn', onclick: async () => { if (await pedirLogin()) desenhar(); } }, 'Entrar')); return; }
  const lista = h('div'); el.append(lista);
  const carregar = async () => {
    try {
      const ps = await api('GET', '/pedidos');
      lista.replaceChildren(...(ps.length ? ps.map(cartaoPedido) : [h('div', { class: 'vazio' }, 'Você ainda não fez pedidos.')]));
    } catch (er) { lista.replaceChildren(h('div', { class: 'erro' }, er.message)); }
  };
  carregar();
  pollTimer = setInterval(carregar, 15000);
}
function cartaoPedido(p) {
  const etapas = ['recebido', 'em_preparo', p.tipo === 'entrega' ? 'saiu_para_entrega' : 'pronto_retirada', 'entregue'];
  const idx = etapas.indexOf(p.status);
  return h('div', { class: 'cartao' },
    h('div', { class: 'linha' }, h('strong', { class: 'espaco' }, `Pedido #${p.id}`), h('span', { class: 'pequeno-texto' }, new Date(p.criado_em.replace(' ', 'T') + 'Z').toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }))),
    h('div', { class: 'passos' + (p.status === 'cancelado' ? ' cancelado' : '') }, p.status === 'cancelado' ? [h('div', { class: 'feito' }, h('i'), 'Cancelado')] : etapas.map((s, i) => h('div', { class: i <= idx ? 'feito' : '' }, h('i'), ROTULO[s]))),
    h('ul', { style: 'margin:6px 0;padding-left:18px' }, p.itens.map((i) => h('li', {}, `${i.quantidade}× ${i.produto_nome} (${i.tamanho})`, i.adicionais.length ? ' + ' + i.adicionais.map((a) => a.nome).join(', ') : ''))),
    h('div', { class: 'pequeno-texto' }, `${p.tipo === 'entrega' ? '🛵 Entrega' : '🏪 Retirada'} · ${FORMA[p.forma_pagamento]} ${p.tipo === 'entrega' ? 'na entrega' : 'na retirada'}`),
    h('div', { class: 'total forte' }, h('span', {}, 'Total'), moeda(p.total_centavos)));
}

function telaConta(el) {
  el.append(h('h2', { style: 'margin-top:0' }, 'Minha conta'));
  if (!token) { el.append(h('button', { class: 'btn', onclick: async () => { if (await pedirLogin()) desenhar(); } }, 'Entrar')); }
  else {
    el.append(h('div', { class: 'cartao' }, h('strong', {}, cliente?.nome), h('div', { class: 'pequeno-texto' }, cliente?.telefone), h('div', { style: 'margin-top:8px' }, `⭐ ${cliente?.pontos ?? 0} pontos`, h('div', { class: 'pequeno-texto' }, `A cada R$ 1,00 em pedidos você ganha ${cfg.pontos_por_real} ponto(s); cada ponto vale ${moeda(cfg.centavos_por_ponto)} de desconto.`))));
    const estado = h('div', { class: 'pequeno-texto' });
    const btn = h('button', { class: 'btn', onclick: async () => { await tentar(ativarPush); atualizarEstado(); } }, 'Ativar notificações do pedido 🔔');
    const atualizarEstado = async () => { const on = await pushAtivo(); estado.textContent = on ? 'Notificações ativas neste aparelho ✔' : suportaPush() ? '' : (ehIOS() && !standalone() ? 'No iPhone, instale o app na Tela de Início para receber notificações.' : 'Seu navegador não suporta notificações.'); btn.hidden = on; };
    atualizarEstado();
    el.append(btn, estado, h('button', { class: 'btn perigo', style: 'margin-top:16px', onclick: () => sair() }, 'Sair da conta'));
  }
  el.append(h('div', { class: 'cartao', style: 'margin-top:16px' }, h('strong', {}, cfg.nome), cfg.telefone ? h('div', {}, '📞 ' + cfg.telefone) : null, cfg.endereco ? h('div', {}, '📍 ' + cfg.endereco) : null));
}

// ---------- início ----------
async function iniciar() {
  $app.replaceChildren(h('div', { class: 'faixa' }), h('div', { class: 'vazio' }, 'Carregando cardápio…'));
  try {
    [cfg, menu] = await Promise.all([api('GET', '/config'), api('GET', '/cardapio')]);
    catAtiva = menu.categorias[0]?.id ?? null;
    // remove do carrinho itens que saíram do cardápio
    const ids = new Set(menu.categorias.flatMap((c) => c.produtos.map((p) => p.id)));
    carrinho = carrinho.filter((i) => ids.has(i.produto_id)); salvarCarrinho();
    if (new URLSearchParams(location.search).get('pedido')) tela = 'pedidos';
    desenhar(); reinscreverPush();
  } catch (er) {
    $app.replaceChildren(h('div', { class: 'faixa' }), h('main', {}, h('div', { class: 'erro' }, 'Não foi possível carregar o cardápio. Verifique sua conexão.'), h('button', { class: 'btn', onclick: iniciar }, 'Tentar de novo')));
  }
}
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); eventoInstalar = e; if (tela === 'cardapio' && menu) desenhar(); });
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
  navigator.serviceWorker.addEventListener('message', (ev) => {
    if (ev.data?.tipo === 'push' || ev.data?.tipo === 'abrir') { tela = 'pedidos'; desenhar(); }
  });
}
iniciar();
})();
