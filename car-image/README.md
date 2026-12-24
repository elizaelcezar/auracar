# AuraCar · gerador de imagens de veículos

Serviço dedicado (app separada no Dokploy) que gera **uma base branca transparente** por veículo e guarda em SQLite + disco.

A cor escolhida no app **não gera outra imagem**: o frontend tinge a base branca localmente e desenha a placa `AURACAR` por cima, usando as cores da logo.

- Produção: `https://auracar-car-image-cbc626-168-138-247-146.sslip.io`
- Porta interna: `3000`
- Healthcheck: `GET /health`
- Volume persistente: `/data`

## Como funciona

1. O app faz `POST /api/car-image` com:

```json
{ "brand": "Peugeot", "model": "208", "yearRef": "2015" }
```

2. A chave é normalizada (`marca|modelo|ano|carroceria`) e procurada em `car_models`.
3. Se a imagem já existe, responde `200` com `{ "status": "ready", "cached": true, "imageUrl": "/cars/...", "plate": {...} }`.
4. Se não existe, responde `202` com `{ "status": "pending", "modelKey": "..." }` e gera em segundo plano.
5. O app consulta `GET /api/car-image/status?key=<modelKey>` até `status: "ready"` (ou `error`).
6. A imagem final é um **PNG com transparência**, servido em `/cars/<arquivo>?v=<pipeline>` (a versão na URL fura o cache do navegador quando o recorte muda).

## Base branca, transparência e placa

- O prompt pede sempre um carro **branco**, em vista 3/4 frontal, sobre fundo chroma key.
- O backend remove o fundo com `@imgly/background-removal-node` (modelo `small`) e recorta as bordas transparentes.
- O backend detecta a placa e devolve a caixa `plate: { x, y, w, h }` no status.
  - Se não encontrar, usa uma posição aproximada no para-choque dianteiro (`fallback: true`).
  - Imagens antigas em cache recebem a caixa no startup (`backfillPlates`).
- O frontend:
  1. carrega o PNG transparente;
  2. aplica `multiply` com a cor escolhida (preserva pretos/vidros e sombras);
  3. desenha a placa azul/ciano com `AURACAR` em branco por cima;
  4. usa `localStorage` (`mm_car_gen`) para guardar a URL, o provedor e a caixa da placa.

Trocar de cor no app só refaz o passo 2/3 no canvas — **sem chamada de API**.

## Provedores

Ordem padrão (`IMAGE_PROVIDER=auto`):

1. **Gemini** (`IMAGEN_MODEL=gemini-3.1-flash-image`) quando `GEMINI_API_KEY` existe e a cota permite.
2. **Pollinations** (`image.pollinations.ai`) como fallback gratuito, com fila e intervalo mínimo entre gerações.
3. **Mock SVG** apenas se `ALLOW_MOCK_FALLBACK=1` (ou `MOCK_GENERATOR=1`). Em produção fica desligado.

Observações:

- A chave Gemini fornecida está no free tier e os modelos de imagem retornam `429`; o Pollinations é o provedor efetivo hoje.
- O Pollinations limita aproximadamente 1 imagem a cada 45 s por IP. A fila (`POLLINATIONS_MIN_INTERVAL_MS`) e as retentativas evitam erros em sequência.
- `REMOVE_BG=1` usa o modelo de segmentação; se ele falhar, há um fallback por chroma key/flood fill.

## Variáveis

| Variável | Padrão | Descrição |
|---|---|---|
| `PORT` | `3000` | porta interna |
| `DATA_DIR` | `./data` | banco SQLite + imagens (use volume persistente) |
| `GEMINI_API_KEY` | — | chave do Google AI Studio/Gemini |
| `IMAGEN_MODEL` | `gemini-3.1-flash-image` | modelo de imagem Gemini |
| `IMAGE_PROVIDER` | `auto` | `auto`, `gemini`, `pollinations` ou `mock` |
| `REMOVE_BG` | `1` | remove o fundo e gera PNG transparente |
| `ALLOW_MOCK_FALLBACK` | `0` | `1` permite placeholder SVG se todos falharem |
| `MOCK_GENERATOR` | `0` | `1` força placeholder SVG |
| `CORS_ORIGINS` | `*` | origens permitidas, separadas por vírgula |
| `MAX_REQUESTS_PER_MINUTE` | `60` | limite simples por IP |
| `POLLINATIONS_MIN_INTERVAL_MS` | `46000` | intervalo mínimo entre gerações Pollinations |
| `GEMINI_TIMEOUT_MS` | `90000` | timeout da chamada Gemini |

## Rodar local

```bash
npm install
cp .env.example .env
npm start
```

Sem chave, use `MOCK_GENERATOR=1` para testar cache e interface (o mock não é transparente).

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

> O `@imgly/background-removal-node` é licenciado sob **AGPL-3.0**. O código do AURACAR é público; mantenha a fonte disponível se usar o serviço publicamente.

## Integração no app

O `index.html` usa por padrão:

```html
<script>window.CAR_IMAGE_API = "https://auracar-car-image-cbc626-168-138-247-146.sslip.io";</script>
```

A URL pode ser trocada em **Configurações → URL do gerador** (salva em `mm_car_api`).
A imagem base é guardada em `localStorage` (`mm_car_gen`, versão atual do cache) com a chave do veículo,
a URL versionada, o provedor e a caixa da placa.

## Endpoints

- `GET /health` — status, provedor, modelo e último erro.
- `POST /api/car-image` — inicia/retorna a geração da base branca.
- `GET /api/car-image/status?key=<modelKey>` — acompanha o job e devolve `plate`.
- `GET /api/car-image?key=<modelKey>` — alias do status.
- `GET /api/car-models` — modelos já cacheados.
- `GET /api/youtube/search?q=<texto>` — busca o primeiro vídeo do YouTube para a música atual (cache de 10 min), usado pelo player interno da tela Ouvir.
- `GET /cars/<arquivo>?v=<pipeline>` — PNG transparente versionado.

## Custo e duplicidade

- A geração só acontece quando o veículo não existe no banco.
- Requisições simultâneas da mesma chave compartilham o mesmo job em memória.
- O banco fica em `/data/cars.db`; o volume do Dokploy preserva o cache entre deploys.
- Trocar a cor não consome API: é canvas no navegador.
