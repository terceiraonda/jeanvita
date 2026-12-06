// Taxa de entrega por distância (caminho real das ruas, via Google Routes API).
const { getConfig } = require('./db');

class ErroEntrega extends Error {
  constructor(msg, status = 400) { super(msg); this.status = status; }
}

const normalizar = (s) => String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
const kmTexto = (m) => (m / 1000).toFixed(1).replace('.', ',') + ' km';

// Faixas: até faixa1 grátis; até faixa2 taxa2; até o limite taxa3; acima disso não entrega.
function taxaPorDistancia(cfg, metros) {
  const f1 = Number(cfg.entrega_faixa1_ate_m), f2 = Number(cfg.entrega_faixa2_ate_m), lim = Number(cfg.entrega_limite_m);
  if (metros > lim) throw new ErroEntrega(`Ainda não entregamos nesse endereço (fica a ${kmTexto(metros)}; entregamos até ${kmTexto(lim)}).`);
  if (metros <= f1) return 0;
  if (metros <= f2) return Number(cfg.entrega_faixa2_taxa_centavos);
  return Number(cfg.entrega_faixa3_taxa_centavos);
}

async function distanciaGoogle(origem, destino) {
  const chave = process.env.GOOGLE_MAPS_API_KEY;
  if (process.env.DISTANCIA_TESTE_KM) return Math.round(Number(process.env.DISTANCIA_TESTE_KM) * 1000); // só para testes sem chave
  if (!chave) throw new ErroEntrega('Entrega indisponível no momento (cálculo de distância não configurado).', 503);
  let r;
  try {
    r = await fetch('https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': chave, 'X-Goog-FieldMask': 'originIndex,destinationIndex,distanceMeters,condition,status' },
      body: JSON.stringify({ origins: [{ waypoint: { address: origem } }], destinations: [{ waypoint: { address: destino } }], travelMode: 'DRIVE', regionCode: 'BR', languageCode: 'pt-BR' }),
      signal: AbortSignal.timeout(8000),
    });
  } catch { throw new ErroEntrega('Não foi possível calcular a distância agora. Tente novamente.', 503); }
  if (!r.ok) {
    console.error('Google Routes API falhou:', r.status, (await r.text().catch(() => '')).slice(0, 300));
    throw new ErroEntrega('Não foi possível calcular a distância agora. Tente novamente.', 503);
  }
  const el = (await r.json())?.[0];
  if (!el || el.condition !== 'ROUTE_EXISTS' || !Number.isFinite(el.distanceMeters)) throw new ErroEntrega('Não encontramos esse endereço. Confira rua, número e bairro.');
  return el.distanceMeters;
}

// Devolve { distancia_m, taxa_centavos }. Usa cache para não pagar o Google duas vezes pelo mesmo endereço.
function criarEntrega(db, buscar = distanciaGoogle) {
  const recentes = new Map(); // limite de consultas novas por cliente (proteção do custo da API)
  async function calcular(endereco, clienteId) {
    const cfg = getConfig(db);
    const end = String(endereco || '').trim();
    if (end.length < 8 || end.length > 200) throw new ErroEntrega('Informe o endereço completo (rua, número e bairro).');
    if (!cfg.endereco_loja.trim() || !cfg.cidade_uf.trim()) throw new ErroEntrega('Entrega indisponível no momento (endereço da pizzaria não configurado).', 503);
    const destino = `${end}, ${cfg.cidade_uf}, Brasil`;
    const origem = cfg.endereco_loja.includes(cfg.cidade_uf) ? cfg.endereco_loja : `${cfg.endereco_loja}, ${cfg.cidade_uf}, Brasil`;
    const chave = normalizar(origem) + '|' + normalizar(destino);
    let linha = db.prepare('SELECT distancia_m FROM cache_distancia WHERE chave = ?').get(chave);
    let metros = linha?.distancia_m;
    if (metros == null) {
      const agora = Date.now();
      const lista = (recentes.get(clienteId) || []).filter((t) => agora - t < 3600e3);
      if (lista.length >= 20) throw new ErroEntrega('Muitas consultas de endereço. Tente novamente mais tarde.', 429);
      lista.push(agora); recentes.set(clienteId, lista);
      metros = await buscar(origem, destino);
      db.prepare('INSERT OR REPLACE INTO cache_distancia (chave, distancia_m) VALUES (?, ?)').run(chave, metros);
    }
    return { distancia_m: metros, taxa_centavos: taxaPorDistancia(cfg, metros) };
  }
  return { calcular };
}

module.exports = { criarEntrega, taxaPorDistancia, ErroEntrega, kmTexto };
