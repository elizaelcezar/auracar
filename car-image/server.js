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
const MODEL = process.env.IMAGEN_MODEL || "imagen-3.0-generate-002";
const PROVIDER = String(process.env.IMAGE_PROVIDER || "auto").toLowerCase();
const MOCK = PROVIDER === "mock" || process.env.MOCK_GENERATOR === "1";
const ALLOW_MOCK_FALLBACK = process.env.ALLOW_MOCK_FALLBACK !== "0";
const REMOVE_BG = process.env.REMOVE_BG === "1";
let geminiQuotaExceeded = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_PER_MINUTE = Math.max(1, Number(process.env.MAX_REQUESTS_PER_MINUTE || 30));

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
    image_path TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    error TEXT DEFAULT '',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_car_models_status ON car_models(status);
`);

const stmtByKey = db.prepare("SELECT * FROM car_models WHERE model_key = ?");
const stmtUpsertPending = db.prepare(`
  INSERT INTO car_models (model_key, brand, model, year_ref, body_style, status, error, updated_at)
  VALUES (?, ?, ?, ?, ?, 'pending', '', CURRENT_TIMESTAMP)
  ON CONFLICT(model_key) DO UPDATE SET
    status = 'pending', error = '', updated_at = CURRENT_TIMESTAMP
`);
const stmtReady = db.prepare(`
  UPDATE car_models SET image_path = ?, status = 'ready', error = '', updated_at = CURRENT_TIMESTAMP
  WHERE model_key = ?
`);
const stmtError = db.prepare(`
  UPDATE car_models SET status = 'error', error = ?, updated_at = CURRENT_TIMESTAMP
  WHERE model_key = ?
`);
const stmtList = db.prepare(`
  SELECT model_key, brand, model, year_ref, body_style, image_path, created_at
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

function buildModelKey({ brand, model, yearRef = "", bodyStyle = "" }) {
  const normalized = [brand, model, yearRef, bodyStyle]
    .map((v) => clean(v).toLowerCase().replace(/\s+/g, "-"))
    .filter(Boolean)
    .join("|");
  const hash = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
  const slug = normalized.replace(/\|/g, "-").slice(0, 48);
  return `${slug}-${hash}`;
}

/* ---------- geração ---------- */
function mockCarSvg({ brand, model, yearRef, bodyStyle }) {
  const title = clean([brand, model, yearRef, bodyStyle].filter(Boolean).join(" "));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
  <defs>
    <radialGradient id="bg" cx="50%" cy="40%" r="70%">
      <stop offset="0" stop-color="#102b45"/><stop offset="1" stop-color="#040b13"/>
    </radialGradient>
    <linearGradient id="car" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#dcefff"/><stop offset="1" stop-color="#5f92b8"/>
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
  <text x="640" y="690" fill="#5e7f94" font-family="Arial, sans-serif" font-size="18" text-anchor="middle">AURACAR · modo demonstração (sem GEMINI_API_KEY)</text>
</svg>`;
}

async function generateWithGemini({ brand, model, yearRef, bodyStyle }) {
  const { GoogleGenAI } = await import("@google/genai");
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const vehicleDesc = [brand, model, yearRef, bodyStyle].filter(Boolean).join(" ");
  const prompt = [
    `Studio automotive product render of a ${vehicleDesc} in a pure solid neutral white paint finish.`,
    `MANDATORY CAMERA ANGLE: exact front three-quarter view facing front-left, eye-level slight low angle, wheels turned slightly left, identical framing and proportions to a standard dealership catalog hero shot.`,
    `Isolated on a pure solid black background (#000000) with zero floor shadow, zero reflections, zero props, and zero text, so the black background disappears with screen blending in the app.`,
    `Clean realistic headlights, dark tinted windows, black tires, and alloy wheels preserved in natural tones.`,
  ].join(" ");
  const response = await ai.models.generateImages({
    model: MODEL,
    prompt,
    config: { numberOfImages: 1, aspectRatio: "16:9", outputMimeType: "image/png" },
  });
  const b64 = response.generatedImages?.[0]?.image?.imageBytes;
  if (!b64) throw new Error("Falha ao gerar imagem base do veículo.");
  return Buffer.from(b64, "base64");
}

async function generateWithPollinations(meta, modelKey) {
  const vehicleDesc = [meta.brand, meta.model, meta.yearRef, meta.bodyStyle].filter(Boolean).join(" ");
  const prompt = `white ${vehicleDesc} car, front three-quarter view, studio automotive product render, pure black background, no gray backdrop, no floor, no shadow, no text, no watermark, high quality, photorealistic`;
  const seed = parseInt(crypto.createHash("sha256").update(modelKey).digest("hex").slice(0, 8), 16) % 100000;
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=1024&height=576&seed=${seed}&nologo=true`;
  let last = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(url, { signal: AbortSignal.timeout(120000) });
    if (r.ok) {
      const raw = Buffer.from(await r.arrayBuffer());
      const img = await Jimp.read(raw);
      const w = img.bitmap.width, h = img.bitmap.height;
      // remove a faixa do watermark do serviço gratuito
      img.crop({ x: 0, y: 0, w, h: Math.max(1, h - 42) });
      return { buffer: await img.getBuffer("image/jpeg"), ext: "jpg", mime: "image/jpeg" };
    }
    last = `${r.status} ${(await r.text().catch(() => "")).slice(0, 160)}`;
    if (r.status === 402 || r.status === 429) { await sleep(46000); continue; }
    break;
  }
  throw new Error("Pollinations indisponível: " + last);
}

async function generateImage(meta, modelKey) {
  if (MOCK) {
    const svg = Buffer.from(mockCarSvg(meta), "utf8");
    return { buffer: svg, ext: "svg", mime: "image/svg+xml" };
  }
  if (PROVIDER !== "pollinations" && process.env.GEMINI_API_KEY && !geminiQuotaExceeded) {
    try {
      let buffer = await generateWithGemini(meta);
      if (REMOVE_BG) {
        try {
          const { removeBackground } = await import("@imgly/background-removal-node");
          const blob = new Blob([buffer], { type: "image/png" });
          const cut = await removeBackground(blob, { output: { format: "image/png" } });
          buffer = Buffer.from(await cut.arrayBuffer());
        } catch (err) {
          console.warn("remove-bg indisponível, usando imagem original:", err.message);
        }
      }
      return { buffer, ext: "png", mime: "image/png" };
    } catch (err) {
      const msg = String(err.message || err);
      if (/429|quota|RESOURCE_EXHAUSTED|billing|permission/i.test(msg)) geminiQuotaExceeded = true;
      console.warn("Gemini falhou:", msg.slice(0, 200));
      if (PROVIDER === "gemini") throw err;
    }
  }
  try {
    return await generateWithPollinations(meta, modelKey);
  } catch (err) {
    console.warn("Pollinations falhou:", err.message);
    if (PROVIDER === "pollinations" || !ALLOW_MOCK_FALLBACK) throw err;
    const svg = Buffer.from(mockCarSvg(meta), "utf8");
    return { buffer: svg, ext: "svg", mime: "image/svg+xml" };
  }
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
  res.json({ ok: true, mock: MOCK, provider: PROVIDER, geminiQuotaExceeded, database: DB_FILE, images: IMAGES_DIR });
});

app.get("/api/car-models", (_req, res) => {
  res.json(stmtList.all());
});

const inflight = new Map();

app.post("/api/car-image", rateLimit, async (req, res) => {
  try {
    const brand = clean(req.body?.brand);
    const model = clean(req.body?.model);
    const yearRef = clean(req.body?.yearRef, 20);
    const bodyStyle = clean(req.body?.bodyStyle, 40);
    if (!brand || !model) {
      return res.status(400).json({ error: "Campos 'brand' e 'model' são obrigatórios." });
    }
    const modelKey = buildModelKey({ brand, model, yearRef, bodyStyle });

    const existing = stmtByKey.get(modelKey);
    if (existing && existing.status === "ready" && existing.image_path) {
      return res.json({ cached: true, modelKey, imageUrl: existing.image_path });
    }

    let job = inflight.get(modelKey);
    if (!job) {
      job = (async () => {
        stmtUpsertPending.run(modelKey, brand, model, yearRef, bodyStyle);
        const generated = await generateImage({ brand, model, yearRef, bodyStyle }, modelKey);
        const fileName = `${modelKey}.${generated.ext}`;
        await fs.writeFile(path.join(IMAGES_DIR, fileName), generated.buffer);
        const imageUrl = `/cars/${fileName}`;
        stmtReady.run(imageUrl, modelKey);
        return imageUrl;
      })().finally(() => inflight.delete(modelKey));
      inflight.set(modelKey, job);
    }

    const imageUrl = await job;
    return res.json({ cached: false, modelKey, imageUrl });
  } catch (err) {
    const key = req.body ? buildModelKey({
      brand: clean(req.body.brand), model: clean(req.body.model),
      yearRef: clean(req.body.yearRef, 20), bodyStyle: clean(req.body.bodyStyle, 40),
    }) : null;
    if (key) { try { stmtError.run(String(err.message || err).slice(0, 500), key); } catch (_) {} }
    console.error("car-image:", err);
    return res.status(500).json({ error: err.message || "Erro interno ao gerar veículo." });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`AuraCar car-image em http://0.0.0.0:${PORT} (mock=${MOCK})`);
});
