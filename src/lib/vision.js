/**
 * Image understanding + query expansion.
 * Default: local Ollama (qwen3-vl) with structured JSON schema.
 * Optional: Google Gemini, SpaceXAI / xAI.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import OpenAI from "openai";
import {
  assertVisionKey,
  canServerLlmExpand,
  config,
} from "./config.js";

/** In-process cache for LLM synonym maps (query terms → variants). */
const _expandCache = new Map();
const EXPAND_CACHE_MAX = 80;
const EXPAND_LLM_TIMEOUT_MS = Number(process.env.EXPAND_LLM_TIMEOUT_MS || 20_000);

const execFileAsync = promisify(execFile);

/** Max long edge for Ollama VL (keeps prompt tokens under context). */
const OLLAMA_MAX_EDGE = Number(process.env.OLLAMA_MAX_IMAGE_EDGE || 768);
/** Context window for vision/chat (image tokens need room). */
const OLLAMA_NUM_CTX = Number(process.env.OLLAMA_NUM_CTX || 16384);
/** Cap generated tokens (JSON with many tags can run forever at ~0.5 tok/s). */
const OLLAMA_NUM_PREDICT = Number(process.env.OLLAMA_NUM_PREDICT || 900);
/** CPU VL can take many minutes per image — no short undici headers timeout. */
const OLLAMA_FETCH_TIMEOUT_MS = Number(
  process.env.OLLAMA_FETCH_TIMEOUT_MS || 60 * 60 * 1000,
);

/** @type {import('undici').Agent | null} */
let _ollamaAgent = null;

async function ollamaFetch(url, init) {
  // Node's built-in fetch (undici) defaults ~300s headers timeout — too short for CPU VL.
  const undici = await import("undici");
  if (!_ollamaAgent) {
    _ollamaAgent = new undici.Agent({
      headersTimeout: OLLAMA_FETCH_TIMEOUT_MS,
      bodyTimeout: OLLAMA_FETCH_TIMEOUT_MS,
      connectTimeout: 60_000,
    });
  }
  return undici.fetch(url, { ...init, dispatcher: _ollamaAgent });
}

/**
 * System prompt for photoblog indexing: clothing → gait/pose → environment.
 * Tags bilingual RU+EN for search.
 */
export const SYSTEM_PROMPT = `Ты — ассистент для индексации фотографий из фотоблога. Для каждого фото дай структурированное описание СТРОГО в указанном формате.

Приоритет описания:
1. Одежда — детально: тип вещей (куртка, брюки, обувь, головной убор, аксессуары), цвета, стиль, посадка, состояние.
2. Походка / поза — как человек движется или стоит: темп шага, положение корпуса, рук, наклон, жесты, динамика (идёт, остановился, оборачивается и т.д.).
3. Окружение — только после человека: место (парк, улица, скамейка, кафе, двор), заметные объекты рядом, погода, время суток, растительность, архитектура.

Правила:
- Пиши конкретно и предметно. Никаких общих фраз вроде «человек стоит на улице».
- Если человека на фото нет — clothing и gait_pose оставь пустой строкой "" и полностью сосредоточься на environment.
- Поля clothing, gait_pose, environment — на русском, развёрнутые предложения/фразы.
- tags: 30–60 коротких тегов, по-английски и по-русски, в единственном числе, без повторов. Сначала теги про одежду и походку/позу, потом про место и окружение. Пример: "кепка", "cap", "куртка", "jacket", "идёт", "walking", "парк", "park".
- Поиск будет и на русском, и на английском — дублируй ключевые понятия на обоих языках в tags.
- Не растягивай ответ: clothing / gait_pose / environment — по 1–3 предложения каждое.`;

/** Ollama structured-output schema (clothing / gait / environment / tags). */
export const DESCRIBE_SCHEMA = {
  type: "object",
  properties: {
    clothing: { type: "string" },
    gait_pose: { type: "string" },
    environment: { type: "string" },
    tags: {
      type: "array",
      items: { type: "string" },
      minItems: 20,
      maxItems: 60,
    },
  },
  required: ["clothing", "gait_pose", "environment", "tags"],
};

const USER_PROMPT = "Опиши это фото по формату.";

// Legacy free-form prompt for Gemini/xAI (same fields via JSON instruction)
const DESCRIBE_PROMPT_CLOUD = `${SYSTEM_PROMPT}

Return ONLY valid JSON (no markdown):
{
  "clothing": "…",
  "gait_pose": "…",
  "environment": "…",
  "tags": ["…", "…"]
}`;

/**
 * @param {Buffer|Uint8Array} imageBytes
 * @param {string} [mime="image/jpeg"]
 */
export async function describeImage(imageBytes, mime = "image/jpeg") {
  assertVisionKey();
  const buf = Buffer.isBuffer(imageBytes)
    ? imageBytes
    : Buffer.from(imageBytes);

  if (config.visionProvider === "ollama") {
    return describeWithOllama(buf, mime);
  }
  if (config.visionProvider === "gemini") {
    return describeWithGemini(buf, mime);
  }
  return describeWithXai(buf, mime);
}

/**
 * Expand search terms. Default is **offline** (instant).
 * Pass `{ llm: true }` only when you want Ollama/Gemini (slow, ~seconds).
 * Pass `{ expandMap }` to use a precomputed map (e.g. from browser → local Ollama).
 *
 * @param {string[]} terms
 * @param {{ llm?: boolean, expandMap?: Record<string, string[]> }} [opts]
 * @returns {Promise<Record<string, string[]>>}
 */
export async function expandSearchTerms(terms, opts = {}) {
  if (!terms.length) return {};

  // Client/server-provided map (from local Ollama in the browser, etc.)
  if (opts.expandMap && typeof opts.expandMap === "object") {
    return mergeExpandMap(terms, opts.expandMap);
  }

  // Fast path: offline RU↔EN map (default for UI search)
  if (!opts.llm) {
    return Object.fromEntries(terms.map((t) => [t, offlineExpandTerm(t)]));
  }

  if (!canServerLlmExpand()) {
    return Object.fromEntries(terms.map((t) => [t, offlineExpandTerm(t)]));
  }

  const cacheKey = terms.map((t) => t.toLowerCase()).join("\0");
  if (_expandCache.has(cacheKey)) {
    return _expandCache.get(cacheKey);
  }

  const prompt = `Ты расширяешь поисковые термины для матчинга тегов фото (одежда, походка/поза, окружение).
Ответ — только JSON: объект, где ключ = исходный термин, значение = массив синонимов (русский + английский + близкие слова).

Terms (каждое — отдельное AND-условие):
${terms.map((t, i) => `${i + 1}. ${t}`).join("\n")}

Include original, Russian, English, common variants (e.g. "куртка" → куртка, jacket, пальто, coat, ветровка).
Keep 4–12 variants per term. No commentary.`;

  let text;
  try {
    const work =
      config.visionProvider === "ollama"
        ? ollamaGenerateText(prompt, config.ollamaTextModel)
        : config.visionProvider === "gemini"
          ? geminiGenerateText(prompt, config.geminiTextModel)
          : xaiGenerateText(prompt);
    text = await withTimeout(work, EXPAND_LLM_TIMEOUT_MS);
  } catch (err) {
    console.warn(
      "expandSearchTerms failed, using offline map:",
      err?.message || err,
    );
    return Object.fromEntries(terms.map((t) => [t, offlineExpandTerm(t)]));
  }

  const parsed = parseJsonLoose(text);
  /** @type {Record<string, string[]>} */
  const out = {};
  for (const term of terms) {
    const raw = parsed[term] ?? parsed[term.toLowerCase()] ?? [];
    const list = Array.isArray(raw) ? raw : [String(raw)];
    const variants = [
      ...offlineExpandTerm(term),
      ...list.map((x) => String(x).toLowerCase().trim()),
    ].filter(Boolean);
    out[term] = [...new Set(variants)];
  }

  if (_expandCache.size >= EXPAND_CACHE_MAX) {
    const first = _expandCache.keys().next().value;
    _expandCache.delete(first);
  }
  _expandCache.set(cacheKey, out);
  return out;
}

/**
 * Merge offline map with an external synonym map (browser / another service).
 * @param {string[]} terms
 * @param {Record<string, string[]>} expandMap
 */
function mergeExpandMap(terms, expandMap) {
  /** @type {Record<string, string[]>} */
  const out = {};
  for (const term of terms) {
    const raw =
      expandMap[term] ??
      expandMap[term.toLowerCase()] ??
      expandMap[String(term).trim()] ??
      [];
    const list = Array.isArray(raw) ? raw : [String(raw)];
    out[term] = [
      ...new Set([
        ...offlineExpandTerm(term),
        ...list.map((x) => String(x).toLowerCase().trim()).filter(Boolean),
      ]),
    ];
  }
  return out;
}

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @returns {Promise<T>}
 */
function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`expand timeout ${ms}ms`)), ms);
    promise.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

// ── Ollama (local) ──────────────────────────────────────────────────

/**
 * @param {Buffer} buf
 * @param {string} mime
 */
async function describeWithOllama(buf, mime) {
  // HEIC/PNG/WebP → JPEG (Ollama often rejects HEIC as "Failed to load image")
  const jpeg = await ensureJpegBuffer(buf, mime);
  const forModel = await downscaleForOllama(jpeg);
  const b64 = forModel.toString("base64");
  const url = `${config.ollamaHost}/api/chat`;
  const body = {
    model: config.ollamaVisionModel,
    stream: false,
    format: DESCRIBE_SCHEMA,
    // Qwen3 “thinking” can fill num_predict and leave content empty
    think: false,
    options: {
      temperature: 0.2,
      num_ctx: OLLAMA_NUM_CTX,
      num_predict: OLLAMA_NUM_PREDICT,
    },
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      {
        role: "user",
        content: USER_PROMPT,
        images: [b64],
      },
    ],
  };

  const data = await ollamaRequest(url, body);
  const text = extractOllamaChatText(data);
  if (!text) {
    throw new Error(
      `Empty Ollama vision response (done_reason=${data?.done_reason || "?"}, eval=${data?.eval_count || 0})`,
    );
  }
  return normalizeVisionResult(parseJsonLoose(text));
}

/**
 * @param {string} prompt
 * @param {string} model
 */
async function ollamaGenerateText(prompt, model) {
  const url = `${config.ollamaHost}/api/chat`;
  const body = {
    model,
    stream: false,
    format: "json",
    think: false,
    options: {
      temperature: 0.2,
      num_ctx: Math.min(OLLAMA_NUM_CTX, 8192),
      num_predict: Math.min(OLLAMA_NUM_PREDICT, 400),
    },
    messages: [{ role: "user", content: prompt }],
  };
  const data = await ollamaRequest(url, body);
  const text = extractOllamaChatText(data);
  if (!text) throw new Error("Empty Ollama text response");
  return text;
}

/**
 * Ensure bytes are JPEG for Ollama (HEIC docs from Telegram fail otherwise).
 * @param {Buffer} buf
 * @param {string} [mime]
 * @returns {Promise<Buffer>}
 */
async function ensureJpegBuffer(buf, mime = "") {
  if (!buf?.length) return buf;
  if (buf[0] === 0xff && buf[1] === 0xd8) return buf; // already JPEG
  if (process.platform !== "darwin") return buf;

  const isHeic =
    /heic|heif/i.test(mime) ||
    buf.slice(4, 12).toString("ascii").includes("heic") ||
    buf.slice(4, 12).toString("ascii").includes("mif1");
  const isPng = buf[0] === 0x89 && buf[1] === 0x50;
  const isWebp = buf.slice(0, 4).toString("ascii") === "RIFF";
  if (!isHeic && !isPng && !isWebp && !/png|webp|heic|heif/i.test(mime)) {
    return buf;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kd-heic-"));
  const ext = isHeic ? ".heic" : isPng ? ".png" : isWebp ? ".webp" : ".bin";
  const src = path.join(tmpDir, `in${ext}`);
  const dest = path.join(tmpDir, "out.jpg");
  try {
    fs.writeFileSync(src, buf);
    await execFileAsync(
      "sips",
      ["-s", "format", "jpeg", "-Z", String(OLLAMA_MAX_EDGE * 2), src, "--out", dest],
      { timeout: 60_000 },
    );
    if (fs.existsSync(dest)) {
      const out = fs.readFileSync(dest);
      if (out.length > 100) return out;
    }
  } catch {
    /* fall through */
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  return buf;
}

/**
 * Downscale large JPEGs so VL prompt fits context (macOS `sips`, else original).
 * Full-res stays on disk via storeImage; only the vision request is smaller.
 * @param {Buffer} buf
 * @returns {Promise<Buffer>}
 */
async function downscaleForOllama(buf) {
  if (!buf?.length || buf.length < 50_000) return buf;
  if (process.platform !== "darwin") return buf;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kd-vision-"));
  const src = path.join(tmpDir, "src.jpg");
  const dest = path.join(tmpDir, "out.jpg");
  try {
    fs.writeFileSync(src, buf);
    await execFileAsync("sips", ["-Z", String(OLLAMA_MAX_EDGE), src, "--out", dest], {
      timeout: 30_000,
    });
    if (fs.existsSync(dest)) {
      const out = fs.readFileSync(dest);
      if (out.length > 100) return out;
    }
  } catch {
    /* fall through to original */
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  return buf;
}

/**
 * @param {string} url
 * @param {object} body
 */
async function ollamaRequest(url, body) {
  let res;
  try {
    res = await ollamaFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (err) {
    const msg = String(err?.message || err);
    throw new Error(
      `Ollama unreachable at ${config.ollamaHost} (${msg}). Is the daemon running? Model: ${body.model}`,
    );
  }

  const raw = await res.text();
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`Ollama non-JSON (${res.status}): ${raw.slice(0, 200)}`);
  }

  if (!res.ok) {
    const msg = data?.error || raw.slice(0, 300);
    throw new Error(`Ollama ${res.status}: ${msg}`);
  }
  if (data?.error) {
    throw new Error(`Ollama: ${data.error}`);
  }
  return data;
}

function extractOllamaChatText(data) {
  const content = data?.message?.content;
  if (typeof content === "string" && content.trim()) return content.trim();
  // Some Qwen3 builds put JSON in thinking when content is empty
  const thinking = data?.message?.thinking;
  if (typeof thinking === "string" && thinking.trim()) {
    const m = thinking.match(/\{[\s\S]*\}/);
    if (m) return m[0].trim();
  }
  if (typeof data?.response === "string" && data.response.trim()) {
    return data.response.trim();
  }
  return "";
}

// ── Gemini ──────────────────────────────────────────────────────────

/**
 * @param {Buffer} buf
 * @param {string} mime
 */
async function describeWithGemini(buf, mime) {
  const model = config.geminiModel;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`;

  const body = {
    contents: [
      {
        role: "user",
        parts: [
          { text: DESCRIBE_PROMPT_CLOUD },
          {
            inline_data: {
              mime_type: mime,
              data: buf.toString("base64"),
            },
          },
        ],
      },
    ],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: "application/json",
    },
  };

  const text = await geminiRequest(url, body);
  return normalizeVisionResult(parseJsonLoose(text));
}

/**
 * @param {string} prompt
 * @param {string} model
 */
async function geminiGenerateText(prompt, model) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`;
  const body = {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: "application/json",
    },
  };
  return geminiRequest(url, body);
}

/**
 * @param {string} url
 * @param {object} body
 */
async function geminiRequest(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  const raw = await res.text();
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`Gemini non-JSON (${res.status}): ${raw.slice(0, 200)}`);
  }

  if (!res.ok) {
    const msg =
      data?.error?.message ||
      data?.error?.status ||
      raw.slice(0, 300);
    throw new Error(`Gemini ${res.status}: ${msg}`);
  }

  const text = extractGeminiText(data);
  if (!text) throw new Error("Empty Gemini response");
  return text;
}

function extractGeminiText(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .map((p) => p.text || "")
    .join("\n")
    .trim();
}

// ── xAI (optional) ──────────────────────────────────────────────────

let _xai;

function xaiClient() {
  if (!_xai) {
    _xai = new OpenAI({
      apiKey: config.xaiApiKey,
      baseURL: "https://api.x.ai/v1",
      timeout: 360_000,
    });
  }
  return _xai;
}

/**
 * @param {Buffer} buf
 * @param {string} mime
 */
async function describeWithXai(buf, mime) {
  const dataUrl = `data:${mime};base64,${buf.toString("base64")}`;
  const response = await xaiClient().responses.create({
    model: config.visionModel,
    input: [
      {
        role: "user",
        content: [
          {
            type: "input_image",
            image_url: dataUrl,
            detail: "high",
          },
          { type: "input_text", text: DESCRIBE_PROMPT_CLOUD },
        ],
      },
    ],
  });
  return normalizeVisionResult(parseJsonLoose(extractXaiText(response)));
}

async function xaiGenerateText(prompt) {
  const response = await xaiClient().responses.create({
    model: config.textModel,
    input: prompt,
  });
  return extractXaiText(response);
}

function extractXaiText(response) {
  if (response?.output_text) return String(response.output_text);
  const parts = [];
  for (const item of response?.output || []) {
    if (item?.type === "message") {
      for (const c of item.content || []) {
        if (c?.type === "output_text" && c.text) parts.push(c.text);
        if (c?.text) parts.push(c.text);
      }
    }
  }
  if (parts.length) return parts.join("\n");
  throw new Error("Empty vision/text response from xAI");
}

// ── shared ──────────────────────────────────────────────────────────

function parseJsonLoose(text) {
  const raw = String(text || "").trim();
  try {
    return JSON.parse(raw);
  } catch {
    /* continue */
  }
  // Truncated JSON (num_predict cut) — close open strings/arrays/objects
  const repaired = tryRepairJson(raw);
  if (repaired) return repaired;
  throw new Error(`Could not parse JSON from model: ${raw.slice(0, 200)}`);
}

/** Best-effort close of truncated model JSON. */
function tryRepairJson(raw) {
  let s = String(raw || "").trim();
  const start = s.indexOf("{");
  if (start < 0) return null;
  s = s.slice(start);

  // If cut mid-string, close the quote
  let inString = false;
  let escape = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === "\\") {
      escape = true;
      continue;
    }
    if (ch === '"') inString = !inString;
  }
  if (inString) s += '"';

  // Drop trailing incomplete key/value after last comma
  s = s.replace(/,\s*("[^"]*"\s*:\s*)?$/u, "");
  s = s.replace(/,\s*$/u, "");

  const opens = (s.match(/\{/g) || []).length - (s.match(/\}/g) || []).length;
  const openArr = (s.match(/\[/g) || []).length - (s.match(/\]/g) || []).length;
  for (let i = 0; i < openArr; i++) s += "]";
  for (let i = 0; i < opens; i++) s += "}";

  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function asStringArray(v) {
  if (!v) return [];
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  return String(v)
    .split(/[,;]/)
    .map((x) => x.trim())
    .filter(Boolean);
}

/**
 * @param {object} obj
 * @returns {{ clothing: string, gait_pose: string, environment: string, tags: string[], description: string }}
 */
function normalizeVisionResult(obj) {
  // Legacy Gemini rows had description + objects; map if new fields missing
  let clothing = String(obj.clothing ?? "").trim();
  let gait_pose = String(obj.gait_pose ?? obj.gaitPose ?? "").trim();
  let environment = String(obj.environment ?? "").trim();

  if (!clothing && !gait_pose && !environment && obj.description) {
    environment = String(obj.description).trim();
  }

  const tags = dedupeTags(asStringArray(obj.tags));
  const description = [clothing, gait_pose, environment]
    .filter(Boolean)
    .join("\n\n");

  return {
    clothing,
    gait_pose,
    environment,
    tags,
    description,
  };
}

function dedupeTags(tags) {
  const seen = new Set();
  const out = [];
  for (const t of tags) {
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

/** Small offline RU↔EN map for clothing / gait / places when model expand fails. */
const OFFLINE_SYNONYMS = {
  куртка: ["куртка", "jacket", "пальто", "coat", "ветровка", "пуховик", "bomber"],
  jacket: ["jacket", "куртка", "coat", "пальто", "пуховик", "ветровка"],
  пуховик: ["пуховик", "puffer", "куртка", "jacket", "пуховая"],
  кепка: ["кепка", "cap", "бейсболка", "шляпа", "hat", "шапка"],
  cap: ["cap", "кепка", "hat", "бейсболка", "шапка"],
  шапка: ["шапка", "hat", "кепка", "cap", "бини", "beanie"],
  брюки: ["брюки", "pants", "штаны", "trousers", "джинсы", "jeans"],
  pants: ["pants", "брюки", "trousers", "штаны", "джинсы"],
  джинсы: ["джинсы", "jeans", "брюки", "pants"],
  обувь: ["обувь", "shoes", "ботинки", "boots", "кроссовки", "sneakers"],
  shoes: ["shoes", "обувь", "boots", "ботинки", "sneakers"],
  кроссовки: ["кроссовки", "sneakers", "обувь", "shoes", "кеды"],
  идёт: ["идёт", "идет", "walking", "walk", "шагает", "gait", "походка"],
  идет: ["идёт", "идет", "walking", "walk", "шагает"],
  walking: ["walking", "walk", "идёт", "идет", "шагает", "походка"],
  поза: ["поза", "pose", "стойка", "stance"],
  pose: ["pose", "поза", "stance"],
  парк: ["парк", "park", "сквер", "сад", "аллея", "парковые"],
  park: ["park", "парк", "сквер", "сад"],
  скамейка: ["скамейка", "bench", "лавка"],
  bench: ["bench", "скамейка", "лавка"],
  море: ["море", "sea", "ocean", "пляж", "beach"],
  sea: ["sea", "море", "ocean", "beach", "пляж"],
  снег: ["снег", "snow", "зимний", "winter"],
  snow: ["snow", "снег", "winter"],
  собака: ["собака", "dog", "пёс", "пес"],
  dog: ["dog", "собака", "пёс"],
  улица: ["улица", "street", "дорога", "road", "тротуар"],
  street: ["street", "улица", "road"],
  сумка: ["сумка", "bag", "рюкзак", "backpack"],
  bag: ["bag", "сумка", "рюкзак", "backpack"],
};

function offlineExpandTerm(term) {
  const t = String(term || "")
    .toLowerCase()
    .trim();
  if (!t) return [];
  const mapped = OFFLINE_SYNONYMS[t];
  if (mapped) return [...new Set([t, ...mapped])];
  return [t];
}
