// Horário de funcionamento (fuso de São Paulo). horarios: array de 7 posições, 0 = domingo.
const DIAS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function agoraSP(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t).value;
  return { dia: DIAS[get('weekday')], minutos: Number(get('hour')) * 60 + Number(get('minute')) };
}

function toMin(hhmm) {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm || '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

function lojaAberta(cfg, date = new Date()) {
  if (cfg.loja_aberta_manual === 'aberta') return true;
  if (cfg.loja_aberta_manual === 'fechada') return false;
  let horarios;
  try { horarios = JSON.parse(cfg.horarios); } catch { return false; }
  const { dia, minutos } = agoraSP(date);
  const dentro = (h, depoisDaMeiaNoite) => {
    if (!h) return false;
    const a = toMin(h.abre), f = toMin(h.fecha);
    if (a === null || f === null) return false;
    if (a < f) return !depoisDaMeiaNoite && minutos >= a && minutos < f;
    // janela que atravessa a meia-noite
    return depoisDaMeiaNoite ? minutos < f : minutos >= a;
  };
  return dentro(horarios[dia], false) || dentro(horarios[(dia + 6) % 7], true);
}

module.exports = { lojaAberta, agoraSP };
