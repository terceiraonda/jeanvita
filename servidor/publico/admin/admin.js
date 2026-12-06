(() => {
'use strict';
const $app = document.getElementById('app');
let token = sessionStorage.getItem('tk');
let cfgLoja = null, aba = 'pedidos', stream = null;

// ---------- utilidades (nunca usamos innerHTML com dados: evita XSS) ----------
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
const moeda = (c) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const paraCentavos = (s) => { const n = Number(String(s).replace(/\./g, '').replace(',', '.')); return Number.isFinite(n) ? Math.round(n * 100) : NaN; };
const paraReais = (c) => (c / 100).toFixed(2).replace('.', ',');
const aviso = (msg) => { const a = h('div', { class: 'aviso' }, msg); document.body.append(a); setTimeout(() => a.remove(), 2800); };
const hora = (s) => new Date(s.replace(' ', 'T') + 'Z').toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

async function api(metodo, url, corpo) {
  const opts = { method: metodo, headers: { Authorization: `Bearer ${token}` } };
  if (corpo instanceof FormData) opts.body = corpo;
  else if (corpo) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(corpo); }
  const r = await fetch('/api/admin' + url, opts);
  if (r.status === 401) { sair(); throw new Error('Sessão expirada.'); }
  const dados = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(dados.erro || 'Erro inesperado.');
  return dados;
}
const tentar = async (fn) => { try { return await fn(); } catch (e) { aviso(e.message); } };

function sair() {
  sessionStorage.removeItem('tk'); token = null;
  if (stream) stream.close();
  telaLogin();
}

// ---------- formulário em modal ----------
// campos: {k, label, tipo: texto|longo|moeda|int|bool|select|data|tamanhos|arquivo, opcoes}
function formModal(titulo, campos, valores = {}) {
  return new Promise((resolve) => {
    const dlg = h('dialog');
    const entradas = {};
    const form = h('form', { method: 'dialog' }, h('h2', {}, titulo));
    for (const c of campos) {
      let el;
      if (c.tipo === 'bool') {
        el = h('input', { type: 'checkbox' }); el.checked = valores[c.k] ?? true;
        form.append(h('label', { class: 'linha' }, el, c.label));
      } else if (c.tipo === 'tamanhos') {
        const lista = h('div');
        const add = (t = { nome: '', preco_centavos: 0 }) => {
          const nome = h('input', { placeholder: 'Ex.: Grande', value: t.nome });
          const preco = h('input', { placeholder: '0,00', inputmode: 'decimal', value: paraReais(t.preco_centavos) });
          const linha = h('div', { class: 'tam-linha' }, nome, preco, h('button', { type: 'button', class: 'btn perigo pequeno', onclick: () => linha.remove() }, '✕'));
          linha._get = () => ({ nome: nome.value.trim(), preco_centavos: paraCentavos(preco.value) });
          lista.append(linha);
        };
        (valores[c.k]?.length ? valores[c.k] : [{ nome: '', preco_centavos: 0 }]).forEach(add);
        form.append(h('label', {}, c.label), lista, h('button', { type: 'button', class: 'btn sec pequeno', onclick: () => add() }, '+ Tamanho'));
        entradas[c.k] = { get: () => [...lista.children].map((l) => l._get()) };
        continue;
      } else if (c.tipo === 'select') {
        el = h('select', {}, c.opcoes.map(([v, t]) => h('option', { value: v }, t)));
        el.value = valores[c.k] ?? c.opcoes[0][0];
        form.append(h('label', {}, c.label), el);
      } else if (c.tipo === 'longo') {
        el = h('textarea', { rows: 3 }); el.value = valores[c.k] ?? '';
        form.append(h('label', {}, c.label), el);
      } else if (c.tipo === 'arquivo') {
        el = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp' });
        form.append(h('label', {}, c.label), el);
      } else {
        el = h('input', { type: c.tipo === 'data' ? 'date' : 'text', inputmode: c.tipo === 'moeda' ? 'decimal' : c.tipo === 'int' ? 'numeric' : null });
        const v = valores[c.k];
        el.value = c.tipo === 'moeda' ? paraReais(v ?? 0) : v ?? '';
        form.append(h('label', {}, c.label), el);
      }
      entradas[c.k] = { el, tipo: c.tipo };
    }
    const erro = h('div');
    form.append(erro, h('div', { class: 'linha', style: 'margin-top:16px;justify-content:flex-end' },
      h('button', { type: 'button', class: 'btn sec', onclick: () => { dlg.close(); resolve(null); } }, 'Cancelar'),
      h('button', { class: 'btn', type: 'submit' }, 'Salvar')));
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const out = {};
      for (const [k, e] of Object.entries(entradas)) {
        if (e.get) out[k] = e.get();
        else if (e.tipo === 'bool') out[k] = e.el.checked;
        else if (e.tipo === 'moeda') { out[k] = paraCentavos(e.el.value); if (Number.isNaN(out[k])) { erro.replaceChildren(h('div', { class: 'erro' }, 'Valor inválido.')); return; } }
        else if (e.tipo === 'int') out[k] = e.el.value === '' ? null : Number(e.el.value);
        else if (e.tipo === 'arquivo') out[k] = e.el.files[0] || null;
        else out[k] = e.el.value;
      }
      dlg.close(); resolve(out);
    });
    dlg.addEventListener('close', () => dlg.remove());
    dlg.append(form); document.body.append(dlg); dlg.showModal();
  });
}

// ---------- login ----------
function telaLogin() {
  const erro = h('div');
  const email = h('input', { type: 'email', autocomplete: 'username', required: true });
  const senha = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  $app.replaceChildren(h('div', { class: 'faixa' }), h('form', {
    class: 'login', onsubmit: async (ev) => {
      ev.preventDefault();
      try {
        const r = await fetch('/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: email.value, senha: senha.value }) });
        const d = await r.json();
        if (!r.ok) throw new Error(d.erro);
        token = d.token; sessionStorage.setItem('tk', token); iniciar();
      } catch (e) { erro.replaceChildren(h('div', { class: 'erro' }, e.message)); }
    },
  }, h('h1', {}, '🍕 Painel da Pizzaria'), h('label', {}, 'E-mail'), email, h('label', {}, 'Senha'), senha, erro, h('button', { class: 'btn', style: 'width:100%;margin-top:14px' }, 'Entrar')));
}

// ---------- estrutura ----------
const ABAS = [['pedidos', 'Pedidos'], ['cardapio', 'Cardápio'], ['adicionais', 'Adicionais'], ['entrega', 'Entrega'], ['cupons', 'Cupons'], ['relatorios', 'Relatórios'], ['config', 'Configurações']];
async function iniciar() {
  await tentar(async () => { cfgLoja = await api('GET', '/config'); });
  if (!token) return;
  const conteudo = h('main');
  const nav = h('nav', { class: 'abas' }, ABAS.map(([id, t]) => h('button', {
    class: id === aba ? 'ativa' : '', 'data-aba': id, onclick: () => { aba = id; [...nav.children].forEach((b) => b.classList.toggle('ativa', b.dataset.aba === id)); render(conteudo); },
  }, t)));
  $app.replaceChildren(h('div', { class: 'faixa' }),
    h('header', { class: 'topo' }, h('h1', {}, '🍕 ' + (cfgLoja?.nome_loja || 'Pizzaria')), h('button', { class: 'btn sec pequeno', onclick: sair }, 'Sair')),
    nav, conteudo);
  render(conteudo);
  conectarStream(conteudo);
}
function render(el) {
  el.replaceChildren();
  const telas = { pedidos: telaPedidos, cardapio: telaCardapio, adicionais: telaAdicionais, entrega: telaEntrega, cupons: telaCupons, relatorios: telaRelatorios, config: telaConfig };
  tentar(() => telas[aba](el));
}
function conectarStream(conteudo) {
  if (stream) stream.close();
  stream = new EventSource('/api/admin/stream?token=' + encodeURIComponent(token));
  stream.addEventListener('pedido', (ev) => {
    const d = JSON.parse(ev.data);
    if (d.novo) { beep(); aviso(`🔔 Novo pedido #${d.id}`); }
    if (aba === 'pedidos') render(conteudo);
  });
}
function beep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)(); const o = ctx.createOscillator(); const g = ctx.createGain();
    o.connect(g); g.connect(ctx.destination); o.frequency.value = 880; g.gain.value = 0.15; o.start(); o.stop(ctx.currentTime + 0.35);
  } catch { /* som é opcional */ }
}

// ---------- pedidos ----------
const ROTULO = { recebido: 'Recebido', em_preparo: 'Em preparo', saiu_para_entrega: 'Saiu p/ entrega', pronto_retirada: 'Pronto p/ retirada', entregue: 'Entregue', cancelado: 'Cancelado' };
const FORMA = { dinheiro: 'Dinheiro', cartao: 'Cartão na maquininha', pix: 'PIX' };
function proximos(p) {
  const fim = p.tipo === 'entrega' ? 'saiu_para_entrega' : 'pronto_retirada';
  return { recebido: [['em_preparo', 'Aceitar e preparar']], em_preparo: [[fim, p.tipo === 'entrega' ? 'Saiu para entrega' : 'Pronto para retirada']], saiu_para_entrega: [['entregue', 'Marcar entregue']], pronto_retirada: [['entregue', 'Marcar retirado']] }[p.status] || [];
}
async function telaPedidos(el) {
  const filtro = h('select', { onchange: () => { telaPedidos.filtro = filtro.value; render(el); } }, h('option', { value: 'ativos' }, 'Em andamento'), h('option', { value: '' }, 'Todos (últimos 200)'));
  filtro.value = telaPedidos.filtro ?? 'ativos';
  const lista = await api('GET', '/pedidos?status=' + encodeURIComponent(filtro.value));
  el.append(h('div', { class: 'linha' }, h('h2', { class: 'espaco' }, 'Pedidos'), filtro));
  if (!lista.length) el.append(h('div', { class: 'vazio' }, 'Nenhum pedido por aqui. 🍕'));
  for (const p of lista) {
    const encerrado = ['entregue', 'cancelado'].includes(p.status);
    el.append(h('div', { class: `cartao ped ${p.status} ${encerrado ? 'encerrado' : ''}` },
      h('div', { class: 'linha' },
        h('h3', { class: 'espaco' }, `#${p.id} · ${p.nome_cliente}`),
        h('span', { class: 'etiqueta ' + (p.status === 'cancelado' ? 'off' : 'ok') }, ROTULO[p.status])),
      h('div', {}, `${hora(p.criado_em)} · ${p.tipo === 'entrega' ? '🛵 Entrega' : '🏪 Retirada'} · 📞 ${p.telefone}`),
      p.tipo === 'entrega' ? h('div', {}, `📍 ${p.endereco}${p.distancia_m != null ? ` — ${(p.distancia_m / 1000).toFixed(1).replace('.', ',')} km` : ''}`) : null,
      h('ul', {}, p.itens.map((i) => h('li', {}, `${i.quantidade}× ${i.produto_nome} (${i.tamanho})`,
        i.adicionais.length ? ` + ${i.adicionais.map((a) => a.nome).join(', ')}` : '', i.observacao ? ` — obs: ${i.observacao}` : ''))),
      p.observacao ? h('div', {}, `📝 ${p.observacao}`) : null,
      h('div', {}, `💳 ${FORMA[p.forma_pagamento]} (na ${p.tipo === 'entrega' ? 'entrega' : 'retirada'}) · `, h('strong', {}, moeda(p.total_centavos)),
        p.troco_para_centavos ? ` · troco para ${moeda(p.troco_para_centavos)}` : '',
        p.cupom_codigo ? ` · cupom ${p.cupom_codigo}` : '', p.pontos_usados ? ` · ${p.pontos_usados} pts usados` : ''),
      encerrado ? null : h('div', { class: 'linha', style: 'margin-top:10px' },
        proximos(p).map(([st, t]) => h('button', { class: 'btn', onclick: () => tentar(async () => { await api('PATCH', `/pedidos/${p.id}/status`, { status: st }); render(el); }) }, t)),
        h('button', { class: 'btn perigo', onclick: () => { if (confirm(`Cancelar o pedido #${p.id}?`)) tentar(async () => { await api('PATCH', `/pedidos/${p.id}/status`, { status: 'cancelado' }); render(el); }); } }, 'Cancelar'))));
  }
}

// ---------- tabela CRUD genérica ----------
async function crudTela(el, { titulo, rota, campos, colunas, novo }) {
  const dados = await api('GET', rota);
  const recarregar = () => render(el);
  el.append(h('div', { class: 'linha' }, h('h2', { class: 'espaco' }, titulo),
    h('button', { class: 'btn', onclick: async () => { const v = await formModal('Novo', campos, novo); if (v) tentar(async () => { await api('POST', rota, v); recarregar(); }); } }, '+ Adicionar')));
  if (!dados.length) { el.append(h('div', { class: 'vazio' }, 'Nada cadastrado ainda.')); return; }
  el.append(h('div', { class: 'tabela-rolavel' }, h('table', {},
    h('thead', {}, h('tr', {}, colunas.map(([t]) => h('th', {}, t)), h('th'))),
    h('tbody', {}, dados.map((d) => h('tr', {}, colunas.map(([, f]) => h('td', {}, f(d))),
      h('td', { style: 'white-space:nowrap;text-align:right' },
        h('button', { class: 'btn sec pequeno', onclick: async () => { const v = await formModal('Editar', campos, d); if (v) tentar(async () => { await api('PUT', `${rota}/${d.id}`, v); recarregar(); }); } }, 'Editar'), ' ',
        h('button', { class: 'btn perigo pequeno', onclick: () => { if (confirm('Excluir este item?')) tentar(async () => { await api('DELETE', `${rota}/${d.id}`); recarregar(); }); } }, 'Excluir'))))))));
}
const etq = (ok, a = 'Ativo', b = 'Inativo') => h('span', { class: 'etiqueta ' + (ok ? 'ok' : 'off') }, ok ? a : b);

function telaAdicionais(el) {
  return crudTela(el, { titulo: 'Adicionais e bordas', rota: '/adicionais', novo: { disponivel: true },
    campos: [{ k: 'nome', label: 'Nome', tipo: 'texto' }, { k: 'preco_centavos', label: 'Preço (R$)', tipo: 'moeda' }, { k: 'disponivel', label: 'Disponível', tipo: 'bool' }],
    colunas: [['Nome', (d) => d.nome], ['Preço', (d) => moeda(d.preco_centavos)], ['Status', (d) => etq(d.disponivel, 'Disponível', 'Indisponível')]] });
}
async function telaEntrega(el) {
  const c = await api('GET', '/config');
  const km = (m) => String(m / 1000).replace('.', ',');
  const kmParaM = (v) => Math.round(Number(String(v).replace(',', '.')) * 1000);
  const campo = (valor) => h('input', { inputmode: 'decimal', value: valor, style: 'width:90px' });
  const f1 = campo(km(c.entrega_faixa1_ate_m)), f2 = campo(km(c.entrega_faixa2_ate_m)), lim = campo(km(c.entrega_limite_m));
  const t2 = campo(paraReais(Number(c.entrega_faixa2_taxa_centavos))), t3 = campo(paraReais(Number(c.entrega_faixa3_taxa_centavos)));
  const cidade = h('input', { value: c.cidade_uf, placeholder: 'Ex.: Campinas - SP' }), loja = h('input', { value: c.endereco_loja, placeholder: 'Rua, número, bairro' });
  const salvarFaixas = () => tentar(async () => {
    const vals = [kmParaM(f1.value), kmParaM(f2.value), kmParaM(lim.value), paraCentavos(t2.value), paraCentavos(t3.value)];
    if (vals.some(Number.isNaN)) throw new Error('Confira os números digitados.');
    await api('PUT', '/config', { cidade_uf: cidade.value, endereco_loja: loja.value, entrega_faixa1_ate_m: vals[0], entrega_faixa2_ate_m: vals[1], entrega_limite_m: vals[2], entrega_faixa2_taxa_centavos: vals[3], entrega_faixa3_taxa_centavos: vals[4] });
    aviso('Entrega salva ✔'); render(el);
  });
  const teste = h('input', { placeholder: 'Rua, número e bairro de um cliente' }), resultado = h('div', { style: 'margin-top:8px' });
  el.append(h('h2', {}, 'Entrega por distância'),
    h('div', { class: 'cartao' }, h('h3', {}, 'Onde fica a pizzaria'),
      h('label', {}, 'Endereço completo da pizzaria (ponto de partida das entregas)'), loja,
      h('label', {}, 'Cidade e estado (somado ao endereço digitado pelo cliente)'), cidade,
      h('small', {}, 'A distância é medida pelo caminho das ruas, com o Google Maps, a partir deste endereço.')),
    h('div', { class: 'cartao' }, h('h3', {}, 'Faixas de preço'),
      h('div', { class: 'linha' }, 'De 0 até', f1, 'km: ', h('strong', {}, 'grátis')),
      h('div', { class: 'linha', style: 'margin-top:8px' }, 'Acima disso, até', f2, 'km: R$', t2),
      h('div', { class: 'linha', style: 'margin-top:8px' }, 'Acima disso, até', lim, 'km: R$', t3),
      h('small', {}, 'Acima do último limite a pizzaria não entrega, e o app avisa o cliente.'),
      h('div', { style: 'margin-top:12px' }, h('button', { class: 'btn', onclick: salvarFaixas }, 'Salvar entrega'))),
    h('div', { class: 'cartao' }, h('h3', {}, 'Testar um endereço'), teste,
      h('button', { class: 'btn sec', style: 'margin-top:8px', onclick: () => tentar(async () => {
        resultado.replaceChildren('Calculando…');
        try { const r = await api('POST', '/entrega/testar', { endereco: teste.value }); resultado.replaceChildren(h('div', { class: 'ok' }, `${r.distancia_texto} → ${r.taxa_centavos ? moeda(r.taxa_centavos) : 'frete grátis'}`)); }
        catch (er) { resultado.replaceChildren(h('div', { class: 'erro' }, er.message)); }
      }) }, 'Calcular'), resultado));
}
function telaCupons(el) {
  return crudTela(el, { titulo: 'Cupons de desconto', rota: '/cupons', novo: { ativo: true, tipo: 'percentual', minimo_centavos: 0 },
    campos: [{ k: 'codigo', label: 'Código (ex.: BENVENUTO10)', tipo: 'texto' },
      { k: 'tipo', label: 'Tipo', tipo: 'select', opcoes: [['percentual', 'Percentual (%)'], ['valor', 'Valor fixo (em centavos)']] },
      { k: 'valor', label: 'Valor (% ou centavos, ex.: 10 ou 500)', tipo: 'int' },
      { k: 'minimo_centavos', label: 'Pedido mínimo (R$)', tipo: 'moeda' },
      { k: 'usos_max', label: 'Limite de usos (vazio = ilimitado)', tipo: 'int' },
      { k: 'validade', label: 'Válido até', tipo: 'data' }, { k: 'ativo', label: 'Ativo', tipo: 'bool' }],
    colunas: [['Código', (d) => d.codigo], ['Desconto', (d) => d.tipo === 'percentual' ? `${d.valor}%` : moeda(d.valor)], ['Mínimo', (d) => moeda(d.minimo_centavos)],
      ['Usos', (d) => `${d.usos}${d.usos_max != null ? ' / ' + d.usos_max : ''}`], ['Validade', (d) => d.validade || '—'], ['Status', (d) => etq(d.ativo)]] });
}

// ---------- cardápio ----------
async function telaCardapio(el) {
  const [cats, prods] = await Promise.all([api('GET', '/categorias'), api('GET', '/produtos')]);
  const recarregar = () => render(el);
  const campoCat = [{ k: 'nome', label: 'Nome da categoria', tipo: 'texto' }, { k: 'ordem', label: 'Ordem de exibição', tipo: 'int' },
    { k: 'meio_a_meio', label: 'Permite meio a meio (pizzas)', tipo: 'bool' }, { k: 'ativa', label: 'Visível no app', tipo: 'bool' }];
  el.append(h('div', { class: 'linha' }, h('h2', { class: 'espaco' }, 'Cardápio'),
    h('button', { class: 'btn sec', onclick: async () => { const v = await formModal('Nova categoria', campoCat, { ativa: true, ordem: cats.length + 1, meio_a_meio: false }); if (v) tentar(async () => { await api('POST', '/categorias', { ...v, ordem: v.ordem || 0 }); recarregar(); }); } }, '+ Categoria'),
    h('button', { class: 'btn', onclick: () => editarProduto(null, cats, recarregar) }, '+ Produto')));
  if (!cats.length) { el.append(h('div', { class: 'vazio' }, 'Comece criando uma categoria (ex.: Pizzas Salgadas).')); return; }
  for (const c of cats) {
    const lista = prods.filter((p) => p.categoria_id === c.id);
    el.append(h('div', { class: 'cartao' },
      h('div', { class: 'linha' }, h('h3', { class: 'espaco', style: 'margin:0' }, c.nome, ' ', etq(c.ativa, 'Visível', 'Oculta'), c.meio_a_meio ? ' ' : null, c.meio_a_meio ? h('span', { class: 'etiqueta neutra' }, 'meio a meio') : null),
        h('button', { class: 'btn sec pequeno', onclick: async () => { const v = await formModal('Editar categoria', campoCat, c); if (v) tentar(async () => { await api('PUT', `/categorias/${c.id}`, { ...v, ordem: v.ordem || 0 }); recarregar(); }); } }, 'Editar'),
        h('button', { class: 'btn perigo pequeno', onclick: () => { if (confirm(`Excluir "${c.nome}" e TODOS os seus produtos?`)) tentar(async () => { await api('DELETE', `/categorias/${c.id}`); recarregar(); }); } }, 'Excluir')),
      lista.length ? h('div', { class: 'tabela-rolavel', style: 'margin-top:10px' }, h('table', {}, h('tbody', {}, lista.map((p) => h('tr', {},
        h('td', { style: 'width:56px' }, p.imagem ? h('img', { class: 'miniatura', src: p.imagem, alt: '' }) : h('div', { class: 'miniatura' })),
        h('td', {}, h('strong', {}, p.nome), h('div', { style: 'color:#6b7280;font-size:13px' }, p.descricao)),
        h('td', {}, p.tamanhos.map((t) => h('div', {}, `${t.nome}: ${moeda(t.preco_centavos)}`))),
        h('td', {}, etq(p.disponivel, 'Disponível', 'Indisponível')),
        h('td', { style: 'white-space:nowrap;text-align:right' },
          h('button', { class: 'btn sec pequeno', onclick: () => tentar(async () => { await api('PUT', `/produtos/${p.id}`, { ...p, disponivel: !p.disponivel }); recarregar(); }) }, p.disponivel ? 'Pausar' : 'Ativar'), ' ',
          h('button', { class: 'btn sec pequeno', onclick: () => editarProduto(p, cats, recarregar) }, 'Editar'), ' ',
          h('button', { class: 'btn perigo pequeno', onclick: () => { if (confirm(`Excluir "${p.nome}"?`)) tentar(async () => { await api('DELETE', `/produtos/${p.id}`); recarregar(); }); } }, 'Excluir'))))))) : h('div', { class: 'vazio' }, 'Sem produtos nesta categoria.')));
  }
}
async function editarProduto(p, cats, recarregar) {
  const campos = [
    { k: 'categoria_id', label: 'Categoria', tipo: 'select', opcoes: cats.map((c) => [c.id, c.nome]) },
    { k: 'nome', label: 'Nome', tipo: 'texto' }, { k: 'descricao', label: 'Descrição / ingredientes', tipo: 'longo' },
    { k: 'tamanhos', label: 'Tamanhos e preços (bebidas: use "Único")', tipo: 'tamanhos' },
    { k: 'ordem', label: 'Ordem de exibição', tipo: 'int' }, { k: 'imagem_arquivo', label: 'Foto (JPG, PNG ou WEBP até 3 MB)', tipo: 'arquivo' },
    { k: 'disponivel', label: 'Disponível', tipo: 'bool' }];
  const v = await formModal(p ? 'Editar produto' : 'Novo produto', campos, p || { disponivel: true, ordem: 0 });
  if (!v) return;
  const { imagem_arquivo: foto, ...corpo } = v;
  corpo.categoria_id = Number(corpo.categoria_id); corpo.ordem = corpo.ordem || 0;
  await tentar(async () => {
    const salvo = p ? await api('PUT', `/produtos/${p.id}`, corpo) : await api('POST', '/produtos', corpo);
    if (foto) { const fd = new FormData(); fd.append('imagem', foto); await api('POST', `/produtos/${salvo.id}/imagem`, fd); }
    recarregar();
  });
}

// ---------- relatórios ----------
async function telaRelatorios(el) {
  const hoje = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
  const de = h('input', { type: 'date', value: telaRelatorios.de || hoje }), ate = h('input', { type: 'date', value: telaRelatorios.ate || hoje });
  const r = await api('GET', `/relatorios?de=${de.value}&ate=${ate.value}`);
  const go = () => { telaRelatorios.de = de.value; telaRelatorios.ate = ate.value; render(el); };
  el.append(h('h2', {}, 'Relatórios de vendas'), h('div', { class: 'linha cartao' }, h('span', {}, 'De'), de, h('span', {}, 'até'), ate, h('button', { class: 'btn', onclick: go }, 'Atualizar')),
    h('div', { class: 'grade' },
      h('div', { class: 'cartao' }, 'Pedidos', h('div', { class: 'num' }, r.pedidos)),
      h('div', { class: 'cartao' }, 'Faturamento', h('div', { class: 'num' }, moeda(r.faturamento_centavos))),
      h('div', { class: 'cartao' }, 'Ticket médio', h('div', { class: 'num' }, moeda(r.ticket_medio_centavos)))),
    h('div', { class: 'grade' },
      h('div', { class: 'cartao' }, h('h3', {}, 'Por forma de pagamento'), r.por_pagamento.length ? r.por_pagamento.map((x) => h('div', {}, `${FORMA[x.forma_pagamento]}: ${x.pedidos} pedido(s) · ${moeda(x.total_centavos)}`)) : 'Sem vendas.'),
      h('div', { class: 'cartao' }, h('h3', {}, 'Retirada x Entrega'), r.por_tipo.length ? r.por_tipo.map((x) => h('div', {}, `${x.tipo === 'entrega' ? 'Entrega' : 'Retirada'}: ${x.pedidos} pedido(s) · ${moeda(x.total_centavos)}`)) : 'Sem vendas.'),
      h('div', { class: 'cartao' }, h('h3', {}, 'Mais vendidos'), r.mais_vendidos.length ? r.mais_vendidos.map((x) => h('div', {}, `${x.quantidade}× ${x.nome}`)) : 'Sem vendas.')));
}

// ---------- configurações ----------
const DIAS = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
async function telaConfig(el) {
  const c = await api('GET', '/config');
  const txt = (k, v) => h('input', { value: v ?? '', 'data-k': k });
  const nome = txt('nome_loja', c.nome_loja), tel = txt('telefone_loja', c.telefone_loja), end = txt('endereco_loja', c.endereco_loja), pix = txt('pix_chave', c.pix_chave);
  const minimo = h('input', { value: paraReais(c.pedido_minimo_centavos), inputmode: 'decimal' });
  const ppr = h('input', { type: 'number', min: 0, value: c.pontos_por_real }), cpp = h('input', { type: 'number', min: 1, value: c.centavos_por_ponto });
  const modo = h('select', {}, h('option', { value: 'auto' }, 'Automático (pelos horários abaixo)'), h('option', { value: 'aberta' }, 'Forçar ABERTA'), h('option', { value: 'fechada' }, 'Forçar FECHADA'));
  modo.value = c.loja_aberta_manual;
  const ret = h('input', { type: 'checkbox' }), ent = h('input', { type: 'checkbox' });
  ret.checked = c.retirada_ativa === '1'; ent.checked = c.entrega_ativa === '1';
  const linhasH = c.horarios.map((d, i) => {
    const fecha = h('input', { type: 'checkbox' }); fecha.checked = !d;
    const a = h('input', { type: 'time', value: d?.abre || '18:00' }), f = h('input', { type: 'time', value: d?.fecha || '23:00' });
    return { fecha, a, f, el: h('div', { class: 'linha', style: 'margin-bottom:6px' }, h('strong', { style: 'width:80px' }, DIAS[i]), a, 'até', f, h('label', { class: 'linha', style: 'margin:0' }, fecha, 'Fechado')) };
  });
  const salvar = () => tentar(async () => {
    const m = paraCentavos(minimo.value);
    if (Number.isNaN(m)) throw new Error('Pedido mínimo inválido.');
    await api('PUT', '/config', {
      nome_loja: nome.value, telefone_loja: tel.value, endereco_loja: end.value, pix_chave: pix.value, pedido_minimo_centavos: m,
      pontos_por_real: Number(ppr.value), centavos_por_ponto: Number(cpp.value), loja_aberta_manual: modo.value, retirada_ativa: ret.checked, entrega_ativa: ent.checked,
      horarios: linhasH.map((l) => (l.fecha.checked ? null : { abre: l.a.value, fecha: l.f.value })),
    });
    aviso('Configurações salvas ✔'); cfgLoja = await api('GET', '/config');
  });
  const sAtual = h('input', { type: 'password', autocomplete: 'current-password' }), sNova = h('input', { type: 'password', autocomplete: 'new-password' });
  el.append(h('h2', {}, 'Configurações'),
    h('div', { class: 'cartao' }, h('h3', {}, 'Pizzaria'), h('label', {}, 'Nome'), nome, h('label', {}, 'Telefone / WhatsApp'), tel, h('label', {}, 'Endereço'), end,
      h('label', {}, 'Chave PIX (exibida ao cliente que escolher PIX)'), pix, h('label', {}, 'Pedido mínimo (R$)'), minimo),
    h('div', { class: 'cartao' }, h('h3', {}, 'Funcionamento'), h('label', {}, 'Loja'), modo,
      h('label', { class: 'linha' }, ret, 'Aceitar retirada'), h('label', { class: 'linha' }, ent, 'Aceitar entrega'),
      h('h4', {}, 'Horários'), linhasH.map((l) => l.el), h('small', {}, 'Se o horário de fechamento for menor que o de abertura (ex.: 18:00 até 01:00), a loja fecha após a meia-noite.')),
    h('div', { class: 'cartao' }, h('h3', {}, 'Fidelidade'), h('label', {}, 'Pontos ganhos a cada R$ 1,00 gasto'), ppr, h('label', {}, 'Valor de cada ponto no resgate (centavos)'), cpp,
      h('small', {}, 'Padrão: 1 ponto por real; 10 centavos por ponto (100 pontos = R$ 10,00). Os pontos são creditados quando o pedido é marcado como entregue.')),
    h('button', { class: 'btn', onclick: salvar }, 'Salvar configurações'),
    h('div', { class: 'cartao', style: 'margin-top:16px' }, h('h3', {}, 'Trocar senha do administrador'), h('label', {}, 'Senha atual'), sAtual, h('label', {}, 'Nova senha (mín. 8 caracteres)'), sNova,
      h('button', { class: 'btn sec', style: 'margin-top:10px', onclick: () => tentar(async () => { await api('POST', '/senha', { senha_atual: sAtual.value, senha_nova: sNova.value }); sAtual.value = sNova.value = ''; aviso('Senha alterada ✔'); }) }, 'Alterar senha')));
}

token ? iniciar() : telaLogin();
})();
