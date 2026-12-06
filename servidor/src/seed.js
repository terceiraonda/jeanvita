// Uso: ADMIN_EMAIL=voce@email.com ADMIN_SENHA='senha-forte' npm run seed
// Cria (ou atualiza a senha d)o administrador e, se o cardápio estiver vazio, um cardápio de exemplo.
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { openDb } = require('./db');

const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const db = openDb(path.join(dataDir, 'pizzaria.db'));

const email = (process.env.ADMIN_EMAIL || '').toLowerCase().trim();
if (!email) { console.error('Defina ADMIN_EMAIL (e, de preferência, ADMIN_SENHA).'); process.exit(1); }
let senha = process.env.ADMIN_SENHA;
let gerada = false;
if (!senha) { senha = crypto.randomBytes(9).toString('base64url'); gerada = true; }
if (senha.length < 8) { console.error('A senha deve ter ao menos 8 caracteres.'); process.exit(1); }
db.prepare('INSERT INTO admins (email, senha_hash) VALUES (?, ?) ON CONFLICT(email) DO UPDATE SET senha_hash = excluded.senha_hash')
  .run(email, bcrypt.hashSync(senha, 10));
console.log(`Administrador: ${email}`);
if (gerada) console.log(`Senha gerada (guarde e troque no painel): ${senha}`);

if (!db.prepare('SELECT 1 FROM categorias LIMIT 1').get()) {
  const cat = db.prepare('INSERT INTO categorias (nome, ordem, meio_a_meio) VALUES (?,?,?)');
  const prod = db.prepare('INSERT INTO produtos (categoria_id, nome, descricao, ordem) VALUES (?,?,?,?)');
  const tam = db.prepare('INSERT INTO tamanhos (produto_id, nome, preco_centavos) VALUES (?,?,?)');
  const pizzas = cat.run('Pizzas Salgadas', 1, 1).lastInsertRowid;
  [
    ['Margherita', 'Molho de tomate, muçarela, manjericão fresco e azeite', 4000, 5200, 6400],
    ['Calabresa', 'Muçarela, calabresa fatiada e cebola', 4200, 5400, 6600],
    ['Quatro Queijos', 'Muçarela, provolone, gorgonzola e parmesão', 4600, 5800, 7000],
    ['Napolitana', 'Muçarela, tomate fatiado, parmesão e orégano', 4200, 5400, 6600],
  ].forEach(([n, d, p, m, g], i) => {
    const id = prod.run(pizzas, n, d, i).lastInsertRowid;
    tam.run(id, 'Pequena', p); tam.run(id, 'Média', m); tam.run(id, 'Grande', g);
  });
  const doces = cat.run('Pizzas Doces', 2, 1).lastInsertRowid;
  const id = prod.run(doces, 'Chocolate com Morango', 'Chocolate ao leite e morangos frescos', 0).lastInsertRowid;
  tam.run(id, 'Pequena', 4400); tam.run(id, 'Média', 5600); tam.run(id, 'Grande', 6800);
  const beb = cat.run('Bebidas', 3, 0).lastInsertRowid;
  [['Refrigerante 2L', 1200], ['Suco de Laranja 500ml', 900], ['Água sem gás', 500]].forEach(([n, p], i) => {
    tam.run(prod.run(beb, n, '', i).lastInsertRowid, 'Único', p);
  });
  const ad = db.prepare('INSERT INTO adicionais (nome, preco_centavos) VALUES (?,?)');
  ad.run('Borda recheada de catupiry', 800); ad.run('Borda recheada de cheddar', 800); ad.run('Bacon extra', 600);
  const bairro = db.prepare('INSERT INTO bairros (nome, taxa_centavos) VALUES (?,?)');
  bairro.run('Centro', 500); bairro.run('Jardim América', 800); bairro.run('Vila Nova', 1000);
  db.prepare("INSERT INTO cupons (codigo, tipo, valor, minimo_centavos) VALUES ('BENVENUTO10','percentual',10,3000)").run();
  console.log('Cardápio de exemplo criado (edite ou apague no painel).');
}
