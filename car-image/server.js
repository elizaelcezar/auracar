import "dotenv/config";
import express from "express";
import crypto from "crypto";
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import { DatabaseSync } from "node:sqlite";
import { Jimp } from "jimp";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const IMAGES_DIR = path.join(DATA_DIR, "cars");
const DB_FILE = path.join(DATA_DIR, "cars.db");
const MODEL = process.env.IMAGEN_MODEL || "gemini-3.1-flash-image";
const PROVIDER = String(process.env.IMAGE_PROVIDER || "auto").toLowerCase();
const MOCK = PROVIDER === "mock" || process.env.MOCK_GENERATOR === "1";
const ALLOW_MOCK_FALLBACK = process.env.ALLOW_MOCK_FALLBACK === "1";
const POLLINATIONS_MIN_INTERVAL_MS = Math.max(0, Number(process.env.POLLINATIONS_MIN_INTERVAL_MS || 46000));
const GEMINI_TIMEOUT_MS = Math.max(10000, Number(process.env.GEMINI_TIMEOUT_MS || 90000));
const MAX_PER_MINUTE = Math.max(1, Number(process.env.MAX_REQUESTS_PER_MINUTE || 60));
let geminiQuotaExceeded = false;
let lastGenerationError = "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await fs.mkdir(IMAGES_DIR, { recursive: true });

/* ---------- banco próprio (SQLite nativo do Node) ---------- */
const db = new DatabaseSync(DB_FILE);
db.exec(`
  CREATE TABLE IF NOT EXISTS car_models (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    model_key TEXT UNIQUE NOT NULL,
    brand TEXT NOT NULL,
    model TEXT NOT NULL,
    year_ref TEXT DEFAULT '',
    body_style TEXT DEFAULT '',
    color TEXT DEFAULT '',
    color_hex TEXT DEFAULT '',
    provider TEXT DEFAULT '',
    image_path TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    error TEXT DEFAULT '',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_car_models_status ON car_models(status);
`);
for (const sql of [
  "ALTER TABLE car_models ADD COLUMN color TEXT DEFAULT ''",
  "ALTER TABLE car_models ADD COLUMN color_hex TEXT DEFAULT ''",
  "ALTER TABLE car_models ADD COLUMN provider TEXT DEFAULT ''",
]) {
  try { db.exec(sql); } catch (_) { /* coluna já existe */ }
}

const stmtByKey = db.prepare("SELECT * FROM car_models WHERE model_key = ?");
const stmtUpsertPending = db.prepare(`
  INSERT INTO car_models (model_key, brand, model, year_ref, body_style, color, color_hex, status, error, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', '', CURRENT_TIMESTAMP)
  ON CONFLICT(model_key) DO UPDATE SET
    status = 'pending', error = '', color = excluded.color,
    color_hex = excluded.color_hex, updated_at = CURRENT_TIMESTAMP
`);
const stmtReady = db.prepare(`
  UPDATE car_models SET image_path = ?, provider = ?, status = 'ready', error = '',
    updated_at = CURRENT_TIMESTAMP WHERE model_key = ?
`);
const stmtError = db.prepare(`
  UPDATE car_models SET status = 'error', error = ?, updated_at = CURRENT_TIMESTAMP
  WHERE model_key = ?
`);
const stmtList = db.prepare(`
  SELECT model_key, brand, model, year_ref, body_style, color, color_hex, provider, image_path, created_at
  FROM car_models WHERE status = 'ready' ORDER BY created_at DESC
`);

/* ---------- normalização / chave de cache ---------- */
function clean(value, max = 120) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, max);
}

function cleanHex(value) {
  const m = String(value || "").trim().match(/^#?([0-9a-f]{6})$/i);
  return m ? `#${m[1].toUpperCase()}` : "";
}

function buildModelKey({ brand, model, yearRef = "", bodyStyle = "", color = "", colorHex = "" }) {
  const normalized = [brand, model, yearRef, bodyStyle, color, colorHex]
    .map((v) => clean(v).toLowerCase().replace(/\s+/g, "-"))
    .filter(Boolean)
    .join("|");
  const hash = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
  const slug = normalized.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  return `${slug}-${hash}`;
}

function parseMeta(body = {}) {
  return {
    brand: clean(body.brand),
    model: clean(body.model),
    yearRef: clean(body.yearRef, 20),
    bodyStyle: clean(body.bodyStyle, 40),
    color: clean(body.color, 40),
    colorHex: cleanHex(body.colorHex),
  };
}

function paintPhrase({ color, colorHex }) {
  if (color && colorHex) return `${color} (${colorHex})`;
  if (color) return color;
  if (colorHex) return colorHex;
  return "neutral white";
}

function vehicleDesc({ brand, model, yearRef, bodyStyle }) {
  return [brand, model, yearRef, bodyStyle].filter(Boolean).join(" ");
}

function buildPrompt(meta, flavor) {
  const desc = vehicleDesc(meta);
  const paint = paintPhrase(meta);
  const common = [
    `Studio automotive product render of a ${desc} car painted in ${paint}.`,
    `Exact front three-quarter view facing front-left, eye-level slight low angle, wheels turned slightly left, standard dealership catalog hero framing.`,
    `Clean realistic headlights, dark tinted windows, black tires and alloy wheels.`,
    `Dark studio background, soft rim light, no text, no watermark, no people.`,
  ];
  if (flavor === "pollinations") {
    common.push(`Photorealistic, high detail, wide 16:9 composition, car fully inside the frame.`);
  } else {
    common.push(`No floor shadow, no props, background close to #05080C so it blends into the app.`);
  }
  return common.join(" ");
}

/* ---------- geração ---------- */
function mockCarSvg(meta) {
  const title = clean([meta.brand, meta.model, meta.yearRef, meta.bodyStyle, meta.color].filter(Boolean).join(" "));
  const paint = meta.colorHex || "#DCEFFF";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
  <defs>
    <radialGradient id="bg" cx="50%" cy="40%" r="70%">
      <stop offset="0" stop-color="#102b45"/><stop offset="1" stop-color="#040b13"/>
    </radialGradient>
    <linearGradient id="car" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${paint}"/><stop offset="1" stop-color="#5f92b8"/>
    </linearGradient>
  </defs>
  <rect width="1280" height="720" fill="url(#bg)"/>
  <ellipse cx="640" cy="560" rx="360" ry="34" fill="#03121f" opacity=".7"/>
  <path d="M300 500c10-70 52-104 120-118l90-64c28-20 62-30 104-30h126c48 0 82 12 112 38l74 62c76 18 112 50 118 112l-18 38H318z"
        fill="url(#car)" opacity=".92"/>
  <path d="M470 382l72-52c22-16 48-24 82-24h104c34 0 62 8 86 26l58 50z" fill="#0b2236" opacity=".8"/>
  <circle cx="444" cy="534" r="56" fill="#07131f" stroke="#9fc8e4" stroke-width="6"/>
  <circle cx="444" cy="534" r="24" fill="#5f92b8"/>
  <circle cx="854" cy="534" r="56" fill="#07131f" stroke="#9fc8e4" stroke-width="6"/>
  <circle cx="854" cy="534" r="24" fill="#5f92b8"/>
  <text x="640" y="650" fill="#dff3ff" font-family="Arial, sans-serif" font-size="34" text-anchor="middle" opacity=".9">${title.replace(/[<>&"]/g, "")}</text>
  <text x="640" y="690" fill="#5e7f94" font-family="Arial, sans-serif" font-size="18" text-anchor="middle">AURACAR · modo demonstração</text>
</svg>`;
}

async function generateWithGemini(meta) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY ausente");
  const prompt = buildPrompt(meta, "gemini");

  if (/^imagen/i.test(MODEL)) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(MODEL)}:predict?key=${encodeURIComponent(apiKey)}`;
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        instances: [{ prompt }],
        parameters: { sampleCount: 1, aspectRatio: "16:9" },
      }),
      signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
    });
    if (!r.ok) throw new Error(`Gemini ${r.status}: ${(await r.text()).slice(0, 240)}`);
    const j = await r.json();
    const b64 = j.predictions?.[0]?.bytesBase64Encoded || j.predictions?.[0]?.image?.imageBytes;
    if (!b64) throw new Error("Gemini não retornou imagem.");
    return Buffer.from(b64, "base64");
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(MODEL)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { responseModalities: ["TEXT", "IMAGE"] },
    }),
    signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
  });
  if (!r.ok) throw new Error(`Gemini ${r.status}: ${(await r.text()).slice(0, 240)}`);
  const j = await r.json();
  const parts = j.candidates?.[0]?.content?.parts || [];
  for (const part of parts) {
    const inline = part.inlineData || part.inline_data;
    if (inline?.data) return Buffer.from(inline.data, "base64");
  }
  throw new Error("Gemini não retornou imagem.");
}

/* escurece bordas/rodapé para o blend "screen" do app não revelar o estúdio */
function studioFade(img) {
  const W = img.bitmap.width, H = img.bitmap.height, d = img.bitmap.data;
  for (let y = 0; y < H; y++) {
    const t = y / (H - 1);
    let f = 1;
    if (t < 0.10) f = 0.12 + (t / 0.10) * 0.88;
    if (t > 0.78) f = Math.min(f, 0.10 + ((1 - t) / 0.22) * 0.90);
    if (f >= 0.999) continue;
    for (let x = 0; x < W; x++) {
      const ex = Math.min(x, W - 1 - x) / (W * 0.06);
      const fx = ex >= 1 ? 1 : 0.22 + ex * 0.78;
      const k = f * fx;
      if (k >= 0.999) continue;
      const i = (y * W + x) * 4;
      d[i] *= k; d[i + 1] *= k; d[i + 2] *= k;
    }
  }
}

let pollinationsChain = Promise.resolve();
let lastPollinationsAt = 0;
function enqueuePollinations(task) {
  const run = pollinationsChain.then(async () => {
    const wait = Math.max(0, lastPollinationsAt + POLLINATIONS_MIN_INTERVAL_MS - Date.now());
    if (wait) await sleep(wait);
    try {
      return await task();
    } finally {
      lastPollinationsAt = Date.now();
    }
  });
  pollinationsChain = run.catch(() => {});
  return run;
}

async function generateWithPollinations(meta, modelKey) {
  const prompt = buildPrompt(meta, "pollinations");
  const seed = parseInt(crypto.createHash("sha256").update(modelKey).digest("hex").slice(0, 8), 16) % 100000;
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=1280&height=720&seed=${seed}&nologo=true`;

  return enqueuePollinations(async () => {
    let last = "";
    for (let attempt = 0; attempt < 5; attempt++) {
      let r;
      try {
        r = await fetch(url, { signal: AbortSignal.timeout(180000) });
      } catch (err) {
        last = `rede: ${err.message}`;
        await sleep(10000);
        continue;
      }
      const type = String(r.headers.get("content-type") || "").toLowerCase();
      if (r.ok && type.startsWith("image/")) {
        try {
          const raw = Buffer.from(await r.arrayBuffer());
          const img = await Jimp.read(raw);
          const w = img.bitmap.width, h = img.bitmap.height;
          // remove a faixa do watermark do serviço gratuito
          img.crop({ x: 0, y: 0, w, h: Math.max(1, h - 42) });
          studioFade(img);
          return {
            buffer: await img.getBuffer("image/jpeg"),
            ext: "jpg",
            mime: "image/jpeg",
            provider: "pollinations",
          };
        } catch (err) {
          last = `imagem inválida: ${err.message}`;
          await sleep(10000);
          continue;
        }
      }
      last = `${r.status} ${type} ${(await r.text().catch(() => "")).slice(0, 200)}`;
      if (r.status === 402 || r.status === 429) {
        const retryAfter = Number(r.headers.get("retry-after") || 0);
        const wait = Math.max(POLLINATIONS_MIN_INTERVAL_MS, retryAfter > 0 ? retryAfter * 1000 : 0, 45000);
        await sleep(wait);
        continue;
      }
      await sleep(10000);
    }
    throw new Error(`Pollinations indisponível: ${last}`);
  });
}

async function generateImage(meta, modelKey) {
  if (MOCK) {
    return {
      buffer: Buffer.from(mockCarSvg(meta), "utf8"),
      ext: "svg",
      mime: "image/svg+xml",
      provider: "mock",
    };
  }

  if (PROVIDER !== "pollinations" && process.env.GEMINI_API_KEY && !geminiQuotaExceeded) {
    try {
      return {
        buffer: await generateWithGemini(meta),
        ext: "png",
        mime: "image/png",
        provider: "gemini",
      };
    } catch (err) {
      const msg = String(err.message || err);
      if (/429|quota|RESOURCE_EXHAUSTED|billing|permission/i.test(msg)) geminiQuotaExceeded = true;
      console.warn("Gemini falhou:", msg.slice(0, 240));
      if (PROVIDER === "gemini") throw err;
    }
  }

  try {
    return await generateWithPollinations(meta, modelKey);
  } catch (err) {
    lastGenerationError = String(err.message || err).slice(0, 400);
    console.warn("Pollinations falhou:", lastGenerationError);
    if (PROVIDER === "pollinations" || !ALLOW_MOCK_FALLBACK) throw err;
    return {
      buffer: Buffer.from(mockCarSvg(meta), "utf8"),
      ext: "svg",
      mime: "image/svg+xml",
      provider: "mock",
    };
  }
}

/* ---------- fila de geração (API assíncrona) ---------- */
const inflight = new Map();

function startJob(modelKey, meta) {
  let job = inflight.get(modelKey);
  if (job) return job;

  job = (async () => {
    stmtUpsertPending.run(
      modelKey, meta.brand, meta.model, meta.yearRef, meta.bodyStyle, meta.color, meta.colorHex
    );
    const generated = await generateImage(meta, modelKey);
    const fileName = `${modelKey}.${generated.ext}`;
    await fs.writeFile(path.join(IMAGES_DIR, fileName), generated.buffer);
    const imageUrl = `/cars/${fileName}`;
    stmtReady.run(imageUrl, generated.provider || "", modelKey);
    return imageUrl;
  })();

  // evita "unhandled rejection" quando o cliente não acompanha o job
  job.catch(() => {});
  job.catch((err) => {
    try { stmtError.run(String(err.message || err).slice(0, 500), modelKey); } catch (_) {}
  }).finally(() => inflight.delete(modelKey));

  inflight.set(modelKey, job);
  return job;
}

/* ---------- API ---------- */
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(express.json({ limit: "32kb" }));

const origins = String(process.env.CORS_ORIGINS || "*").split(",").map((v) => v.trim()).filter(Boolean);
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origins.includes("*") || (origin && origins.includes(origin))) {
    res.setHeader("Access-Control-Allow-Origin", origins.includes("*") ? "*" : origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

const hits = new Map();
function rateLimit(req, res, next) {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const entry = hits.get(ip) || { n: 0, reset: now + 60_000 };
  if (now > entry.reset) { entry.n = 0; entry.reset = now + 60_000; }
  entry.n++;
  hits.set(ip, entry);
  if (entry.n > MAX_PER_MINUTE) return res.status(429).json({ error: "Muitas requisições. Tente em instantes." });
  next();
}

app.use("/cars", express.static(IMAGES_DIR, { maxAge: "30d", immutable: true }));

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    mock: MOCK,
    provider: PROVIDER,
    model: MODEL,
    geminiQuotaExceeded,
    lastError: lastGenerationError,
    pollinationsIntervalMs: POLLINATIONS_MIN_INTERVAL_MS,
    database: DB_FILE,
    images: IMAGES_DIR,
  });
});

app.get("/api/car-models", (_req, res) => {
  res.json(stmtList.all());
});

function statusPayload(row) {
  if (!row) return { status: "missing" };
  if (row.status === "ready" && row.image_path) {
    return {
      status: "ready",
      cached: true,
      modelKey: row.model_key,
      imageUrl: row.image_path,
      color: row.color || "",
      colorHex: row.color_hex || "",
      provider: row.provider || "",
    };
  }
  if (row.status === "error") {
    return { status: "error", modelKey: row.model_key, error: row.error || "Falha na geração." };
  }
  return { status: "pending", modelKey: row.model_key, color: row.color || "", colorHex: row.color_hex || "" };
}

app.post("/api/car-image", rateLimit, (req, res) => {
  try {
    const meta = parseMeta(req.body);
    if (!meta.brand || !meta.model) {
      return res.status(400).json({ error: "Campos 'brand' e 'model' são obrigatórios." });
    }
    const modelKey = buildModelKey(meta);
    const existing = stmtByKey.get(modelKey);
    const isUsable = existing && existing.status === "ready" && existing.image_path
      && !(existing.provider === "mock" && !MOCK);
    if (isUsable) {
      return res.json({ ...statusPayload(existing), cached: true });
    }

    startJob(modelKey, meta);
    return res.status(202).json({
      status: "pending",
      cached: false,
      modelKey,
      color: meta.color,
      colorHex: meta.colorHex,
    });
  } catch (err) {
    console.error("car-image:", err);
    return res.status(500).json({ error: err.message || "Erro interno ao gerar veículo." });
  }
});

function handleStatus(req, res) {
  const key = String(req.query.key || req.query.modelKey || "").trim();
  if (!key) return res.status(400).json({ error: "Parâmetro 'key' é obrigatório." });
  return res.json(statusPayload(stmtByKey.get(key)));
}
app.get("/api/car-image/status", handleStatus);
app.get("/api/car-image", handleStatus);

app.listen(PORT, "0.0.0.0", () => {
  console.log(`AuraCar car-image em http://0.0.0.0:${PORT} (mock=${MOCK}, provider=${PROVIDER}, model=${MODEL})`);
});
