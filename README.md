# Pizzaria Vita La Mia Vita

Sistema de pedidos da pizzaria: **servidor + painel administrativo** (Fase 1) e **app do cliente em PWA com notificações push** (Fase 2). O mesmo servidor entrega os dois: app do cliente em `/` e painel em `/admin/`.

## Servidor (`servidor/`)

Node.js 22.5+ · Express · SQLite embutido no Node (nada para compilar) · Web Push (VAPID).

```bash
cd servidor
npm install
ADMIN_EMAIL=voce@email.com ADMIN_SENHA='uma-senha-forte' npm run seed   # cria o admin + cardápio de exemplo
npm start                                                                # http://localhost:3000
```

- Painel admin: `http://localhost:3000/admin/`
- Dados em `servidor/data/` (banco e fotos) — fora do git. Variáveis: `PORT`, `DATA_DIR`, `UPLOADS_DIR`, `VAPID_EMAIL`.
- Testes: `npm test`

### Painel admin
Pedidos em tempo real (com aviso sonoro) e mudança de status, cardápio (categorias, produtos com foto, tamanhos/preços, meio a meio), adicionais/bordas, bairros e taxas, cupons, relatórios de vendas, horários, fidelidade e troca de senha.

### API do app cliente
`GET /api/config` · `POST /api/entrega/calcular` · `GET /api/cardapio` · `POST /api/auth/cliente` · `POST /api/pedidos/calcular` · `POST /api/pedidos` · `GET /api/pedidos` · `POST /api/cupons/validar` · `POST /api/push/inscrever`

Todos os preços são calculados no servidor. Pagamento hoje: **na retirada/entrega** (dinheiro com troco, cartão na maquininha ou PIX). Os pedidos já têm os campos `momento_pagamento` e `pagamento_status` para a futura cobrança pelo app.

### Fidelidade
1 ponto por R$ 1,00 (configurável), creditado quando o pedido é marcado como entregue; 100 pontos = R$ 10,00 de desconto. Cancelar devolve pontos e cupom.

## App do cliente (`servidor/publico/app/`)
PWA instalável (manifest, service worker, ícones) nas cores da bandeira italiana: cardápio por categoria, tamanhos, meio a meio, adicionais, carrinho, retirada/entrega, pagamento na hora (dinheiro com troco, cartão, PIX), cupom, pontos, acompanhamento do pedido e **notificações push** a cada mudança de status.

- Push exige **HTTPS** (exceto `localhost`). No iPhone (iOS 16.4+) o cliente precisa adicionar o app à Tela de Início.
- As chaves VAPID são geradas no primeiro start e guardadas no banco. Defina `VAPID_EMAIL=mailto:voce@dominio.com` em produção.

## Entrega por distância (Google Maps)
Taxa pela distância real de carro, da pizzaria até o cliente (padrão: até 1 km grátis · até 5 km R$ 10 · até 10 km R$ 15 · acima disso não entrega; tudo editável no painel › Entrega).

1. No Google Cloud, crie uma chave de API e ative a **Routes API**. Restrinja a chave a essa API e defina um limite de gasto.
2. Inicie o servidor com `GOOGLE_MAPS_API_KEY=sua-chave npm start` (no Windows: `set GOOGLE_MAPS_API_KEY=sua-chave` antes do `npm start`).
3. No painel › Entrega, informe o endereço da pizzaria e a cidade/UF e use "Testar um endereço".

A chave fica só no servidor. Resultados ficam em cache, e cada cliente tem limite de consultas novas por hora. Sem chave, o app não oferece entrega (retirada continua funcionando). Para testes sem chave: `DISTANCIA_TESTE_KM=3`.
