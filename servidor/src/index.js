const path = require('path');
const { openDb } = require('./db');
const { criarPush } = require('./push');
const { createApp } = require('./app');
const { criarEntrega } = require('./entrega');

const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const db = openDb(path.join(dataDir, 'pizzaria.db'));
const push = criarPush(db);
const app = createApp({ db, push, entrega: criarEntrega(db), uploadsDir: process.env.UPLOADS_DIR || path.join(dataDir, 'uploads') });
const porta = Number(process.env.PORT) || 3000;
app.listen(porta, () => console.log(`Servidor em http://localhost:${porta}  |  Painel: http://localhost:${porta}/admin/`));
