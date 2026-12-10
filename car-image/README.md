# AuraCar · gerador de imagens de veículos

Serviço dedicado (app separada no Dokploy) que gera a imagem do veículo **uma única vez por combinação de marca, modelo, ano e cor** e guarda em SQLite + disco.

- Produção: `https://auracar-car-image-cbc626-168-138-247-146.sslip.io`
- Porta interna: `3000`
- Healthcheck: `GET /health`
- Volume persistente: `/data`

## Como funciona

1. O app faz `POST /api/car-image` com:

```json
{
  "brand": "Peugeot",
  "model": "208",
  "yearRef": "2015",
  "color": "Vermelho",
  "colorHex": "#B3261E"
}
```

2. A chave é normalizada (`marca|modelo|ano|carroceria|cor|hex`) e procurada em `car_models`.
3. Se a imagem já existe, responde `200` com `{ "status": "ready", "cached": true, "imageUrl": "/cars/..." }`.
4. Se não existe, responde `202` com `{ "status": "pending", "modelKey": "..." }` e gera em segundo plano.
5. O app consulta `GET /api/car-image/status?key=<modelKey>` até `status: "ready"` (ou `error`).
6. A imagem fica em `/cars/<arquivo>` e é servida com cache de 30 dias.

A API é assíncrona para não estourar timeout de proxy enquanto o provedor gera a imagem.

## Provedores

Ordem padrão (`IMAGE_PROVIDER=auto`):

1. **Gemini** (`IMAGEN_MODEL=gemini-3.1-flash-image`) quando `GEMINI_API_KEY` existe e a cota permite.
2. **Pollinations** (`image.pollinations.ai`) como fallback gratuito, com fila e intervalo mínimo entre gerações.
3. **Mock SVG** apenas se `ALLOW_MOCK_FALLBACK=1` e todos falharem (ou `MOCK_GENERATOR=1`). Em produção fica desligado: uma falha vira `status: error` e o app usa a imagem local.

Observações:

- A chave Gemini fornecida está no free tier e os modelos de imagem retornam `429`; por isso o Pollinations é o provedor efetivo hoje.
- O Pollinations limita aproximadamente 1 imagem a cada 45 s por IP. A fila (`POLLINATIONS_MIN_INTERVAL_MS`) evita erros em sequência.
- As imagens do Pollinations recebem um fade de bordas/rodapé para o `mix-blend-mode: screen` do app fundir o fundo do estúdio com o card escuro.
- Para usar somente Gemini: `IMAGE_PROVIDER=gemini`.
- Para usar somente Pollinations: `IMAGE_PROVIDER=pollinations`.

## Variáveis

| Variável | Padrão | Descrição |
|---|---|---|
| `PORT` | `3000` | porta interna |
| `DATA_DIR` | `./data` | banco SQLite + imagens (use volume persistente) |
| `GEMINI_API_KEY` | — | chave do Google AI Studio/Gemini |
| `IMAGEN_MODEL` | `gemini-3.1-flash-image` | modelo de imagem Gemini |
| `IMAGE_PROVIDER` | `auto` | `auto`, `gemini`, `pollinations` ou `mock` |
| `ALLOW_MOCK_FALLBACK` | `0` | `1` permite placeholder SVG se todos falharem |
| `MOCK_GENERATOR` | `0` | `1` força placeholder SVG |
| `CORS_ORIGINS` | `*` | origens permitidas, separadas por vírgula |
| `MAX_REQUESTS_PER_MINUTE` | `60` | limite simples por IP |
| `POLLINATIONS_MIN_INTERVAL_MS` | `46000` | intervalo mínimo entre gerações Pollinations |
| `GEMINI_TIMEOUT_MS` | `90000` | timeout da chamada Gemini |

## Rodar local

```bash
npm install
cp .env.example .env   # preencha GEMINI_API_KEY se for usar Gemini
npm start
```

Sem chave, use `MOCK_GENERATOR=1` para testar cache, cores e interface.

## Docker / Dokploy

O deploy usa o `Dockerfile.car-image` na raiz do repositório (contexto `/`), com:

- `customGitBuildPath`: `/`
- `dockerfile`: `Dockerfile.car-image`
- `dockerContextPath`: `/`
- volume: `auracar-car-image-data` em `/data`
- domínio: `auracar-car-image-cbc626-168-138-247-146.sslip.io` → porta `3000` (HTTPS/Let's Encrypt)

O `car-image/Dockerfile` e o `docker-compose.yml` continuam válidos para execução standalone.

```bash
docker compose up -d --build
```

## Integração no app

O `index.html` usa por padrão:

```html
<script>window.CAR_IMAGE_API = "https://auracar-car-image-cbc626-168-138-247-146.sslip.io";</script>
```

A URL pode ser trocada em **Configurações → URL do gerador** (salva em `mm_car_api`).
A imagem retornada é guardada em `localStorage` (`mm_car_gen`) com a chave do veículo + cor,
com fallback para o banco local (`cars/manifest.json`) e para `car.png`.

## Endpoints

- `GET /health` — status, provedor e modelo.
- `POST /api/car-image` — inicia/retorna a geração.
- `GET /api/car-image/status?key=<modelKey>` — acompanha o job.
- `GET /api/car-image?key=<modelKey>` — alias do status.
- `GET /api/car-models` — modelos já cacheados (inclui cor).
- `GET /cars/<arquivo>` — imagem estática.

## Custo e duplicidade

- A geração só acontece quando a combinação veículo + cor não existe no banco.
- Requisições simultâneas da mesma chave compartilham o mesmo job em memória.
- O banco fica em `/data/cars.db`; o volume do Dokploy preserva o cache entre deploys.
