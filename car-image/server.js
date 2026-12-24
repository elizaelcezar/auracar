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
const REMOVE_BG = process.env.REMOVE_BG !== "0";
const POLLINATIONS_MIN_INTERVAL_MS = Math.max(0, Number(process.env.POLLINATIONS_MIN_INTERVAL_MS || 46000));
const GEMINI_TIMEOUT_MS = Math.max(10000, Number(process.env.GEMINI_TIMEOUT_MS || 90000));
const MAX_PER_MINUTE = Math.max(1, Number(process.env.MAX_REQUESTS_PER_MINUTE || 60));
const PIPELINE_VERSION = "5";

/* ---------- Aura 360 (panoramas) ---------- */
const GOOGLE_MAPS_API_KEY = String(process.env.GOOGLE_MAPS_API_KEY || "").trim();
const PANO_GENERATIVE = process.env.PANO_GENERATIVE !== "0";
const PANO_MOCK = process.env.PANO_MOCK === "1";
const PANO_DIR = path.join(DATA_DIR, "pano");
const PANO_CACHE_TTL_MS = Math.max(1000, Number(process.env.PANO_CACHE_TTL_MS) || 7 * 24 * 60 * 60 * 1000);
const PANO_GOOGLE_TTL_MS = Math.max(1000, Number(process.env.PANO_GOOGLE_TTL_MS) || 24 * 60 * 60 * 1000);
const PANO_GEN_TIMEOUT_MS = Math.max(1000, Number(process.env.PANO_GEN_TIMEOUT_MS) || 180000);
const PANO_MAX_FILES = Math.max(1, Number(process.env.PANO_MAX_FILES) || 200);
const PANO_MAX_SV_FILES = Math.max(1, Number(process.env.PANO_MAX_SV_FILES) || 400);
const PANO_FAIL_BASE_MS = 5 * 60 * 1000;
const PANO_FAIL_MAX_MS = 30 * 60 * 1000;
const SV_META_TTL_MS = 24 * 60 * 60 * 1000;
const PANO_RATE_PER_MINUTE = Math.max(1, Number(process.env.PANO_RATE_PER_MINUTE) || 240);
const PANO_IMAGE_RATE_PER_MINUTE = Math.max(1, Number(process.env.PANO_IMAGE_RATE_PER_MINUTE) || 600);
let geminiQuotaExceeded = false;
let lastGenerationError = "";
let lastPanoError = "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await fs.mkdir(IMAGES_DIR, { recursive: true });
await fs.mkdir(PANO_DIR, { recursive: true });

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
    plate TEXT DEFAULT '',
    pipeline TEXT DEFAULT '',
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
  "ALTER TABLE car_models ADD COLUMN plate TEXT DEFAULT ''",
  "ALTER TABLE car_models ADD COLUMN pipeline TEXT DEFAULT ''",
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
  UPDATE car_models SET image_path = ?, provider = ?, plate = ?, pipeline = ?, status = 'ready', error = '',
    updated_at = CURRENT_TIMESTAMP WHERE model_key = ?
`);
const stmtError = db.prepare(`
  UPDATE car_models SET status = 'error', error = ?, updated_at = CURRENT_TIMESTAMP
  WHERE model_key = ?
`);
const stmtList = db.prepare(`
  SELECT model_key, brand, model, year_ref, body_style, color, color_hex, provider, plate, image_path, created_at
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

function buildModelKey({ brand, model, yearRef = "", bodyStyle = "" }) {
  const normalized = [brand, model, yearRef, bodyStyle]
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
  const common = [
    `Studio automotive product render of a white ${desc} car.`,
    `Exact front three-quarter view facing front-left, eye-level slight low angle, wheels turned slightly left, standard dealership catalog hero framing.`,
    `Clean realistic headlights, dark tinted windows, black tires and alloy wheels.`,
    `The front license plate is clearly visible and reads "AURACAR" in bold letters, using electric blue (#4FB6FF) and white.`,
    `Isolated on a solid flat chroma key green background (#00FF00), no floor, no shadow, no gradient, no reflections, no props, no watermark, no people.`,
  ];
  if (flavor === "pollinations") {
    common.push(`Photorealistic, high detail, wide 16:9 composition, the entire car fully inside the frame.`);
  } else {
    common.push(`The background must be uniformly green with no vignette so it can be removed cleanly.`);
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

/* remove o fundo chroma key / uniforme e devolve PNG com alpha */
function removeBackground(img) {
  const W = img.bitmap.width, H = img.bitmap.height, d = img.bitmap.data;
  const corners = [[2, 2], [W - 3, 2], [2, H - 3], [W - 3, H - 3]].map(([x, y]) => {
    const i = (y * W + x) * 4;
    return [d[i], d[i + 1], d[i + 2]];
  });
  const avg = [0, 1, 2].map((k) => corners.reduce((sum, c) => sum + c[k], 0) / corners.length);
  const greenish = avg[1] > avg[0] * 1.22 && avg[1] > avg[2] * 1.22 && avg[1] > 55;

  if (greenish) {
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i], g = d[i + 1], b = d[i + 2];
      const maxRB = Math.max(r, b);
      const diff = g - maxRB;
      if (diff > 12) {
        const key = Math.min(1, (diff - 12) / 45);
        d[i + 3] = Math.round(d[i + 3] * (1 - key));
        if (key > 0.2) d[i + 1] = maxRB; // despill
      }
    }
    return;
  }

  // fallback: flood fill a partir das bordas usando a cor media dos cantos
  const tol = 20;
  const seen = new Uint8Array(W * H);
  const queue = [];
  const dist = (i) => Math.sqrt(
    (d[i] - avg[0]) ** 2 + (d[i + 1] - avg[1]) ** 2 + (d[i + 2] - avg[2]) ** 2
  );
  const push = (x, y) => {
    const p = y * W + x;
    if (seen[p]) return;
    const i = p * 4;
    if (dist(i) > tol) return;
    seen[p] = 1;
    queue.push(p);
  };
  for (let x = 0; x < W; x++) { push(x, 0); push(x, H - 1); }
  for (let y = 0; y < H; y++) { push(0, y); push(W - 1, y); }
  let head = 0;
  while (head < queue.length) {
    const p = queue[head++], x = p % W, y = (p / W) | 0;
    d[p * 4 + 3] = 0;
    for (const [nx, ny] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) {
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const np = ny * W + nx;
      if (seen[np]) continue;
      const ni = np * 4;
      if (dist(ni) > tol) continue;
      seen[np] = 1;
      queue.push(np);
    }
  }
}

function keepLargestAlphaComponent(img) {
  const W = img.bitmap.width, H = img.bitmap.height, d = img.bitmap.data;
  const seen = new Uint8Array(W * H);
  let bestStart = -1, bestArea = 0;
  for (let p = 0; p < W * H; p++) {
    if (seen[p] || d[p * 4 + 3] <= 10) continue;
    let area = 0;
    const queue = [p];
    seen[p] = 1;
    for (let head = 0; head < queue.length; head++) {
      const cur = queue[head], x = cur % W, y = (cur / W) | 0;
      area++;
      for (const [nx, ny] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) {
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const np = ny * W + nx;
        if (seen[np] || d[np * 4 + 3] <= 10) continue;
        seen[np] = 1;
        queue.push(np);
      }
    }
    if (area > bestArea) { bestArea = area; bestStart = p; }
  }
  if (bestStart < 0) return;
  seen.fill(0);
  const queue = [bestStart];
  seen[bestStart] = 1;
  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head], x = cur % W, y = (cur / W) | 0;
    for (const [nx, ny] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) {
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const np = ny * W + nx;
      if (seen[np] || d[np * 4 + 3] <= 10) continue;
      seen[np] = 1;
      queue.push(np);
    }
  }
  for (let p = 0; p < W * H; p++) {
    if (!seen[p] && d[p * 4 + 3] > 0) d[p * 4 + 3] = 0;
  }
}

function trimTopArtifacts(img) {
  const W = img.bitmap.width, H = img.bitmap.height, d = img.bitmap.data;
  let roofY = 0;
  for (let y = 0; y < H; y++) {
    let count = 0;
    for (let x = Math.round(W * 0.1); x < Math.round(W * 0.9); x++) {
      if (d[(y * W + x) * 4 + 3] > 200) count++;
    }
    if (count > W * 0.12) { roofY = y; break; }
  }
  if (roofY <= 0) return;
  for (let y = 0; y < roofY; y++) {
    for (let x = 0; x < W; x++) d[(y * W + x) * 4 + 3] = 0;
  }
}

function trimTransparent(img, pad = 10) {
  const W = img.bitmap.width, H = img.bitmap.height, d = img.bitmap.data;
  let minX = W, minY = H, maxX = -1, maxY = -1;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (d[(y * W + x) * 4 + 3] > 8) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return;
  const x = Math.max(0, minX - pad);
  const y = Math.max(0, minY - pad);
  const w = Math.min(W - x, maxX - minX + 1 + pad * 2);
  const h = Math.min(H - y, maxY - minY + 1 + pad * 2);
  if (w > 0 && h > 0) img.crop({ x, y, w, h });
}

function detectPlate(img) {
  const W = img.bitmap.width, H = img.bitmap.height, d = img.bitmap.data;
  const lum = (i) => 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
  const sat = (i) => Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]);
  const bright = (p) => {
    const i = p * 4;
    return d[i + 3] > 128 && lum(i) > 135 && sat(i) < 55;
  };
  const seen = new Uint8Array(W * H);
  let best = null;
  for (let p = 0; p < W * H; p++) {
    if (seen[p] || !bright(p)) continue;
    let minX = W, minY = H, maxX = 0, maxY = 0, area = 0;
    const queue = [p];
    seen[p] = 1;
    for (let head = 0; head < queue.length; head++) {
      const cur = queue[head], x = cur % W, y = (cur / W) | 0;
      area++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      for (const [nx, ny] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) {
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const np = ny * W + nx;
        if (seen[np] || !bright(np)) continue;
        seen[np] = 1;
        queue.push(np);
      }
    }
    const w = maxX - minX + 1, h = maxY - minY + 1;
    const ar = w / h, fill = area / (w * h);
    if (area < 200 || w < 40 || w > 220 || h < 10 || h > 55) continue;
    if (ar < 2.2 || ar > 5.5 || fill < 0.28) continue;
    if (minY < H * 0.45 || minX > W * 0.8) continue;
    let ringN = 0, ringSum = 0;
    for (let x = Math.max(0, minX - 2); x <= Math.min(W - 1, maxX + 2); x++) {
      for (const y of [minY - 2, maxY + 2]) {
        if (y < 0 || y >= H) continue;
        const i = (y * W + x) * 4;
        if (d[i + 3] < 128) continue;
        ringSum += lum(i);
        ringN++;
      }
    }
    const ring = ringN ? ringSum / ringN : 255;
    if (ring > 170) continue;
    const score = fill * 2 + (1 - Math.abs(ar - 3.2) / 3.2) + (1 - ring / 255) + ((minX + w / 2) < W * 0.5 ? 0.2 : 0);
    if (!best || score > best.score) {
      best = { x: minX, y: minY, w, h, score: +score.toFixed(3) };
    }
  }
  if (!best) {
    // posição aproximada no para-choque dianteiro (vista 3/4 frontal)
    return {
      x: Math.round(W * 0.08),
      y: Math.round(H * 0.68),
      w: Math.round(W * 0.13),
      h: Math.max(12, Math.round(H * 0.065)),
      fallback: true,
    };
  }
  return { x: best.x, y: best.y, w: best.w, h: best.h };
}

async function toTransparentPng(buffer) {
  if (REMOVE_BG) {
    try {
      const { removeBackground: imglyRemove } = await import("@imgly/background-removal-node");
      // reduz a entrada para diminuir memória no VPS
      const src = await Jimp.read(buffer);
      if (src.bitmap.width > 900) src.resize({ w: 900 });
      const input = await src.getBuffer("image/png");
      const blob = new Blob([input], { type: "image/png" });
      const cut = await Promise.race([
        imglyRemove(blob, { model: "small", output: { format: "image/png" } }),
        new Promise((_, reject) => setTimeout(() => reject(new Error("remove-bg timeout")), 90000)),
      ]);
      const out = Buffer.from(await cut.arrayBuffer());
      const img = await Jimp.read(out);
      keepLargestAlphaComponent(img);
      trimTopArtifacts(img);
      trimTransparent(img, 10);
      return { buffer: await img.getBuffer("image/png"), plate: detectPlate(img) };
    } catch (err) {
      lastGenerationError = `remove-bg: ${String(err.message || err).slice(0, 300)}`;
      console.warn(lastGenerationError);
    }
  }
  const img = await Jimp.read(buffer);
  removeBackground(img);
  keepLargestAlphaComponent(img);
  trimTopArtifacts(img);
  trimTransparent(img);
  return { buffer: await img.getBuffer("image/png"), plate: detectPlate(img) };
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
      plate: null,
    };
  }

  if (PROVIDER !== "pollinations" && process.env.GEMINI_API_KEY && !geminiQuotaExceeded) {
    try {
      const raw = await generateWithGemini(meta);
      const transparent = await toTransparentPng(raw);
      return {
        buffer: transparent.buffer,
        ext: "png",
        mime: "image/png",
        provider: "gemini",
        plate: transparent.plate,
      };
    } catch (err) {
      const msg = String(err.message || err);
      if (/429|quota|RESOURCE_EXHAUSTED|billing|permission/i.test(msg)) geminiQuotaExceeded = true;
      console.warn("Gemini falhou:", msg.slice(0, 240));
      if (PROVIDER === "gemini") throw err;
    }
  }

  try {
    const generated = await generateWithPollinations(meta, modelKey);
    const transparent = await toTransparentPng(generated.buffer);
    return {
      buffer: transparent.buffer,
      ext: "png",
      mime: "image/png",
      provider: generated.provider,
      plate: transparent.plate,
    };
  } catch (err) {
    lastGenerationError = String(err.message || err).slice(0, 400);
    console.warn("Pollinations falhou:", lastGenerationError);
    if (PROVIDER === "pollinations" || !ALLOW_MOCK_FALLBACK) throw err;
    return {
      buffer: Buffer.from(mockCarSvg(meta), "utf8"),
      ext: "svg",
      mime: "image/svg+xml",
      provider: "mock",
      plate: null,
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
      modelKey, meta.brand, meta.model, meta.yearRef, meta.bodyStyle, "", ""
    );
    const generated = await generateImage(meta, modelKey);
    const fileName = `${modelKey}.${generated.ext}`;
    await fs.writeFile(path.join(IMAGES_DIR, fileName), generated.buffer);
    const imageUrl = `/cars/${fileName}?v=${PIPELINE_VERSION}`;
    stmtReady.run(imageUrl, generated.provider || "", JSON.stringify(generated.plate || null), PIPELINE_VERSION, modelKey);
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

/* ---------- Aura 360: panorama por GPS (Street View -> generativo -> none) ---------- */
function maskSecrets(text) {
  let s = String(text || "");
  if (GOOGLE_MAPS_API_KEY) s = s.split(GOOGLE_MAPS_API_KEY).join("***");
  return s.replace(/([?&]key=)[^&\s"']+/gi, "$1***").slice(0, 320);
}

function panoCellKey(lat, lon) {
  const fmt = (v) => {
    let s = Number(v).toFixed(3);
    if (s === "-0.000") s = "0.000";
    return s.replace(".", "");
  };
  return `g_${fmt(lat)}_${fmt(lon)}`;
}

function panoGenPath(cellKey) {
  if (typeof cellKey !== "string" || cellKey.length > 40 || !/^g_-?\d+_-?\d+$/.test(cellKey)) return null;
  const file = path.resolve(PANO_DIR, `${cellKey}.jpg`);
  if (!file.startsWith(PANO_DIR + path.sep)) return null;
  return file;
}

async function panoFileFresh(file, ttlMs) {
  try {
    const st = await fs.stat(file);
    return st.isFile() && st.size > 0 && (Date.now() - st.mtimeMs) <= ttlMs;
  } catch (_) {
    return false;
  }
}

async function writePanoFileAtomic(file, buffer) {
  const tmp = path.join(PANO_DIR, `.tmp_${process.pid}_${Date.now()}_${crypto.randomBytes(5).toString("hex")}`);
  try {
    await fs.writeFile(tmp, buffer);
    await fs.rename(tmp, file);
  } catch (err) {
    try { await fs.unlink(tmp); } catch (_) {}
    throw err;
  }
}

async function prunePanoCache(prefix, maxFiles, keepName) {
  try {
    const entries = await fs.readdir(PANO_DIR, { withFileTypes: true });
    const files = [];
    let keepExists = false;
    for (const e of entries) {
      if (!e.isFile() || !e.name.startsWith(prefix) || !/\.jpg$/i.test(e.name)) continue;
      if (e.name === keepName) { keepExists = true; continue; }
      try {
        const st = await fs.stat(path.join(PANO_DIR, e.name));
        files.push({ name: e.name, mtime: st.mtimeMs });
      } catch (_) {}
    }
    const excess = files.length + (keepExists ? 0 : 1) - maxFiles;
    if (excess <= 0) return;
    files.sort((a, b) => a.mtime - b.mtime);
    for (const f of files.slice(0, excess)) {
      try { await fs.unlink(path.join(PANO_DIR, f.name)); } catch (_) {}
    }
  } catch (_) {}
}

async function countPanoCacheFiles() {
  try {
    const entries = await fs.readdir(PANO_DIR, { withFileTypes: true });
    return entries.filter((e) => e.isFile() && /\.(jpe?g|png|svg)$/i.test(e.name)).length;
  } catch (_) {
    return 0;
  }
}

function seededRng(seed) {
  let state = crypto.createHash("sha256").update(String(seed)).digest().readUInt32LE(0) || 0x9e3779b9;
  return () => {
    state = (state + 0x6D2B79F5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* SVG panorâmico determinístico apenas para PANO_MOCK=1 (testes locais, sem rede) */
function mockPanoSvg(seed, w = 1280, h = 720) {
  const rnd = seededRng(seed);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const palettes = [
    ["#78b7e8", "#dcefff", "#fff4d6"],
    ["#f7a35c", "#fbd3a6", "#7b6f9c"],
    ["#5b7fb5", "#a9c6e8", "#f3e3c4"],
    ["#2b3a5c", "#5f6f96", "#d9c6a5"],
  ];
  const [skyTop, skyMid, skyLow] = pick(palettes);
  const horizon = 430 + Math.round(rnd() * 30);
  const p = [];
  p.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 1280 720" preserveAspectRatio="xMidYMid slice">`);
  p.push(`<defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${skyTop}"/><stop offset=".62" stop-color="${skyMid}"/><stop offset="1" stop-color="${skyLow}"/></linearGradient><linearGradient id="road" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#4a4f57"/><stop offset="1" stop-color="#1f2328"/></linearGradient></defs>`);
  p.push(`<rect width="1280" height="720" fill="url(#sky)"/>`);

  const sunX = 120 + Math.round(rnd() * 1040), sunY = 60 + Math.round(rnd() * 170), sunR = 32 + Math.round(rnd() * 28);
  p.push(`<circle cx="${sunX}" cy="${sunY}" r="${sunR}" fill="#fff8dc" opacity=".75"/>`);
  for (let i = 0; i < 5; i++) {
    const cx = Math.round(rnd() * 1280), cy = 50 + Math.round(rnd() * 230);
    const cw = 70 + Math.round(rnd() * 130), ch = 15 + Math.round(rnd() * 20);
    p.push(`<ellipse cx="${cx}" cy="${cy}" rx="${cw}" ry="${ch}" fill="#ffffff" opacity="${(0.16 + rnd() * 0.24).toFixed(2)}"/>`);
  }

  const farColors = ["#7d8da6", "#8a99b0", "#94a3b8", "#73839c"];
  for (let x = -30; x < 1320;) {
    const bw = 40 + Math.round(rnd() * 72), bh = 80 + Math.round(rnd() * 170);
    p.push(`<rect x="${x}" y="${horizon - bh}" width="${bw}" height="${bh}" fill="${pick(farColors)}" opacity=".55"/>`);
    x += bw + Math.round(rnd() * 18);
  }

  const nearColors = ["#3f4c5f", "#4b5566", "#566173", "#655b52", "#4d5b58", "#6b5d54", "#435064"];
  for (let x = -20; x < 1300;) {
    const bw = 70 + Math.round(rnd() * 105), bh = 120 + Math.round(rnd() * 220);
    const top = Math.max(60, horizon - bh);
    p.push(`<rect x="${x}" y="${top}" width="${bw}" height="${horizon - top + 8}" fill="${pick(nearColors)}"/>`);
    const cols = Math.max(2, Math.floor(bw / 24)), rows = Math.max(2, Math.floor(bh / 34));
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (rnd() < 0.32) continue;
        const wx = Math.round(x + 8 + c * ((bw - 16) / cols));
        const wy = Math.round(top + 10 + r * ((bh - 16) / rows));
        p.push(`<rect x="${wx}" y="${wy}" width="8" height="12" fill="${rnd() < 0.22 ? "#ffe9a8" : "#a9c7de"}" opacity="${(0.45 + rnd() * 0.4).toFixed(2)}"/>`);
      }
    }
    x += bw + 2 + Math.round(rnd() * 10);
  }

  for (const tx of [110, 390, 700, 980, 1220]) {
    const th = 48 + Math.round(rnd() * 34);
    p.push(`<rect x="${tx - 4}" y="${horizon - th + 20}" width="8" height="${th}" fill="#4a3828"/>`);
    p.push(`<circle cx="${tx}" cy="${horizon - th + 26}" r="${24 + Math.round(rnd() * 12)}" fill="#2f6b45" opacity=".92"/>`);
    p.push(`<circle cx="${tx - 16}" cy="${horizon - th + 40}" r="${18 + Math.round(rnd() * 8)}" fill="#3c7f55" opacity=".85"/>`);
  }

  const sidewalkH = 46;
  p.push(`<rect x="0" y="${horizon}" width="1280" height="${sidewalkH}" fill="#aaa79d"/>`);
  p.push(`<rect x="0" y="${horizon + sidewalkH - 7}" width="1280" height="7" fill="#77756e"/>`);
  p.push(`<rect x="0" y="${horizon + sidewalkH}" width="1280" height="${720 - horizon - sidewalkH}" fill="url(#road)"/>`);
  p.push(`<polygon points="0,${horizon + sidewalkH + 36} 1280,${horizon + sidewalkH + 36} 1280,${horizon + sidewalkH + 50} 0,${horizon + sidewalkH + 50}" fill="#d9d7cf" opacity=".5"/>`);

  for (let i = 0; i < 7; i++) {
    const y = horizon + sidewalkH + 42 + i * 34;
    const wl = 16 + i * 9;
    p.push(`<rect x="${Math.round(640 - wl / 2)}" y="${y}" width="${wl}" height="${Math.round(12 + i * 4)}" fill="#f1e9c4" opacity=".82"/>`);
  }

  for (let side = 0; side < 2; side++) {
    for (let i = 0; i < 3; i++) {
      const cw = 86 + i * 40, ch = Math.round(cw * 0.36);
      const cx = side === 0 ? 34 + i * 96 + cw / 2 : 1280 - 34 - i * 96 - cw / 2;
      const cy = horizon + sidewalkH + 48 + i * 56;
      const color = pick(["#b8bec7", "#3a4658", "#8a94a1", "#6b3f3f", "#d6d2c8"]);
      p.push(`<rect x="${Math.round(cx - cw / 2)}" y="${Math.round(cy - ch / 2)}" width="${cw}" height="${ch}" rx="10" fill="${color}"/>`);
      p.push(`<rect x="${Math.round(cx - cw * 0.3)}" y="${Math.round(cy - ch * 0.85)}" width="${Math.round(cw * 0.58)}" height="${Math.round(ch * 0.48)}" rx="7" fill="#b9d4e8" opacity=".78"/>`);
      p.push(`<circle cx="${Math.round(cx - cw * 0.28)}" cy="${Math.round(cy + ch * 0.42)}" r="${Math.max(5, Math.round(ch * 0.22))}" fill="#14171b"/>`);
      p.push(`<circle cx="${Math.round(cx + cw * 0.28)}" cy="${Math.round(cy + ch * 0.42)}" r="${Math.max(5, Math.round(ch * 0.22))}" fill="#14171b"/>`);
    }
  }

  for (const side of [0, 1]) {
    for (let i = 0; i < 3; i++) {
      const px = side === 0 ? 70 + i * 260 : 1210 - i * 260;
      const base = horizon + 16;
      const top = base - 135 - i * 12;
      p.push(`<rect x="${px - 3}" y="${top}" width="6" height="${base - top}" fill="#2d3238"/>`);
      p.push(`<rect x="${px - (side === 0 ? 4 : 40)}" y="${top}" width="44" height="7" rx="3" fill="#2d3238"/>`);
      p.push(`<ellipse cx="${px + (side === 0 ? 38 : -38)}" cy="${top + 9}" rx="16" ry="5" fill="#ffe9a8" opacity=".85"/>`);
    }
  }

  p.push(`<rect x="0" y="0" width="1280" height="720" fill="none" stroke="#000" stroke-opacity=".08" stroke-width="18"/>`);
  p.push(`</svg>`);
  return p.join("");
}

/* ---------- Street View (metadados + imagem em cache) ---------- */
const svMetaCache = new Map();

async function getStreetViewMeta(lat, lon, cellKey) {
  const cached = svMetaCache.get(cellKey);
  if (cached && Date.now() - cached.at < SV_META_TTL_MS) return { ...cached, cached: true };
  const now = Date.now();
  const url = `https://maps.googleapis.com/maps/api/streetview/metadata?location=${lat.toFixed(6)},${lon.toFixed(6)}&radius=50&source=outdoor&key=${encodeURIComponent(GOOGLE_MAPS_API_KEY)}`;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!r.ok) {
      try { await r.body?.cancel(); } catch (_) {}
      lastPanoError = `Street View metadata: HTTP ${r.status}`;
      console.warn("pano:", lastPanoError);
      return { ok: false, panoId: "", copyright: "", date: "", cached: false, error: true };
    }
    const j = await r.json();
    const status = clean(j?.status || "", 40);
    const panoId = String(j?.pano_id || "");
    const ok = status === "OK" && /^[A-Za-z0-9_-]{1,128}$/.test(panoId);
    const entry = {
      at: now,
      ok,
      panoId: ok ? panoId : "",
      copyright: clean(j?.copyright || "", 120),
      date: clean(j?.date || "", 40),
      status,
    };
    svMetaCache.set(cellKey, entry);
    if (svMetaCache.size > 2000) svMetaCache.delete(svMetaCache.keys().next().value);
    if (!ok) {
      lastPanoError = `Street View metadata: ${status || "sem cobertura"}`;
      console.warn("pano:", lastPanoError);
    }
    return { ...entry, cached: false };
  } catch (err) {
    const kind = err?.name === "TimeoutError" || err?.name === "AbortError" ? "timeout" : maskSecrets(err?.message || err);
    lastPanoError = `Street View metadata: ${kind}`.slice(0, 300);
    console.warn("pano:", lastPanoError);
    return { ok: false, panoId: "", copyright: "", date: "", cached: false, error: true };
  }
}

async function getStreetViewImage(panoId, headingBucket, fov) {
  const hash = crypto.createHash("sha1").update(`${panoId}|${headingBucket}|${fov}`).digest("hex");
  const file = path.join(PANO_DIR, `sv_${hash}.jpg`);
  if (await panoFileFresh(file, PANO_GOOGLE_TTL_MS)) {
    try { return { buffer: await fs.readFile(file), cached: true }; } catch (_) {}
  }
  if (!GOOGLE_MAPS_API_KEY) {
    throw Object.assign(new Error("Street View indisponível"), { statusCode: 404 });
  }
  const url = `https://maps.googleapis.com/maps/api/streetview?size=640x420&pano=${encodeURIComponent(panoId)}&heading=${headingBucket}&pitch=0&fov=${fov}&key=${encodeURIComponent(GOOGLE_MAPS_API_KEY)}`;
  let r;
  try {
    r = await fetch(url, { signal: AbortSignal.timeout(8000) });
  } catch (err) {
    const kind = err?.name === "TimeoutError" || err?.name === "AbortError" ? "timeout" : maskSecrets(err?.message || err);
    lastPanoError = `Street View imagem: ${kind}`.slice(0, 300);
    console.warn("pano:", lastPanoError);
    throw Object.assign(new Error("Falha ao obter imagem do Street View"), { statusCode: 502 });
  }
  const type = String(r.headers.get("content-type") || "").toLowerCase();
  if (!r.ok || !type.startsWith("image/")) {
    try { await r.body?.cancel(); } catch (_) {}
    lastPanoError = `Street View imagem: HTTP ${r.status}${type ? ` (${type.slice(0, 40)})` : ""}`;
    console.warn("pano:", lastPanoError);
    throw Object.assign(new Error("Falha ao obter imagem do Street View"), { statusCode: 502 });
  }
  let buffer;
  try {
    buffer = Buffer.from(await r.arrayBuffer());
  } catch (err) {
    lastPanoError = `Street View imagem: ${maskSecrets(err?.message || err)}`.slice(0, 300);
    console.warn("pano:", lastPanoError);
    throw Object.assign(new Error("Falha ao obter imagem do Street View"), { statusCode: 502 });
  }
  if (!buffer.length) {
    lastPanoError = "Street View imagem: vazia";
    throw Object.assign(new Error("Falha ao obter imagem do Street View"), { statusCode: 502 });
  }
  await prunePanoCache("sv_", PANO_MAX_SV_FILES, path.basename(file));
  try { await writePanoFileAtomic(file, buffer); } catch (err) {
    console.warn("pano sv cache:", maskSecrets(err?.message || err));
  }
  return { buffer, cached: false };
}

/* ---------- Panorama generativo (fallback via Pollinations) ---------- */
const geoCache = new Map();
const panoJobs = new Map();
const panoFailures = new Map();

function panoPeriodOfDay() {
  const hour = new Date(Date.now() - 3 * 60 * 60 * 1000).getUTCHours();
  if (hour >= 5 && hour < 8) return "early morning with soft golden light";
  if (hour >= 8 && hour < 12) return "bright morning daylight";
  if (hour >= 12 && hour < 17) return "clear afternoon daylight";
  if (hour >= 17 && hour < 19) return "late afternoon golden hour light";
  return "dusk or night with warm streetlights and lit car headlights";
}

function buildPanoPrompt(place, hint) {
  const where = hint || place || "an urban neighborhood";
  return [
    `Photorealistic street-level driving scene looking forward down a real city avenue in ${where}.`,
    `${panoPeriodOfDay()}.`,
    `Realistic wide-angle dashcam perspective at eye level: multi-lane asphalt road with white lane markings and crosswalk ahead, realistic modern buildings, storefronts, street trees, utility poles with wires, traffic lights, a few ordinary cars driving ahead and parked at the curb, concrete sidewalks, distant skyline, natural lighting, realistic reflections, atmospheric haze, sharp detail, photorealistic photograph, 16:9.`,
    `No text, no captions, no watermark, no logos, no UI elements, no frame, no split screen, no people close to the camera.`,
  ].join(" ");
}

async function reverseGeocodePano(lat, lon, cellKey) {
  const cached = geoCache.get(cellKey);
  if (cached && Date.now() - cached.at < SV_META_TTL_MS) return cached.place;
  const url = `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${encodeURIComponent(lat.toFixed(5))}&longitude=${encodeURIComponent(lon.toFixed(5))}&localityLanguage=pt`;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    const city = clean(j.city || j.locality || "", 80);
    const state = clean(j.principalSubdivisionCode || j.principalSubdivision || "", 60);
    const place = [city, state].filter(Boolean).join(", ");
    if (!place) return "";
    geoCache.set(cellKey, { at: Date.now(), place });
    if (geoCache.size > 2000) geoCache.delete(geoCache.keys().next().value);
    return place;
  } catch (err) {
    const kind = err?.name === "TimeoutError" || err?.name === "AbortError" ? "timeout" : maskSecrets(err?.message || err);
    console.warn("pano geocode:", kind.slice(0, 160));
    return "";
  }
}

async function generatePanoWithPollinations(prompt, cellKey) {
  const seed = parseInt(crypto.createHash("sha256").update(cellKey).digest("hex").slice(0, 8), 16) % 100000;
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=1280&height=720&seed=${seed}&nologo=true`;
  return enqueuePollinations(async () => {
    let last = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      let r;
      try {
        r = await fetch(url, { signal: AbortSignal.timeout(PANO_GEN_TIMEOUT_MS) });
      } catch (err) {
        const kind = err?.name === "TimeoutError" || err?.name === "AbortError" ? "timeout" : maskSecrets(err?.message || err);
        last = `rede: ${kind}`;
        if (attempt === 0) await sleep(3000);
        continue;
      }
      const type = String(r.headers.get("content-type") || "").toLowerCase();
      if (r.ok && type.startsWith("image/")) {
        try {
          const raw = Buffer.from(await r.arrayBuffer());
          const img = await Jimp.read(raw);
          const w = img.bitmap.width, h = img.bitmap.height;
          img.crop({ x: 0, y: 0, w, h: Math.max(1, h - 42) });
          return await img.getBuffer("image/jpeg", { quality: 82 });
        } catch (err) {
          last = `imagem inválida: ${maskSecrets(err?.message || err)}`;
          if (attempt === 0) await sleep(3000);
          continue;
        }
      }
      last = `HTTP ${r.status} ${type}`.slice(0, 160);
      let retryWait = 5000;
      if (r.status === 402) {
        try {
          const body = await r.text();
          const m = body.match(/Retry after (\d+)s/i);
          retryWait = Math.min(75000, (m ? Number(m[1]) : 45) * 1000 + 4000);
        } catch (_) {}
        last = `HTTP 402 limite gratuito Pollinations`;
      } else {
        try { await r.body?.cancel(); } catch (_) {}
      }
      if (attempt === 0) await sleep(retryWait);
      else {
        const err = new Error(`Pollinations panorama indisponível: ${last}`);
        err.retryMs = retryWait;
        throw err;
      }
    }
    throw new Error(`Pollinations panorama indisponível: ${last}`);
  });
}

function startPanoJob(cellKey, lat, lon, hint) {
  if (panoJobs.has(cellKey)) return;
  const run = async () => {
    try {
      let place = "";
      if (!hint) {
        place = await reverseGeocodePano(lat, lon, cellKey);
        if (!place) place = `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
      }
      const prompt = buildPanoPrompt(place, hint);
      const buffer = await generatePanoWithPollinations(prompt, cellKey);
      const file = panoGenPath(cellKey);
      if (!file) throw new Error("cellKey inválido");
      await prunePanoCache("g_", PANO_MAX_FILES, `${cellKey}.jpg`);
      await writePanoFileAtomic(file, buffer);
      panoFailures.delete(cellKey);
      console.log(`Pano generativo pronto: ${cellKey} (${buffer.length} bytes)`);
    } catch (err) {
      const msg = maskSecrets(err?.message || err) || "falha desconhecida";
      lastPanoError = `pano generativo: ${msg}`.slice(0, 300);
      console.warn(lastPanoError);
      const prev = panoFailures.get(cellKey);
      const count = (prev?.count || 0) + 1;
      const base = Number(err?.retryMs) > 0 ? Number(err.retryMs) : PANO_FAIL_BASE_MS;
      const backoff = Math.min(base * 2 ** Math.min(count - 1, 4), PANO_FAIL_MAX_MS);
      panoFailures.set(cellKey, { count, until: Date.now() + backoff });
      if (panoFailures.size > 1000) panoFailures.delete(panoFailures.keys().next().value);
    } finally {
      panoJobs.delete(cellKey);
    }
  };
  const job = run();
  panoJobs.set(cellKey, job);
}

async function resolvePano(lat, lon, headingBucket, fov, hint) {
  const cellKey = panoCellKey(lat, lon);
  const genUrl = `/api/pano/image?gen=${encodeURIComponent(cellKey)}&w=1280&h=720`;

  if (PANO_MOCK) {
    return {
      ok: true,
      provider: "generative",
      status: "ready",
      imageUrl: `/api/pano/image?mock=1&seed=${encodeURIComponent(cellKey)}&w=1280&h=720`,
      cell: cellKey,
      cached: false,
    };
  }

  if (GOOGLE_MAPS_API_KEY) {
    const meta = await getStreetViewMeta(lat, lon, cellKey);
    if (meta.ok) {
      return {
        ok: true,
        provider: "streetview",
        status: "ready",
        imageUrl: `/api/pano/image?sv=1&pano=${encodeURIComponent(meta.panoId)}&h=${headingBucket}&fov=${fov}`,
        panoId: meta.panoId,
        heading: headingBucket,
        fov,
        copyright: meta.copyright || "",
        date: meta.date || "",
        cached: !!meta.cached,
      };
    }
  }

  if (!PANO_GENERATIVE) {
    return { ok: false, provider: "none", status: "unavailable" };
  }

  const file = panoGenPath(cellKey);
  if (file && await panoFileFresh(file, PANO_CACHE_TTL_MS)) {
    return {
      ok: true,
      provider: "generative",
      status: "ready",
      imageUrl: genUrl,
      cell: cellKey,
      cached: true,
    };
  }

  const now = Date.now();
  const failure = panoFailures.get(cellKey);
  if (failure && failure.until > now) {
    return {
      ok: false,
      provider: "generative",
      status: "pending",
      retryAfterMs: Math.max(1000, failure.until - now),
      cell: cellKey,
    };
  }
  if (panoJobs.has(cellKey)) {
    return { ok: false, provider: "generative", status: "pending", retryAfterMs: 5000, cell: cellKey };
  }
  startPanoJob(cellKey, lat, lon, hint);
  return { ok: false, provider: "generative", status: "pending", retryAfterMs: 5000, cell: cellKey };
}

function parseStrictNumber(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function parseDimParam(raw, def, min, max) {
  if (raw === undefined) return def;
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!/^\d{2,4}$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(max, Math.max(min, n));
}

function normalizePanHeading(raw) {
  const n = Number(raw);
  const norm = ((n % 360) + 360) % 360;
  return (Math.round(norm / 20) * 20) % 360;
}

function normalizePanFov(raw) {
  return Math.min(110, Math.max(40, Math.round(Number(raw) / 5) * 5));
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

function createRateLimiter(maxPerMinute) {
  const buckets = new Map();
  return function limiter(req, res, next) {
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    if (buckets.size > 5000) {
      for (const [k, v] of buckets) if (now > v.reset) buckets.delete(k);
      if (buckets.size > 10000) buckets.clear();
    }
    const entry = buckets.get(ip) || { n: 0, reset: now + 60_000 };
    if (now > entry.reset) { entry.n = 0; entry.reset = now + 60_000; }
    entry.n++;
    buckets.set(ip, entry);
    if (entry.n > maxPerMinute) {
      return res.status(429).json({ ok: false, error: "Muitas requisições. Tente em instantes." });
    }
    next();
  };
}
const panoRateLimit = createRateLimiter(PANO_RATE_PER_MINUTE);
const panoImageRateLimit = createRateLimiter(PANO_IMAGE_RATE_PER_MINUTE);

app.use("/cars", express.static(IMAGES_DIR, { maxAge: "30d", immutable: true }));

app.get("/health", async (_req, res) => {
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
    streetViewEnabled: !!GOOGLE_MAPS_API_KEY,
    panoGenerative: PANO_GENERATIVE,
    panoMock: PANO_MOCK,
    panoCacheFiles: await countPanoCacheFiles(),
    lastPanoError,
  });
});

app.get("/api/car-models", (_req, res) => {
  res.json(stmtList.all());
});

/* ---------- Aura 360: rotas de panorama ---------- */
app.get("/api/pano", panoRateLimit, async (req, res) => {
  try {
    const lat = parseStrictNumber(req.query.lat);
    const lon = parseStrictNumber(req.query.lon);
    if (lat === null || lon === null || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      return res.status(400).json({ ok: false, error: "Parâmetros 'lat' e 'lon' inválidos." });
    }

    let heading = 0;
    if (req.query.heading !== undefined) {
      const h = parseStrictNumber(req.query.heading);
      if (h === null) return res.status(400).json({ ok: false, error: "Parâmetro 'heading' inválido." });
      heading = h;
    }
    let fov = 85;
    if (req.query.fov !== undefined) {
      const f = parseStrictNumber(req.query.fov);
      if (f === null) return res.status(400).json({ ok: false, error: "Parâmetro 'fov' inválido." });
      fov = f;
    }
    let hint = "";
    if (req.query.hint !== undefined) {
      if (typeof req.query.hint !== "string") return res.status(400).json({ ok: false, error: "Parâmetro 'hint' inválido." });
      hint = clean(req.query.hint, 160).replace(/[<>]/g, "").trim();
    }

    const headingBucket = normalizePanHeading(heading);
    const fovRounded = normalizePanFov(fov);
    const payload = await resolvePano(lat, lon, headingBucket, fovRounded, hint);
    return res.json(payload);
  } catch (err) {
    lastPanoError = `pano: ${maskSecrets(err?.message || err)}`.slice(0, 300);
    console.error("pano:", lastPanoError);
    return res.status(500).json({ ok: false, error: "Erro interno ao resolver panorama." });
  }
});

app.get("/api/pano/image", panoImageRateLimit, async (req, res) => {
  try {
    const q = req.query;

    if (q.mock !== undefined) {
      if (q.mock !== "1") return res.status(400).json({ ok: false, error: "Parâmetro 'mock' inválido." });
      if (!PANO_MOCK) return res.status(404).json({ ok: false, error: "Modo mock desabilitado." });
      const seed = q.seed;
      if (typeof seed !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(seed)) {
        return res.status(400).json({ ok: false, error: "Parâmetro 'seed' inválido." });
      }
      const w = parseDimParam(q.w, 1280, 320, 1920);
      const h = parseDimParam(q.h, 720, 180, 1080);
      if (w === null || h === null) return res.status(400).json({ ok: false, error: "Dimensões inválidas." });
      const svg = mockPanoSvg(seed, w, h);
      res.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=300");
      return res.status(200).send(svg);
    }

    if (q.gen !== undefined) {
      const cell = q.gen;
      if (typeof cell !== "string" || cell.length > 40 || !/^g_-?\d+_-?\d+$/.test(cell)) {
        return res.status(400).json({ ok: false, error: "Parâmetro 'gen' inválido." });
      }
      const w = parseDimParam(q.w, 1280, 320, 1920);
      const h = parseDimParam(q.h, 720, 180, 1080);
      if (w === null || h === null) return res.status(400).json({ ok: false, error: "Dimensões inválidas." });
      const file = panoGenPath(cell);
      if (!file || !(await panoFileFresh(file, PANO_CACHE_TTL_MS))) {
        return res.status(404).json({ ok: false, error: "Panorama não encontrado." });
      }
      let buf;
      try {
        buf = await fs.readFile(file);
      } catch (_) {
        return res.status(404).json({ ok: false, error: "Panorama não encontrado." });
      }
      res.setHeader("Content-Type", "image/jpeg");
      res.setHeader("Cache-Control", "public, max-age=86400");
      return res.status(200).send(buf);
    }

    if (q.sv !== undefined) {
      if (q.sv !== "1") return res.status(400).json({ ok: false, error: "Parâmetro 'sv' inválido." });
      const panoId = q.pano;
      if (typeof panoId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(panoId)) {
        return res.status(400).json({ ok: false, error: "Parâmetro 'pano' inválido." });
      }
      let heading = 0;
      if (q.h !== undefined) {
        const h = parseStrictNumber(q.h);
        if (h === null) return res.status(400).json({ ok: false, error: "Parâmetro 'h' inválido." });
        heading = h;
      }
      let fov = 85;
      if (q.fov !== undefined) {
        const f = parseStrictNumber(q.fov);
        if (f === null) return res.status(400).json({ ok: false, error: "Parâmetro 'fov' inválido." });
        fov = f;
      }
      const headingBucket = normalizePanHeading(heading);
      const fovRounded = normalizePanFov(fov);
      if (!GOOGLE_MAPS_API_KEY) {
        return res.status(404).json({ ok: false, error: "Street View indisponível." });
      }
      try {
        const { buffer } = await getStreetViewImage(panoId, headingBucket, fovRounded);
        res.setHeader("Content-Type", "image/jpeg");
        res.setHeader("Cache-Control", "public, max-age=86400");
        return res.status(200).send(buffer);
      } catch (err) {
        const code = err?.statusCode === 404 ? 404 : 502;
        return res.status(code).json({
          ok: false,
          error: code === 404 ? "Street View indisponível." : "Falha ao obter imagem do Street View.",
        });
      }
    }

    return res.status(400).json({ ok: false, error: "Informe 'sv', 'gen' ou 'mock'." });
  } catch (err) {
    lastPanoError = `pano imagem: ${maskSecrets(err?.message || err)}`.slice(0, 300);
    console.error("pano imagem:", lastPanoError);
    return res.status(500).json({ ok: false, error: "Erro interno ao obter panorama." });
  }
});

/* ---------- busca de vídeo do YouTube (capa da tela Ouvir) ---------- */
const ytSearchCache = new Map();
const YT_CACHE_TTL_MS = 10 * 60 * 1000;
const YT_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36";

function ytDecode(raw) {
  try { return JSON.parse('"' + String(raw || "").replace(/\n/g, "\\n") + '"'); }
  catch (_) { return String(raw || ""); }
}

async function searchYouTube(query) {
  const q = String(query || "").replace(/\s+/g, " ").trim().slice(0, 140);
  if (!q) throw new Error("Consulta vazia.");
  const now = Date.now();
  const cached = ytSearchCache.get(q);
  if (cached && now - cached.at < YT_CACHE_TTL_MS) return cached;

  const url = "https://www.youtube.com/results?search_query=" + encodeURIComponent(q)
    + "&sp=EgIQAQ%253D%253D&hl=pt-BR&gl=BR";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 9000);
  let html = "";
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      headers: { "user-agent": YT_UA, "accept-language": "pt-BR,pt;q=0.9,en;q=0.6" },
    });
    if (!r.ok) throw new Error("YouTube respondeu " + r.status);
    html = await r.text();
  } finally {
    clearTimeout(timer);
  }

  const re = /"videoRenderer":\{"videoId":"([\w-]{11})"[\s\S]{0,1800}?"title":\{"runs":\[\{"text":"((?:[^"\\]|\\.)*)"/g;
  const m = re.exec(html);
  if (!m) throw new Error("Nenhum vídeo encontrado.");
  const item = { videoId: m[1], title: ytDecode(m[2]), query: q, at: now };
  if (ytSearchCache.size >= 300) {
    const oldest = ytSearchCache.keys().next().value;
    if (oldest !== undefined) ytSearchCache.delete(oldest);
  }
  ytSearchCache.set(q, item);
  return item;
}

app.get("/api/youtube/search", rateLimit, async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    if (!q) return res.status(400).json({ ok: false, error: "Parâmetro 'q' é obrigatório." });
    const item = await searchYouTube(q);
    return res.json({
      ok: true,
      videoId: item.videoId,
      title: item.title,
      query: item.query,
      url: "https://www.youtube.com/watch?v=" + item.videoId,
    });
  } catch (err) {
    console.warn("youtube search:", err.message);
    return res.status(502).json({ ok: false, error: "Não foi possível buscar o vídeo agora." });
  }
});

function statusPayload(row) {
  if (!row) return { status: "missing" };
  if (row.status === "ready" && row.image_path) {
    let plate = null;
    try { plate = row.plate ? JSON.parse(row.plate) : null; } catch (_) {}
    return {
      status: "ready",
      cached: true,
      modelKey: row.model_key,
      imageUrl: row.image_path,
      color: row.color || "",
      colorHex: row.color_hex || "",
      provider: row.provider || "",
      plate,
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
      && /\.png(\?|$)/i.test(existing.image_path)
      && existing.pipeline === PIPELINE_VERSION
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

async function backfillPlates() {
  try {
    const rows = db.prepare(
      "SELECT model_key, image_path FROM car_models WHERE status = 'ready' AND image_path LIKE '%.png%' AND (plate IS NULL OR plate = '')"
    ).all();
    if (!rows.length) return;
    const update = db.prepare("UPDATE car_models SET plate = ? WHERE model_key = ?");
    for (const row of rows) {
      try {
        const file = path.join(IMAGES_DIR, path.basename(String(row.image_path).split("?")[0]));
        const img = await Jimp.read(await fs.readFile(file));
        update.run(JSON.stringify(detectPlate(img)), row.model_key);
      } catch (err) {
        console.warn("backfill plate:", row.model_key, err.message);
      }
    }
    console.log(`Placas recalculadas: ${rows.length}`);
  } catch (err) {
    console.warn("backfill plates:", err.message);
  }
}
await backfillPlates();

app.listen(PORT, "0.0.0.0", () => {
  console.log(`AuraCar car-image em http://0.0.0.0:${PORT} (mock=${MOCK}, provider=${PROVIDER}, model=${MODEL})`);
});
