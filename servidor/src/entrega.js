// Entrega por raio: o cliente informa o CEP; o ViaCEP devolve rua e bairro e o OpenStreetMap
// (Nominatim) dá a localização. A distância é em linha reta até o CEP da pizzaria. Tudo gratuito, sem chave.
const { getConfig } = require('./db');

class ErroEntrega extends Error {
  constructor(msg, status = 400) { super(msg); this.status = status; }
}

const kmTexto = (m) => (m / 1000).toFixed(1).replace('.', ',') + ' km';
const soDigitos = (s) => String(s || '').replace(/\D/g, '');
const cepFormatado = (c) => `${c.slice(0, 5)}-${c.slice(5)}`;

function haversineMetros(a, b) {
  const rad = (g) => (g * Math.PI) / 180, R = 6371000;
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(x)));
}

// Faixas: até faixa1 grátis; até faixa2 taxa2; até o limite taxa3; acima disso não entrega.
function taxaPorDistancia(cfg, metros) {
  const f1 = Number(cfg.entrega_faixa1_ate_m), f2 = Number(cfg.entrega_faixa2_ate_m), lim = Number(cfg.entrega_limite_m);
  if (metros > lim) throw new ErroEntrega(`Ainda não entregamos nesse endereço (fica a cerca de ${kmTexto(metros)}; entregamos até ${kmTexto(lim)} da pizzaria).`);
  if (metros <= f1) return 0;
  if (metros <= f2) return Number(cfg.entrega_faixa2_taxa_centavos);
  return Number(cfg.entrega_faixa3_taxa_centavos);
}

// ---- serviços externos gratuitos ----
const servicosReais = {
  async viacep(cep) {
    let r;
    try { r = await fetch(`https://viacep.com.br/ws/${cep}/json/`, { signal: AbortSignal.timeout(8000) }); }
    catch { throw new ErroEntrega('Não foi possível consultar o CEP agora. Tente novamente.', 503); }
    if (r.status === 400) throw new ErroEntrega('CEP inválido.');
    if (!r.ok) throw new ErroEntrega('Não foi possível consultar o CEP agora. Tente novamente.', 503);
    const d = await r.json();
    if (d.erro) throw new ErroEntrega('CEP não encontrado. Confira os números.');
    return { logradouro: d.logradouro || '', bairro: d.bairro || '', cidade: d.localidade || '', uf: d.uf || '' };
  },
  async geocodificar(q) {
    const url = new URL('https://nominatim.openstreetmap.org/search');
    url.search = new URLSearchParams({ q, format: 'jsonv2', limit: '1', countrycodes: 'br', ...(process.env.NOMINATIM_EMAIL ? { email: process.env.NOMINATIM_EMAIL } : {}) });
    let r;
    try { r = await fetch(url, { headers: { 'User-Agent': 'PizzariaApp/1.0' }, signal: AbortSignal.timeout(10000) }); }
    catch { throw new ErroEntrega('Não foi possível localizar o endereço agora. Tente novamente.', 503); }
    if (!r.ok) throw new ErroEntrega('Não foi possível localizar o endereço agora. Tente novamente.', 503);
    const j = await r.json();
    return j[0] ? { lat: Number(j[0].lat), lon: Number(j[0].lon) } : null;
  },
};

function criarEntrega(db, svc = servicosReais) {
  const recentes = new Map(); // limite de consultas novas por cliente (respeita o uso gratuito dos serviços)
  let fila = Promise.resolve(); // Nominatim pede no máximo 1 consulta por segundo
  const geocodificarFila = (q) => {
    const p = fila.then(() => svc.geocodificar(q));
    fila = p.catch(() => {}).then(() => new Promise((ok) => setTimeout(ok, svc === servicosReais ? 1100 : 0)));
    return p;
  };

  // Resolve um CEP para { logradouro, bairro, cidade, uf, lat, lon, precisao } (com cache)
  async function localizarCep(cep, clienteId) {
    const c = db.prepare('SELECT * FROM cache_cep WHERE cep = ?').get(cep);
    if (c) return { logradouro: c.logradouro, bairro: c.bairro, cidade: c.cidade, uf: c.uf, lat: c.lat, lon: c.lon, precisao: c.precisao };
    const agora = Date.now();
    const lista = (recentes.get(clienteId) || []).filter((t) => agora - t < 3600e3);
    if (lista.length >= 15) throw new ErroEntrega('Muitas consultas de CEP. Tente novamente mais tarde.', 429);
    lista.push(agora); recentes.set(clienteId, lista);
    const d = await svc.viacep(cep);
    let pos = null, precisao = 'rua';
    if (d.logradouro) pos = await geocodificarFila(`${d.logradouro}, ${d.bairro}, ${d.cidade}, ${d.uf}, Brasil`);
    if (!pos && d.bairro) { pos = await geocodificarFila(`${d.bairro}, ${d.cidade}, ${d.uf}, Brasil`); precisao = 'bairro'; }
    if (!pos) throw new ErroEntrega('Não conseguimos localizar esse endereço no mapa. Fale com a pizzaria.');
    db.prepare('INSERT OR REPLACE INTO cache_cep (cep, logradouro, bairro, cidade, uf, lat, lon, precisao) VALUES (?,?,?,?,?,?,?,?)')
      .run(cep, d.logradouro, d.bairro, d.cidade, d.uf, pos.lat, pos.lon, precisao);
    return { ...d, ...pos, precisao };
  }

  // Devolve { cep, rua, bairro, cidade, uf, distancia_m, taxa_centavos }
  async function calcular(cepBruto, clienteId) {
    const cep = soDigitos(cepBruto);
    if (cep.length !== 8) throw new ErroEntrega('Digite o CEP com 8 números.');
    const cfg = getConfig(db);
    const cepLoja = soDigitos(cfg.cep_loja);
    if (cepLoja.length !== 8) throw new ErroEntrega('Entrega indisponível no momento (CEP da pizzaria não configurado).', 503);
    const loja = await localizarCep(cepLoja, clienteId);
    const dest = await localizarCep(cep, clienteId);
    const distancia_m = haversineMetros(loja, dest);
    return { cep, rua: dest.logradouro, bairro: dest.bairro, cidade: dest.cidade, uf: dest.uf, distancia_m, taxa_centavos: taxaPorDistancia(cfg, distancia_m) };
  }
  return { calcular };
}

module.exports = { criarEntrega, taxaPorDistancia, haversineMetros, ErroEntrega, kmTexto, cepFormatado, soDigitos, servicosReais };
