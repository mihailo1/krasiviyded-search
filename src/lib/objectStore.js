/**
 * Public object storage for production images.
 * Prefer Cloudflare R2 (S3 API) — free tier, no Vercel Blob Advanced ops.
 *
 * Env:
 *   S3_ENDPOINT=https://<accountid>.r2.cloudflarestorage.com
 *   S3_REGION=auto
 *   S3_ACCESS_KEY_ID=...
 *   S3_SECRET_ACCESS_KEY=...
 *   S3_BUCKET=dedushki
 *   S3_PUBLIC_BASE_URL=https://pub-xxxxx.r2.dev   (or custom domain)
 */
import { S3Client, PutObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { config } from "./config.js";

let _client = null;

export function hasObjectStore() {
  return Boolean(
    process.env.S3_ENDPOINT &&
      process.env.S3_ACCESS_KEY_ID &&
      process.env.S3_SECRET_ACCESS_KEY &&
      process.env.S3_BUCKET &&
      process.env.S3_PUBLIC_BASE_URL,
  );
}

function client() {
  if (_client) return _client;
  if (!hasObjectStore()) {
    throw new Error(
      "Object store not configured. Set S3_ENDPOINT, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_BUCKET, S3_PUBLIC_BASE_URL",
    );
  }
  _client = new S3Client({
    region: process.env.S3_REGION || "auto",
    endpoint: process.env.S3_ENDPOINT.replace(/\/$/, ""),
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
    },
    forcePathStyle: true, // works with R2 + most S3-compatible
  });
  return _client;
}

function publicUrl(key) {
  const base = process.env.S3_PUBLIC_BASE_URL.replace(/\/$/, "");
  return `${base}/${key.replace(/^\//, "")}`;
}

/**
 * @param {string} key e.g. krasiviyded-search/images/123_0.jpg
 * @param {Buffer} body
 * @param {string} contentType
 * @returns {Promise<string>} public URL
 */
export async function putPublicObject(key, body, contentType = "image/jpeg") {
  const Bucket = process.env.S3_BUCKET;
  await client().send(
    new PutObjectCommand({
      Bucket,
      Key: key,
      Body: body,
      ContentType: contentType,
      // R2 public access is via bucket public URL / custom domain, not ACL
    }),
  );
  return publicUrl(key);
}

/**
 * @param {string} key
 * @returns {Promise<boolean>}
 */
export async function objectExists(key) {
  try {
    await client().send(
      new HeadObjectCommand({
        Bucket: process.env.S3_BUCKET,
        Key: key,
      }),
    );
    return true;
  } catch {
    return false;
  }
}

export function imageObjectKey(id, ext = "jpg") {
  return `krasiviyded-search/images/${id}.${ext}`;
}

// silence unused import when tree-shaken in edge
void config;
