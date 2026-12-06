const webpush = require('web-push');

function criarPush(db) {
  const get = (k) => db.prepare('SELECT valor FROM config WHERE chave = ?').get(k)?.valor;
  const set = (k, v) => db.prepare('INSERT OR REPLACE INTO config (chave, valor) VALUES (?, ?)').run(k, v);
  if (!get('vapid_public')) {
    const k = webpush.generateVAPIDKeys();
    set('vapid_public', k.publicKey);
    set('vapid_private', k.privateKey);
  }
  webpush.setVapidDetails(process.env.VAPID_EMAIL || 'mailto:contato@pizzaria.example', get('vapid_public'), get('vapid_private'));

  async function enviarParaCliente(clienteId, payload) {
    const subs = db.prepare('SELECT * FROM push_subs WHERE cliente_id = ?').all(clienteId);
    const corpo = JSON.stringify(payload);
    await Promise.all(subs.map(async (s) => {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, corpo);
      } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) db.prepare('DELETE FROM push_subs WHERE id = ?').run(s.id);
        else console.error('Falha no push:', e.statusCode || e.message);
      }
    }));
  }
  return { publicKey: get('vapid_public'), enviarParaCliente };
}

module.exports = { criarPush };
