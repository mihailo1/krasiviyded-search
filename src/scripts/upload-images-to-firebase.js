#!/usr/bin/env node
/**
 * Upload local images (still on /api/media) to Firebase Storage — free Spark tier.
 * Does not use Vercel Blob Advanced ops (except optional 1× index.json put at end).
 *
 * Setup:
 *  1. https://console.firebase.google.com → Create project (or existing)
 *  2. Build → Storage → Get started → start in test mode, then deploy rules below
 *  3. Project settings → Service accounts → Generate new private key → save as
 *     firebase-service-account.json in project root (gitignored)
 *  4. .env:
 *       FIREBASE_STORAGE_BUCKET=your-id.appspot.com
 *       FIREBASE_SERVICE_ACCOUNT_PATH=./firebase-service-account.json
 *
 *  storage.rules (public read for images):
 *    rules_version = '2';
 *    service firebase.storage {
 *      match /b/{bucket}/o {
 *        match /krasiviyded-search/{allPaths=**} {
 *          allow read: if true;
 *          allow write: if false;
 *        }
 *      }
 *    }
 *
 * Usage:
 *   npm run firebase:upload
 *   npm run firebase:upload -- --limit 20
 *   npm run firebase:upload -- --dry-run
 */
import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import { config } from "../lib/config.js";
import { buildSearchText } from "../lib/store.js";
import {
  hasFirebaseStorage,
  putFirebasePublic,
  firebaseImagePath,
  firebaseObjectExists,
  firebasePublicUrl,
} from "../lib/firebaseStorage.js";

dotenv.config({ path: path.join(config.root, ".env") });

function parseArgs(argv) {
  const args = { limit: 0, dryRun: false, delayMs: 30, skipExisting: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--limit") args.limit = Number(argv[++i]) || 0;
    else if (a.startsWith("--limit=")) args.limit = Number(a.split("=")[1]) || 0;
    else if (a === "--delay") args.delayMs = Number(argv[++i]) || 30;
    else if (a === "--force") args.skipExisting = false;
  }
  return args;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function needsUpload(p) {
  const u = String(p.imageUrl || "");
  // Already on Firebase / GCS public
  if (u.includes("firebasestorage.googleapis.com")) return false;
  if (u.includes("storage.googleapis.com") && u.includes("firebasestorage.app"))
    return false;
  if (u.includes("storage.googleapis.com") && u.includes("appspot.com"))
    return false;
  // Local media or broken/suspended Vercel Blob → re-upload to Firebase
  if (!u || u.includes("/api/media")) return true;
  if (u.includes("blob.vercel-storage.com")) return true;
  return true;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (!hasFirebaseStorage()) {
    console.error(`
Firebase Storage not configured.

1) console.firebase.google.com → create/open project
2) Build → Storage → Get started
3) Project settings → Service accounts → Generate new private key
   Save as: firebase-service-account.json  (project root)
4) Add to .env:

   FIREBASE_STORAGE_BUCKET=YOUR_PROJECT_ID.appspot.com
   FIREBASE_SERVICE_ACCOUNT_PATH=./firebase-service-account.json

5) Storage → Rules (public read for our folder):

   rules_version = '2';
   service firebase.storage {
     match /b/{bucket}/o {
       match /krasiviyded-search/{allPaths=**} {
         allow read: if true;
         allow write: if false;
       }
     }
   }

Then: npm run firebase:upload
`);
    process.exit(1);
  }

  console.log("Bucket:", process.env.FIREBASE_STORAGE_BUCKET);

  const index = JSON.parse(fs.readFileSync(config.indexPath, "utf8"));
  const photos = index.photos || [];
  const todo = photos.filter(needsUpload);
  const slice = args.limit > 0 ? todo.slice(0, args.limit) : todo;

  console.log("Total:", photos.length, "need upload:", todo.length, "this run:", slice.length);
  if (args.dryRun) console.log("(dry-run)");

  let ok = 0;
  let fail = 0;
  let skipped = 0;

  for (let i = 0; i < slice.length; i++) {
    const p = slice[i];
    const n = i + 1;
    const local =
      p.localPath && fs.existsSync(p.localPath)
        ? p.localPath
        : path.join(config.imagesDir, `${p.id}.jpg`);

    if (!fs.existsSync(local)) {
      console.log(`\n[${n}/${slice.length}] ${p.id} no local file`);
      fail += 1;
      continue;
    }

    const objectPath = firebaseImagePath(p.id, "jpg");

    if (args.dryRun) {
      ok += 1;
      process.stdout.write(`\r[${n}/${slice.length}] dry ${p.id}   `);
      continue;
    }

    try {
      if (args.skipExisting && (await firebaseObjectExists(objectPath))) {
        p.imageUrl = firebasePublicUrl(objectPath);
        try {
          // prefer GCS public URL if already public
          p.imageUrl = `https://storage.googleapis.com/${process.env.FIREBASE_STORAGE_BUCKET}/${objectPath}`;
        } catch {
          /* keep firebase URL */
        }
        skipped += 1;
        ok += 1;
      } else {
        const buf = fs.readFileSync(local);
        p.imageUrl = await putFirebasePublic(objectPath, buf, "image/jpeg");
        ok += 1;
      }
      p.searchText = buildSearchText(p);

      if (n % 25 === 0 || n === slice.length) {
        index.updatedAt = new Date().toISOString();
        fs.writeFileSync(config.indexPath, JSON.stringify(index, null, 2), "utf8");
      }

      process.stdout.write(
        `\r[${n}/${slice.length}] ok=${ok} skip=${skipped} fail=${fail} ${p.id}    `,
      );
      await sleep(args.delayMs);
    } catch (err) {
      fail += 1;
      console.log(`\n[${n}/${slice.length}] ${p.id} FAIL: ${err.message?.slice(0, 250)}`);
    }
  }

  console.log("\n========== Done ==========");
  console.log({ ok, skipped, fail });

  if (!args.dryRun) {
    index.updatedAt = new Date().toISOString();
    fs.writeFileSync(config.indexPath, JSON.stringify(index, null, 2), "utf8");
    console.log("Saved", config.indexPath);

    // Optional: 1 advanced op so Vercel prod reads updated URLs from Blob index
    if (config.blobToken) {
      try {
        const { put } = await import("@vercel/blob");
        const body = fs.readFileSync(config.indexPath);
        const blob = await put("krasiviyded-search/index.json", body, {
          access: "public",
          token: config.blobToken,
          contentType: "application/json",
          addRandomSuffix: false,
          allowOverwrite: true,
        });
        console.log("index.json → Vercel Blob", blob.url, "(1 Advanced op)");
      } catch (err) {
        console.warn("Blob index put failed — redeploy with local index:", err.message);
      }
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
