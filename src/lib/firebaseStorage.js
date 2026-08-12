/**
 * Firebase Storage helper (Admin SDK).
 *
 * Env:
 *   FIREBASE_SERVICE_ACCOUNT_PATH=./firebase-service-account.json
 *   FIREBASE_SERVICE_ACCOUNT='{"type":"service_account",...}'
 *   FIREBASE_STORAGE_BUCKET=project-id.appspot.com | project-id.firebasestorage.app
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { config } from "./config.js";

let _app = null;
let _bucket = null;

function loadAdmin() {
  // CJS default export under ESM
  return import("firebase-admin").then((m) => m.default || m);
}

export function hasFirebaseStorage() {
  const bucket = process.env.FIREBASE_STORAGE_BUCKET;
  if (!bucket) return false;
  if (process.env.FIREBASE_SERVICE_ACCOUNT) return true;
  if (process.env.FIREBASE_SERVICE_ACCOUNT_PATH) {
    const p = path.resolve(config.root, process.env.FIREBASE_SERVICE_ACCOUNT_PATH);
    return fs.existsSync(p);
  }
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    return fs.existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS);
  }
  return false;
}

function loadServiceAccountJson() {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    return JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  }
  if (process.env.FIREBASE_SERVICE_ACCOUNT_PATH) {
    const p = path.resolve(config.root, process.env.FIREBASE_SERVICE_ACCOUNT_PATH);
    return JSON.parse(fs.readFileSync(p, "utf8"));
  }
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    return JSON.parse(
      fs.readFileSync(process.env.GOOGLE_APPLICATION_CREDENTIALS, "utf8"),
    );
  }
  throw new Error("No Firebase service account configured");
}

async function getBucket() {
  if (_bucket) return _bucket;

  const admin = await loadAdmin();
  if (!_app) {
    const sa = loadServiceAccountJson();
    const storageBucket = process.env.FIREBASE_STORAGE_BUCKET;
    if (admin.apps?.length) {
      _app = admin.app();
    } else {
      _app = admin.initializeApp({
        credential: admin.credential.cert(sa),
        storageBucket,
      });
    }
  }

  _bucket = _app.storage().bucket(process.env.FIREBASE_STORAGE_BUCKET);
  return _bucket;
}

export function firebaseImagePath(id, ext = "jpg") {
  return `krasiviyded-search/images/${id}.${ext}`;
}

export function firebasePublicUrl(objectPath) {
  const bucket = process.env.FIREBASE_STORAGE_BUCKET;
  const encoded = encodeURIComponent(objectPath);
  return `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/${encoded}?alt=media`;
}

/**
 * Upload buffer and return a publicly readable URL.
 */
export async function putFirebasePublic(objectPath, body, contentType = "image/jpeg") {
  const bucket = await getBucket();
  const file = bucket.file(objectPath);
  await file.save(body, {
    resumable: false,
    metadata: {
      contentType,
      cacheControl: "public, max-age=31536000, immutable",
    },
    validation: false,
  });

  // Try ACL public URL first (works if bucket allows ACLs)
  try {
    await file.makePublic();
    return `https://storage.googleapis.com/${bucket.name}/${objectPath}`;
  } catch {
    // Uniform bucket-level access: Firebase download token
    try {
      const [meta] = await file.getMetadata();
      let token = meta.metadata?.firebaseStorageDownloadTokens;
      if (!token) {
        token = crypto.randomUUID();
        await file.setMetadata({
          metadata: {
            ...(meta.metadata || {}),
            firebaseStorageDownloadTokens: token,
          },
        });
      } else if (String(token).includes(",")) {
        token = String(token).split(",")[0];
      }
      return `${firebasePublicUrl(objectPath)}&token=${token}`;
    } catch {
      return firebasePublicUrl(objectPath);
    }
  }
}

export async function firebaseObjectExists(objectPath) {
  try {
    const bucket = await getBucket();
    const [exists] = await bucket.file(objectPath).exists();
    return exists;
  } catch {
    return false;
  }
}
