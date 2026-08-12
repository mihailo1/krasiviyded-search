/**
 * Photo index: local JSON + optional Vercel Blob mirror.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";

const BLOB_INDEX_PATHNAME = "krasiviyded-search/index.json";

/**
 * @typedef {object} PhotoEntry
 * @property {string} id - `${messageId}_${photoIndex}`
 * @property {number} messageId
 * @property {number} photoIndex - 0 for single; album slot
 * @property {string|null} mediaGroupId
 * @property {string} messageLink
 * @property {string} [caption]
 * @property {number} date - unix seconds
 * @property {string} [imageUrl] - public URL (Blob) or local path for dev
 * @property {string} [localPath]
 * @property {string} [contentHash] - short sha1 of image bytes (dedupe)
 * @property {string} clothing - detailed clothing (RU)
 * @property {string} gait_pose - gait / pose (RU)
 * @property {string} environment - place / scene after the person (RU)
 * @property {string} description - clothing + gait_pose + environment (joined)
 * @property {string[]} tags - bilingual RU+EN search tags
 * @property {string} indexedAt
 * @property {string} [searchText] - precomputed lowercase haystack
 * @property {string} [visionModel]
 * @property {string} [visionProvider]
 */

/**
 * @typedef {object} PhotoIndex
 * @property {string} version
 * @property {string} channel
 * @property {string} updatedAt
 * @property {PhotoEntry[]} photos
 */

/** @returns {PhotoIndex} */
export function emptyIndex() {
  return {
    version: "1",
    channel: config.channelUsername,
    updatedAt: new Date().toISOString(),
    photos: [],
  };
}

/** In-memory cache: parsing 10MB index.json every request was ~60ms+ */
let _indexCache = null;
/** @type {number} */
let _indexCacheMtime = 0;

/** @returns {Promise<PhotoIndex>} */
export async function loadIndex() {
  // On Vercel production: prefer Blob index (can update image URLs without redeploy).
  if (config.isVercel && config.blobToken) {
    try {
      const fromBlob = await loadIndexFromBlob();
      if (fromBlob?.photos?.length) {
        for (const p of fromBlob.photos) {
          if (!p.searchText) p.searchText = buildSearchText(p);
        }
        _indexCache = fromBlob;
        _indexCacheMtime = Date.now();
        return fromBlob;
      }
    } catch (err) {
      console.warn("Blob index load failed:", err.message);
    }
  }

  // Local / vercel-dev: filesystem index
  if (fs.existsSync(config.indexPath)) {
    const mtime = fs.statSync(config.indexPath).mtimeMs;
    if (_indexCache && _indexCacheMtime === mtime) {
      return _indexCache;
    }
    const raw = fs.readFileSync(config.indexPath, "utf8");
    const parsed = JSON.parse(raw);
    for (const p of parsed.photos || []) {
      if (!p.searchText) p.searchText = buildSearchText(p);
    }
    _indexCache = parsed;
    _indexCacheMtime = mtime;
    return parsed;
  }

  return emptyIndex();
}

/** @param {PhotoIndex} index */
export async function saveIndex(index) {
  index.updatedAt = new Date().toISOString();
  index.channel = config.channelUsername;

  // Ensure searchText on every entry
  for (const p of index.photos) {
    p.searchText = buildSearchText(p);
  }

  fs.mkdirSync(path.dirname(config.indexPath), { recursive: true });
  fs.writeFileSync(config.indexPath, JSON.stringify(index, null, 2), "utf8");
  _indexCache = index;
  try {
    _indexCacheMtime = fs.statSync(config.indexPath).mtimeMs;
  } catch {
    _indexCacheMtime = Date.now();
  }

  // Throttled Blob mirror (Hobby advanced ops are scarce)
  if (config.blobToken && config.blobIndexEveryN > 0) {
    _blobIndexSaveCount += 1;
    if (_blobIndexSaveCount % config.blobIndexEveryN === 0) {
      try {
        await saveIndexToBlob(index);
        console.log(
          `  ☁ index.json → Blob (every ${config.blobIndexEveryN}, #${_blobIndexSaveCount})`,
        );
      } catch (err) {
        console.warn("  ☁ Blob index put skipped:", err.message);
      }
    }
  }
}

let _blobIndexSaveCount = 0;

/** Force one index.json put (e.g. end of run). Safe no-op if no token. */
export async function flushIndexToBlob(index) {
  if (!config.blobToken) return;
  await saveIndexToBlob(index);
  console.log("  ☁ index.json → Blob (flush)");
}

export function buildSearchText(entry) {
  const parts = [
    entry.clothing,
    entry.gait_pose,
    entry.environment,
    entry.description,
    entry.caption,
    ...(entry.tags || []),
    // legacy fields if present (old Gemini rows)
    entry.mood,
    entry.text_in_image,
    ...(entry.objects || []),
    ...(entry.places || []),
    ...(entry.activities || []),
    ...(entry.people || []),
    ...(entry.colors || []),
  ];
  return parts
    .filter(Boolean)
    .join(" ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * @param {PhotoIndex} index
 * @param {PhotoEntry} entry
 */
export function upsertPhoto(index, entry) {
  entry.searchText = buildSearchText(entry);
  const i = index.photos.findIndex((p) => p.id === entry.id);
  if (i >= 0) index.photos[i] = entry;
  else index.photos.push(entry);
}

/**
 * @param {Buffer} buf
 * @param {string} id
 * @param {string} [ext="jpg"]
 */
export async function storeImage(buf, id, ext = "jpg") {
  fs.mkdirSync(config.imagesDir, { recursive: true });
  const localPath = path.join(config.imagesDir, `${id}.${ext}`);
  fs.writeFileSync(localPath, buf);
  const contentHash = crypto
    .createHash("sha1")
    .update(buf)
    .digest("hex")
    .slice(0, 16);

  // Local media URL always works with vercel dev /api/media
  let imageUrl = `/api/media?id=${encodeURIComponent(id)}`;

  // Optional: public Blob URL (costs 1 Advanced Operation per put on Hobby)
  if (config.blobToken && config.blobUploadImages) {
    try {
      const { put } = await import("@vercel/blob");
      const blob = await put(`krasiviyded-search/images/${id}.${ext}`, buf, {
        access: "public",
        token: config.blobToken,
        contentType: ext === "png" ? "image/png" : "image/jpeg",
        addRandomSuffix: false,
        allowOverwrite: true,
      });
      imageUrl = blob.url;
    } catch (err) {
      console.warn(
        `  ☁ Blob image put failed (${id}), using local:`,
        err.message,
      );
    }
  }

  return { localPath, imageUrl, contentHash };
}

async function loadIndexFromBlob() {
  const { list } = await import("@vercel/blob");
  const { blobs } = await list({
    prefix: BLOB_INDEX_PATHNAME,
    token: config.blobToken,
    limit: 10,
  });
  const hit = blobs.find((b) => b.pathname === BLOB_INDEX_PATHNAME) || blobs[0];
  if (!hit?.url) return null;
  const res = await fetch(hit.url, { cache: "no-store" });
  if (!res.ok) return null;
  return res.json();
}

/** @param {PhotoIndex} index */
async function saveIndexToBlob(index) {
  const { put } = await import("@vercel/blob");
  const body = JSON.stringify(index);
  await put(BLOB_INDEX_PATHNAME, body, {
    access: "public",
    token: config.blobToken,
    contentType: "application/json",
    addRandomSuffix: false,
    allowOverwrite: true,
  });
}
