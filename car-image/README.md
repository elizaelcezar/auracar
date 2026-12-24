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

## Aura 360 — panorama por GPS

A visão de navegação do app pede imagens panorâmicas por posição GPS. O backend responde sempre em JSON rápido; a geração de imagem nunca bloqueia a requisição.

### Endpoints

- `GET /api/pano?lat=<num>&lon=<num>&heading=<0..359>&fov=<40..110>&hint=<texto opcional>`
  - `lat`/`lon` obrigatórios e dentro de `[-90,90]`/`[-180,180]`; `heading` (default `0`) é normalizado para `0..359` e arredondado em buckets de `20°`; `fov` (default `85`) é limitado a `40..110` e arredondado a múltiplos de `5`; `hint` passa por `clean(..., 160)` (sem acentos/controle/`<`/`>`).
  - Parâmetros inválidos: `400` com `{ "ok": false, "error": "..." }`.
  - Street View pronto:
    ```json
    {"ok":true,"provider":"streetview","status":"ready","imageUrl":"/api/pano/image?sv=1&pano=<panoId>&h=0&fov=85","panoId":"...","heading":0,"fov":85,"copyright":"...","date":"...","cached":false}
    ```
  - Generativo pronto:
    ```json
    {"ok":true,"provider":"generative","status":"ready","imageUrl":"/api/pano/image?gen=g_-25428_-49273&w=1280&h=720","cell":"g_-25428_-49273","cached":true}
    ```
  - Generativo em andamento (HTTP `200`; o frontend mantém o fallback procedural e tenta de novo):
    ```json
    {"ok":false,"provider":"generative","status":"pending","retryAfterMs":5000,"cell":"g_-25428_-49273"}
    ```
  - Sem provedor/desligado: `{"ok":false,"provider":"none","status":"unavailable"}`.
  - `imageUrl` é relativo ao host da API (o frontend prefixa `CAR_IMAGE_API`).
- `GET /api/pano/image`
  - `?sv=1&pano=<id>&h=<bucket>&fov=<fov>`: JPEG do Street View, com cache em disco/memória; sem chave ou falha responde `404`/`502` com JSON curto.
  - `?gen=<cellKey>&w=1280&h=720`: JPEG gerado salvo em cache; se não existir (ou estiver expirado) responde `404` — nunca gera sincronamente aqui.
  - `?mock=1&seed=<cellKey>&w=1280&h=720`: somente com `PANO_MOCK=1`; devolve um SVG panorâmico determinístico (`Content-Type: image/svg+xml`, cache curto) para testes locais sem rede.
  - `pano`, `gen` e `seed` são validados com regex restrita; o caminho do arquivo é sempre montado dentro de `DATA_DIR/pano` (sem path traversal).

### Fallback em camadas e cache

1. **Street View** (se `GOOGLE_MAPS_API_KEY` existir e `PANO_MOCK` não estiver ativo): consulta `streetview/metadata` com `radius=50`, `source=outdoor`, timeout de 4 s e cache em memória por célula (~110 m) por 24 h. Se `status !== "OK"`, guarda a ausência de cobertura com TTL e cai para o generativo. A chave fica apenas no servidor, nunca aparece em respostas, logs ou URLs retornadas; erros são gravados mascarados em `lastPanoError` (`/health`).
2. **Generativo** (default `PANO_GENERATIVE=1`): célula arredondada a 3 casas decimais (`g_<lat>_<lon>`, ex.: `g_-25428_-49273`). Se `DATA_DIR/pano/<cellKey>.jpg` existir e estiver fresco (`PANO_CACHE_TTL_MS`, default 7 dias), responde `ready`. Caso contrário, inicia **um único job em background** por célula (Map em memória; polls repetidos compartilham o mesmo job e recebem `pending` com `retryAfterMs: 5000`) e responde `pending` na hora.
   - O job monta um prompt em inglês (panorama ultra-wide ao nível da rua, período do dia em UTC-3, asfalto, calçadas, prédios, árvores, carros estacionados nas laterais, sem texto/marca d'água/UI, sem carro principal em primeiro plano, 16:9). Usa o `hint` quando informado; senão tenta reverse geocode no BigDataCloud (timeout 3 s, cache por célula) e, se falhar, usa as coordenadas.
   - Gera via Pollinations (`1280x720`, seed derivada da célula, `nologo=true`, timeout `PANO_GEN_TIMEOUT_MS`, até 2 tentativas) usando a mesma fila `enqueuePollinations` (respeita `POLLINATIONS_MIN_INTERVAL_MS`), recorta a faixa inferior de 42 px do watermark com Jimp e salva JPEG qualidade ~82 de forma atômica.
   - Falhas entram em backoff em memória (5 min, dobrando até 30 min) para não repetir o job a cada poll; o `pending` devolve `retryAfterMs` maior nesse período. Jobs nunca rejeitam sem tratamento.
3. **Sem provedor**: `{ ok:false, provider:"none", status:"unavailable" }`.

Arquivos em `DATA_DIR/pano`: imagens Street View ficam em `sv_<sha1>.jpg` (limite ~400 arquivos) e panoramas generativos em `g_<lat>_<lon>.jpg` (limite ~200 arquivos, removendo os mais antigos antes de salvar). O volume `/data` do Dokploy preserva tudo entre deploys.

### Modo mock local

`PANO_MOCK=1` ignora Google/Pollinations, responde `ready` com `imageUrl: "/api/pano/image?mock=1&seed=<cellKey>&w=1280&h=720"` e serve um SVG panorâmico determinístico (céu, skyline, prédios, rua, postes e carros estacionados) em milissegundos. É **apenas para desenvolvimento/testes locais**; não usar em produção.

### Rate limit e atribuição

- Limites próprios por IP, separados do limite de geração de carros: `/api/pano` ~240 req/min e `/api/pano/image` ~600 req/min (navegação em movimento busca vários frames ao longo da rota). `CORS_ORIGINS` continua valendo para essas rotas.
- Quando `provider === "streetview"`, o frontend deve exibir a atribuição **“Imagens © Google”** (além do `copyright`/`date` retornados pela API, quando presentes).
- `/health` informa `streetViewEnabled`, `panoGenerative`, `panoMock`, `panoCacheFiles` e `lastPanoError`.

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
| `GOOGLE_MAPS_API_KEY` | — | chave server-side do Google Street View (não é enviada ao cliente) |
| `PANO_GENERATIVE` | `1` | `0` desliga o fallback generativo do panorama |
| `PANO_MOCK` | `0` | `1` ativa o panorama SVG determinístico local (apenas testes, sem rede) |
| `PANO_CACHE_TTL_MS` | `604800000` | validade do panorama generativo em cache (7 dias) |
| `PANO_GOOGLE_TTL_MS` | `86400000` | validade da imagem Street View em cache (24 h) |
| `PANO_GEN_TIMEOUT_MS` | `180000` | timeout de cada chamada ao Pollinations para panorama |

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

- `GET /health` — status, provedor, modelo, último erro e flags do panorama (`streetViewEnabled`, `panoGenerative`, `panoMock`, `panoCacheFiles`, `lastPanoError`).
- `POST /api/car-image` — inicia/retorna a geração da base branca.
- `GET /api/car-image/status?key=<modelKey>` — acompanha o job e devolve `plate`.
- `GET /api/car-image?key=<modelKey>` — alias do status.
- `GET /api/car-models` — modelos já cacheados.
- `GET /api/youtube/search?q=<texto>` — busca o primeiro vídeo do YouTube para a música atual (cache de 10 min), usado pelo player interno da tela Ouvir.
- `GET /api/pano?lat=&lon=&heading=&fov=&hint=` — resolve o panorama da posição (Street View → generativo → `none`).
- `GET /api/pano/image` — serve a imagem do panorama (`sv`, `gen` ou `mock`).
- `GET /cars/<arquivo>?v=<pipeline>` — PNG transparente versionado.

## Custo e duplicidade

- A geração só acontece quando o veículo não existe no banco.
- Requisições simultâneas da mesma chave compartilham o mesmo job em memória.
- O banco fica em `/data/cars.db`; o volume do Dokploy preserva o cache entre deploys.
- Trocar a cor não consome API: é canvas no navegador.
