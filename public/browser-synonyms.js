/**
 * In-browser synonym expand via Transformers.js (ONNX Runtime).
 *
 * Model: Xenova/paraphrase-multilingual-MiniLM-L12-v2 (quantized ONNX, ~120MB first load,
 * then cached in the browser). Multilingual RU+EN — good for clothing / pose / place terms.
 *
 * Loaded only after the page is idle so first paint / search stay snappy.
 */

/** @typedef {'idle'|'loading'|'ready'|'error'} ModelStatus */

/** @type {ModelStatus} */
let status = "idle";
/** @type {string} */
let statusDetail = "";
/** @type {((s: ModelStatus, detail?: string) => void) | null} */
let onStatus = null;

/** @type {any} */
let extractor = null;
/** @type {string[]} */
let bankTerms = [];
/** @type {Float32Array[]} */
let bankVecs = [];
/** @type {Map<string, string[]>} */
const expandCache = new Map();

const MODEL_ID = "Xenova/paraphrase-multilingual-MiniLM-L12-v2";
const MODEL_DTYPE = "q8";
/** Bump when lexicon or model id changes so IDB bank is rebuilt */
const BANK_CACHE_VERSION = 2;
const IDB_NAME = "krasiviyded-synonyms";
const IDB_STORE = "kv";
const BANK_KEY = `bank:v${BANK_CACHE_VERSION}:${MODEL_ID}:${MODEL_DTYPE}`;
/** Min cosine similarity to keep a bank term as synonym */
const SIM_THRESHOLD = 0.42;
const TOP_K = 10;

/**
 * Domain lexicon: clothing / gait / places (RU + EN).
 * Embeddings of these form the candidate bank for nearest-neighbour expand.
 */
const LEXICON = [
  // clothing
  "куртка", "jacket", "пальто", "coat", "ветровка", "bomber", "пуховик", "puffer",
  "пиджак", "blazer", "suit", "костюм", "толстовка", "hoodie", "свитшот", "sweatshirt",
  "свитер", "sweater", "кардиган", "cardigan", "рубашка", "shirt", "футболka", "t-shirt",
  "футболка", "поло", "polo", "майка", "tank", "жилет", "vest", "плащ", "raincoat",
  "джинсы", "jeans", "брюки", "pants", "trousers", "штаны", "шорты", "shorts",
  "юбка", "skirt", "платье", "dress", "комбинезон", "overalls",
  "кепка", "cap", "бейсболка", "шапка", "hat", "beanie", "бини", "берет", "beret",
  "шляпа", "капюшон", "hood", "шарф", "scarf", "перчатки", "gloves",
  "обувь", "shoes", "ботинки", "boots", "кроссовки", "sneakers", "кеды", "туфли",
  "сандалии", "sandals", "тапки", "slippers", "носки", "socks",
  "сумка", "bag", "рюкзак", "backpack", "портфель", "briefcase",
  "очки", "glasses", "sunglasses", "солнцезащитные", "часы", "watch",
  "ремень", "belt", "галстук", "tie", "бабочка", "bowtie",
  "кожаный", "leather", "джинсовый", "denim", "шерстяной", "wool",
  "чёрный", "black", "белый", "white", "серый", "grey", "gray", "синий", "blue",
  "красный", "red", "зелёный", "green", "коричневый", "brown", "бежевый", "beige",
  "оранжевый", "orange", "жёлтый", "yellow", "розовый", "pink", "фиолетовый", "purple",
  // gait / pose
  "идёт", "идет", "walking", "walk", "шагает", "походка", "gait",
  "стоит", "standing", "сидит", "sitting", "bench sit", "бежит", "running",
  "лежит", "lying", "наклон", "leaning", "поза", "pose", "стойка", "stance",
  "руки в карманах", "hands in pockets", "скрещенные руки", "arms crossed",
  "смотрит в сторону", "looking away", "профиль", "profile", "анфас", "front view",
  // places / environment
  "парк", "park", "сквер", "сад", "garden", "аллея", "avenue",
  "улица", "street", "дорога", "road", "тротуар", "sidewalk", "перекрёсток",
  "скамейка", "bench", "лавка", "метро", "metro", "subway", "станция", "station",
  "море", "sea", "ocean", "пляж", "beach", "набережная", "embankment",
  "снег", "snow", "зима", "winter", "лето", "summer", "осень", "autumn", "fall",
  "дождь", "rain", "зонт", "umbrella", "солнце", "sun", "тени", "shade",
  "город", "city", "двор", "yard", "площадь", "square", "мост", "bridge",
  "лес", "forest", "деревья", "trees", "трава", "grass", "цветы", "flowers",
  "здание", "building", "магазин", "shop", "рынок", "market", "кафе", "cafe",
  "собака", "dog", "пёс", "cat", "кот", "велосипед", "bicycle", "bike",
  "машина", "car", "автобус", "bus", "трамвай", "tram",
  "ночь", "night", "вечер", "evening", "утро", "morning", "день", "day",
  "indoor", "outdoor", "внутри", "снаружи", "интерьер", "exterior",
];

// fix accidental typo in list
function normalizeLexicon(list) {
  return [
    ...new Set(
      list
        .map((t) => String(t).toLowerCase().replace(/ё/g, "е").trim())
        .filter((t) => t.length >= 2)
        .map((t) => (t === "футболka" ? "футболка" : t)),
    ),
  ];
}

export function getModelStatus() {
  return { status, detail: statusDetail, modelId: MODEL_ID };
}

export function setStatusListener(fn) {
  onStatus = fn;
  if (fn) fn(status, statusDetail);
}

function setStatus(next, detail = "") {
  status = next;
  statusDetail = detail;
  try {
    onStatus?.(status, statusDetail);
  } catch {
    /* ignore UI errors */
  }
}

// ── IndexedDB: persist lexicon embeddings across visits ──────────

function idbOpen() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("no indexedDB"));
      return;
    }
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("idb open failed"));
  });
}

/**
 * @param {string} key
 * @returns {Promise<any>}
 */
async function idbGet(key) {
  try {
    const db = await idbOpen();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return undefined;
  }
}

/**
 * @param {string} key
 * @param {any} value
 */
async function idbSet(key, value) {
  try {
    const db = await idbOpen();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(value, key);
      tx.oncomplete = () => resolve(null);
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    console.warn("[browser-synonyms] idb write failed:", err);
  }
}

/**
 * @returns {Promise<boolean>} true if bank restored into bankTerms/bankVecs
 */
async function loadBankFromIdb() {
  const raw = await idbGet(BANK_KEY);
  if (!raw?.terms?.length || !raw?.vecs?.length) return false;
  if (raw.terms.length !== raw.vecs.length) return false;
  bankTerms = raw.terms;
  bankVecs = raw.vecs.map((arr) =>
    arr instanceof Float32Array ? arr : Float32Array.from(arr),
  );
  return bankVecs.length > 0 && bankVecs[0]?.length > 0;
}

async function saveBankToIdb() {
  // Store as plain arrays for structured clone reliability
  await idbSet(BANK_KEY, {
    modelId: MODEL_ID,
    dtype: MODEL_DTYPE,
    version: BANK_CACHE_VERSION,
    terms: bankTerms,
    vecs: bankVecs.map((v) => Array.from(v)),
    savedAt: Date.now(),
  });
}

/**
 * Cosine similarity for Float32Array vectors.
 * @param {Float32Array|number[]} a
 * @param {Float32Array|number[]} b
 */
function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * Mean-pool last hidden state → unit-ish vector (model often L2-normalizes).
 * @param {any} output
 * @returns {Float32Array}
 */
function meanPool(output) {
  // transformers.js feature-extraction returns Tensor or nested arrays
  const data = output?.data ?? output;
  if (data instanceof Float32Array) {
    // already pooled if dims=[1, hidden]
    return data;
  }
  // nested: [1, seq, dim] or [seq, dim]
  let arr = data;
  if (Array.isArray(arr) && Array.isArray(arr[0]) && Array.isArray(arr[0][0])) {
    arr = arr[0];
  }
  if (Array.isArray(arr) && typeof arr[0] === "number") {
    return Float32Array.from(arr);
  }
  if (Array.isArray(arr) && Array.isArray(arr[0])) {
    const seq = arr;
    const dim = seq[0].length;
    const out = new Float32Array(dim);
    for (const row of seq) {
      for (let i = 0; i < dim; i++) out[i] += row[i];
    }
    const inv = 1 / seq.length;
    for (let i = 0; i < dim; i++) out[i] *= inv;
    return out;
  }
  // Tensor-like with .tolist()
  if (typeof output?.tolist === "function") {
    return meanPool(output.tolist());
  }
  throw new Error("Unexpected embedding shape");
}

async function embedOne(text) {
  const out = await extractor(text, {
    pooling: "mean",
    normalize: true,
  });
  if (out?.data instanceof Float32Array) return out.data;
  if (out?.data) return Float32Array.from(out.data);
  return meanPool(out);
}

/**
 * Start model download after the page is fully loaded + idle.
 */
export function scheduleBrowserModelLoad() {
  if (status !== "idle") return;

  const start = () => {
    loadBrowserModel().catch((err) => {
      console.warn("[browser-synonyms] load failed:", err);
      setStatus("error", err?.message || "load failed");
    });
  };

  const afterLoad = () => {
    if ("requestIdleCallback" in window) {
      requestIdleCallback(() => setTimeout(start, 400), { timeout: 5000 });
    } else {
      setTimeout(start, 1500);
    }
  };

  if (document.readyState === "complete") afterLoad();
  else window.addEventListener("load", afterLoad, { once: true });
}

/**
 * Load Transformers.js + model + lexicon embeddings.
 * Weights use the browser Cache API; lexicon vectors are stored in IndexedDB
 * so revisits skip the expensive re-embed pass (what felt like “re-download”).
 */
export async function loadBrowserModel() {
  if (status === "ready" && extractor) return true;
  if (status === "loading") {
    // wait until ready/error
    await new Promise((resolve) => {
      const prev = onStatus;
      setStatusListener((s) => {
        prev?.(s, statusDetail);
        if (s === "ready" || s === "error") {
          setStatusListener(prev);
          resolve(null);
        }
      });
    });
    return status === "ready";
  }

  setStatus("loading", "загрузка…");
  let sawNetworkProgress = false;
  let lastProgressAt = 0;

  try {
    // Restore synonym bank first (instant on 2nd+ visit)
    const bankCached = await loadBankFromIdb();
    if (bankCached) {
      setStatus("loading", "из кэша…");
    }

    const mod = await import(
      /* @vite-ignore */
      "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.1/+esm"
    );
    const { pipeline, env } = mod;
    // Same-origin Cache API for HF model files + WASM
    env.allowLocalModels = false;
    env.allowRemoteModels = true;
    env.useBrowserCache = true;
    if ("useWasmCache" in env) env.useWasmCache = true;

    setStatus("loading", bankCached ? "модель из кэша…" : "модель MiniLM…");
    extractor = await pipeline("feature-extraction", MODEL_ID, {
      dtype: MODEL_DTYPE,
      device: "wasm",
      progress_callback: (p) => {
        // Cache hits still emit initiate/progress briefly — only show % on real transfer
        if (p?.status === "progress" && p.total > 0) {
          const pct = Math.round((p.loaded / p.total) * 100);
          // Heuristic: sustained progress updates ≈ network download
          const now = Date.now();
          if (p.loaded < p.total && (now - lastProgressAt > 80 || pct < 95)) {
            if (p.total > 50_000) sawNetworkProgress = true;
          }
          lastProgressAt = now;
          if (sawNetworkProgress) {
            setStatus("loading", `${pct}%`);
          } else {
            setStatus("loading", "из кэша…");
          }
        } else if (p?.status === "done" || p?.status === "ready") {
          // no-op; final status set below
        } else if (
          (p?.status === "download" || p?.status === "initiate") &&
          !sawNetworkProgress
        ) {
          setStatus("loading", bankCached ? "из кэша…" : "загрузка…");
        }
      },
    });

    if (!bankCached || bankVecs.length === 0) {
      setStatus("loading", "строю индекс…");
      bankTerms = normalizeLexicon(LEXICON);
      bankVecs = [];
      const chunk = 16;
      for (let i = 0; i < bankTerms.length; i += chunk) {
        const slice = bankTerms.slice(i, i + chunk);
        const vecs = await Promise.all(slice.map((t) => embedOne(t)));
        bankVecs.push(...vecs);
        if (i % 64 === 0) {
          setStatus(
            "loading",
            `эмбеддинги ${Math.min(i + chunk, bankTerms.length)}/${bankTerms.length}`,
          );
          await new Promise((r) => setTimeout(r, 0));
        }
      }
      await saveBankToIdb();
    }

    try {
      localStorage.setItem("synonym-model-ready", "1");
    } catch {
      /* ignore */
    }

    setStatus(
      "ready",
      sawNetworkProgress ? "скачано · on-device" : "кэш · on-device",
    );
    return true;
  } catch (err) {
    extractor = null;
    // keep bankVecs if we had them from IDB — still useless without extractor
    bankVecs = [];
    bankTerms = [];
    setStatus("error", err?.message || "failed");
    return false;
  }
}

/**
 * Expand query terms using nearest neighbours in the domain lexicon.
 * @param {string[]} terms
 * @returns {Promise<Record<string, string[]> | null>}
 */
export async function expandTermsViaBrowserModel(terms) {
  if (!terms?.length) return null;
  if (status !== "ready" || !extractor || !bankVecs.length) {
    // try once if idle (user searched before idle load finished)
    if (status === "idle" || status === "error") {
      const ok = await loadBrowserModel();
      if (!ok) return null;
    } else if (status === "loading") {
      const ok = await loadBrowserModel();
      if (!ok) return null;
    } else {
      return null;
    }
  }

  const cacheKey = terms.map((t) => t.toLowerCase()).join("\0");
  if (expandCache.has(cacheKey)) return expandCache.get(cacheKey);

  /** @type {Record<string, string[]>} */
  const map = {};
  for (const term of terms) {
    const t = String(term).toLowerCase().replace(/ё/g, "е").trim();
    try {
      const q = await embedOne(t);
      /** @type {{ term: string, score: number }[]} */
      const scored = [];
      for (let i = 0; i < bankTerms.length; i++) {
        const s = cosine(q, bankVecs[i]);
        if (s >= SIM_THRESHOLD) scored.push({ term: bankTerms[i], score: s });
      }
      scored.sort((a, b) => b.score - a.score);
      const variants = [
        t,
        ...scored.slice(0, TOP_K).map((x) => x.term),
      ];
      map[term] = [...new Set(variants.filter((v) => v && v.length >= 2))];
    } catch (err) {
      console.warn("[browser-synonyms] expand failed for", term, err);
      map[term] = [t];
    }
  }

  if (expandCache.size > 80) {
    const first = expandCache.keys().next().value;
    expandCache.delete(first);
  }
  expandCache.set(cacheKey, map);
  return map;
}

export function isBrowserModelReady() {
  return status === "ready" && Boolean(extractor);
}
