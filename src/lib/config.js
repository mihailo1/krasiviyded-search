import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "../..");

dotenv.config({ path: path.join(root, ".env") });

function bool(v, fallback = false) {
  if (v == null || v === "") return fallback;
  return ["1", "true", "yes", "on"].includes(String(v).toLowerCase());
}

function int(v, fallback) {
  const n = Number.parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) ? n : fallback;
}

/** @type {"ollama" | "gemini" | "xai"} */
function resolveVisionProvider() {
  const raw = (process.env.VISION_PROVIDER || "ollama").toLowerCase().trim();
  if (raw === "gemini" || raw === "xai" || raw === "ollama") return raw;
  return "ollama";
}

const visionProvider = resolveVisionProvider();

export const config = {
  root,
  channelUsername: (process.env.CHANNEL_USERNAME || "krasiviyded").replace(
    /^@/,
    "",
  ),
  apiId: process.env.API_ID ? Number(process.env.API_ID) : null,
  apiHash: process.env.API_HASH || "",
  stringSession: process.env.STRING_SESSION || "",
  sessionPath: process.env.SESSION_PATH
    ? path.resolve(root, process.env.SESSION_PATH)
    : path.join(root, "data", "user.session"),

  visionProvider,

  // Local Ollama (default — free, no cloud quota)
  ollamaHost: (process.env.OLLAMA_HOST || "http://127.0.0.1:11434").replace(
    /\/$/,
    "",
  ),
  ollamaVisionModel:
    process.env.OLLAMA_VISION_MODEL ||
    process.env.OLLAMA_MODEL ||
    "qwen3-vl:8b",
  ollamaTextModel:
    process.env.OLLAMA_TEXT_MODEL ||
    process.env.OLLAMA_VISION_MODEL ||
    process.env.OLLAMA_MODEL ||
    "qwen3-vl:8b",

  // Google Gemini (optional free tier / paid)
  geminiApiKey: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "",
  geminiModel: process.env.GEMINI_MODEL || "gemini-2.5-flash",
  geminiTextModel:
    process.env.GEMINI_TEXT_MODEL ||
    process.env.GEMINI_MODEL ||
    "gemini-2.5-flash",

  // Optional paid SpaceXAI / xAI
  xaiApiKey: process.env.XAI_API_KEY || "",
  visionModel: process.env.XAI_VISION_MODEL || "grok-4.5",
  textModel: process.env.XAI_TEXT_MODEL || "grok-4.5",

  blobToken: process.env.BLOB_READ_WRITE_TOKEN || "",
  /**
   * Blob advanced ops (put/list) are scarce on Hobby (2k/mo).
   * Defaults: keep images local during long index runs; mirror index rarely.
   * - BLOB_UPLOAD_IMAGES=true  → put each jpg (1 advanced/photo)
   * - BLOB_INDEX_EVERY_N=0    → never put index.json during run
   * - BLOB_INDEX_EVERY_N=50   → put index every 50 saves
   * - BLOB_INDEX_EVERY_N=1    → put every photo (expensive)
   */
  blobUploadImages: bool(process.env.BLOB_UPLOAD_IMAGES, false),
  blobIndexEveryN: Math.max(0, int(process.env.BLOB_INDEX_EVERY_N, 0)),
  indexPath: process.env.INDEX_PATH
    ? path.resolve(root, process.env.INDEX_PATH)
    : path.join(root, "data", "index.json"),
  imagesDir: process.env.IMAGES_DIR
    ? path.resolve(root, process.env.IMAGES_DIR)
    : path.join(root, "data", "images"),
  indexLimit: int(process.env.INDEX_LIMIT, 0),
  skipExisting: bool(process.env.INDEX_SKIP_EXISTING, true),
  visionConcurrency: Math.max(1, int(process.env.VISION_CONCURRENCY, 1)),
  searchDefaultLimit: int(process.env.SEARCH_DEFAULT_LIMIT, 48),
  isVercel: Boolean(process.env.VERCEL),
};

/** Active vision model name for logs */
export function visionModelLabel() {
  if (config.visionProvider === "ollama") return config.ollamaVisionModel;
  if (config.visionProvider === "gemini") return config.geminiModel;
  return config.visionModel;
}

export function assertUserApi() {
  if (!config.apiId || !config.apiHash) {
    throw new Error("Set API_ID and API_HASH (https://my.telegram.org/apps)");
  }
  return { apiId: config.apiId, apiHash: config.apiHash };
}

export function assertVisionKey() {
  if (config.visionProvider === "ollama") {
    if (!config.ollamaHost) {
      throw new Error("Set OLLAMA_HOST (default http://127.0.0.1:11434)");
    }
    return config.ollamaHost;
  }
  if (config.visionProvider === "gemini") {
    if (!config.geminiApiKey) {
      throw new Error(
        "Set GEMINI_API_KEY (https://aistudio.google.com/apikey)",
      );
    }
    return config.geminiApiKey;
  }
  if (!config.xaiApiKey) {
    throw new Error("Set XAI_API_KEY for VISION_PROVIDER=xai");
  }
  return config.xaiApiKey;
}

export function hasSearchExpansion() {
  if (config.visionProvider === "ollama") return Boolean(config.ollamaHost);
  if (config.visionProvider === "gemini") return Boolean(config.geminiApiKey);
  return Boolean(config.xaiApiKey);
}

/**
 * Server-side LLM synonym expand is useful only when the model is reachable
 * from this process. On Vercel, localhost Ollama is the serverless box — skip.
 */
export function canServerLlmExpand() {
  if (!hasSearchExpansion()) return false;
  if (config.visionProvider === "ollama") {
    const host = config.ollamaHost || "";
    if (
      config.isVercel &&
      /127\.0\.0\.1|localhost|\[::1\]/i.test(host)
    ) {
      return false;
    }
  }
  return true;
}
