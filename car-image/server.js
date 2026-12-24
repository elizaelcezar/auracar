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
