# AuraCar · gerador de imagens de veículos

Backend Node.js que gera a imagem do veículo uma única vez e guarda em SQLite + disco.
As próximas requisições do mesmo modelo (marca/modelo/ano/carroceria) usam o cache.

## Como funciona

1. `POST /api/car-image` com `{ "brand": "Peugeot", "model": "208", "yearRef": "2015" }`.
2. A chave é normalizada (`marca|modelo|ano|carroceria`) e procurada em `car_models`.
3. Se a imagem já existe, retorna `{ cached: true, imageUrl }`.
4. Se não existe, gera com **Gemini Imagen**, salva em `/data/cars/<chave>.png` e retorna `{ cached: false, imageUrl }`.
5. A imagem é servida em `/cars/<arquivo>`.

## Variáveis

| Variável | Padrão | Descrição |
|---|---|---|
| `PORT` | `3000` | porta interna |
| `DATA_DIR` | `./data` | banco SQLite + imagens (use volume persistente) |
| `GEMINI_API_KEY` | — | chave do Google AI Studio/Gemini |
| `IMAGEN_MODEL` | `imagen-3.0-generate-002` | modelo de imagem |
| `MOCK_GENERATOR` | `0` | `1` gera placeholder SVG sem consumir API |
| `REMOVE_BG` | `0` | remove fundo com `@imgly/background-removal-node` (opcional; instale a dependência) |
| `CORS_ORIGINS` | `*` | origens permitidas, separadas por vírgula |
| `MAX_REQUESTS_PER_MINUTE` | `30` | limite simples por IP |

## Rodar local

```bash
npm install
cp .env.example .env   # preencha GEMINI_API_KEY
npm start
```

Sem chave, use `MOCK_GENERATOR=1` para testar o cache e a interface.

## Docker / Dokploy

- Porta interna: **3000**
- Healthcheck: **GET /health**
- Volume: **/data** (SQLite + imagens)
- Domínio: usar o Cloudflare Tunnel/Dokploy existente, por exemplo `car-image.seudominio.com`, apontando para a porta 3000.
- Configurar `GEMINI_API_KEY` no ambiente do Dokploy.

```bash
docker compose up -d --build
```

## Integração no app

No `index.html`, defina a URL pública do serviço:

```html
<script>window.CAR_IMAGE_API = "https://car-image.seudominio.com";</script>
```

O app chama o endpoint ao salvar o veículo e guarda a URL retornada em `localStorage`
(`mm_car_gen`), com fallback para o banco local de imagens (`cars/manifest.json`).

## Endpoints

- `GET /health` — status.
- `POST /api/car-image` — gera/retorna a imagem.
- `GET /api/car-models` — modelos já cacheados.
- `GET /cars/<arquivo>` — imagem estática.

## Custo e duplicidade

- A geração só acontece quando a chave não existe no banco.
- Requisições simultâneas do mesmo modelo compartilham a mesma promessa em memória.
- O banco fica em `/data/cars.db`; o volume do Dokploy preserva o cache entre deploys.
