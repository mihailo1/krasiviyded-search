#!/usr/bin/env node
import { config } from "../lib/config.js";

const keys = [
  ["CHANNEL_USERNAME", config.channelUsername],
  ["API_ID", config.apiId ? "***" : "(empty)"],
  ["API_HASH", config.apiHash ? "***" : "(empty)"],
  ["STRING_SESSION", config.stringSession ? "***" : "(empty)"],
  ["SESSION_PATH", config.sessionPath],
  ["VISION_PROVIDER", config.visionProvider],
  ["OLLAMA_HOST", config.ollamaHost],
  ["OLLAMA_VISION_MODEL", config.ollamaVisionModel],
  ["OLLAMA_TEXT_MODEL", config.ollamaTextModel],
  ["GEMINI_API_KEY", config.geminiApiKey ? "***" : "(empty)"],
  ["GEMINI_MODEL", config.geminiModel],
  ["XAI_API_KEY", config.xaiApiKey ? "***" : "(empty)"],
  ["BLOB_READ_WRITE_TOKEN", config.blobToken ? "***" : "(empty)"],
  ["INDEX_PATH", config.indexPath],
];

for (const [k, v] of keys) {
  console.log(`${k}=${v}`);
}
