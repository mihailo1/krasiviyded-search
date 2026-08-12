#!/usr/bin/env node
/**
 * Upload local images that still use /api/media to Cloudflare R2 (or any S3).
 * Does NOT use Vercel Blob Advanced ops.
 *
 * Setup (Cloudflare dashboard, free):
 *  1. R2 → Create bucket (e.g. dedushki)
 *  2. Bucket → Settings → Public access → Allow Access → copy Public bucket URL
 *     (or Connect Domain)
 *  3. R2 → Manage R2 API Tokens → Create API token (Object Read & Write)
 *  4. Put into .env:
 *       S3_ENDPOINT=https://<ACCOUNT_ID>.r2.cloudflarestorage.com
 *       S3_REGION=auto
 *       S3_ACCESS_KEY_ID=...
 *       S3_SECRET_ACCESS_KEY=...
 *       S3_BUCKET=dedushki
 *       S3_PUBLIC_BASE_URL=https://pub-xxxx.r2.dev
 *
 * Usage:
 *   npm run r2:upload
 *   npm run r2:upload -- --limit 20
 *   npm run r2:upload -- --dry-run
 */
import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import { config } from "../lib/config.js";
import { buildSearchText } from "../lib/store.js";
import {
  hasObjectStore,
  putPublicObject,
  imageObjectKey,
  objectExists,
} from "../lib/objectStore.js";

dotenv.config({ path: path.join(config.root, ".env") });

function parseArgs(argv) {
  const args = { limit: 0, dryRun: false, delayMs: 20, skipExisting: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--limit") args.limit = Number(argv[++i]) || 0;
    else if (a.startsWith("--limit=")) args.limit = Number(a.split("=")[1]) || 0;
    else if (a === "--delay") args.delayMs = Number(argv[++i]) || 20;
    else if (a === "--force") args.skipExisting = false;
  }
  return args;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function needsUpload(p) {
  const u = String(p.imageUrl || "");
  if (!u || u.includes("/api/media")) return true;
  // already on R2 / public S3 base
  const base = (process.env.S3_PUBLIC_BASE_URL || "").replace(/\/$/, "");
  if (base && u.startsWith(base)) return false;
  // keep existing Vercel Blob URLs (already work)
  if (u.includes("blob.vercel-storage.com")) return false;
  return true;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!hasObjectStore()) {
    console.error(`
Missing R2/S3 env. Add to .env:

  S3_ENDPOINT=https://<ACCOUNT_ID>.r2.cloudflarestorage.com
  S3_REGION=auto
  S3_ACCESS_KEY_ID=...
  S3_SECRET_ACCESS_KEY=...
  S3_BUCKET=dedushki
  S3_PUBLIC_BASE_URL=https://pub-xxxxx.r2.dev

Cloudflare → R2 → free bucket + API token (Object Read & Write) + Public access.
`);
    process.exit(1);
  }

  const index = JSON.parse(fs.readFileSync(config.indexPath, "utf8"));
  const photos = index.photos || [];
  const todo = photos.filter(needsUpload);
  const slice = args.limit > 0 ? todo.slice(0, args.limit) : todo;

  console.log("Store:", process.env.S3_BUCKET, process.env.S3_PUBLIC_BASE_URL);
  console.log("Total:", photos.length, "need upload:", todo.length, "run:", slice.length);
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

    const key = imageObjectKey(p.id, "jpg");

    if (args.dryRun) {
      ok += 1;
      process.stdout.write(`\r[${n}/${slice.length}] dry ${p.id}   `);
      continue;
    }

    try {
      if (args.skipExisting && (await objectExists(key))) {
        p.imageUrl = `${process.env.S3_PUBLIC_BASE_URL.replace(/\/$/, "")}/${key}`;
        p.searchText = buildSearchText(p);
        skipped += 1;
        ok += 1;
      } else {
        const buf = fs.readFileSync(local);
        p.imageUrl = await putPublicObject(key, buf, "image/jpeg");
        p.searchText = buildSearchText(p);
        ok += 1;
      }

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
      console.log(`\n[${n}/${slice.length}] ${p.id} FAIL: ${err.message?.slice(0, 200)}`);
    }
  }

  console.log("\n========== Done ==========");
  console.log({ ok, skipped, fail });

  if (!args.dryRun) {
    index.updatedAt = new Date().toISOString();
    fs.writeFileSync(config.indexPath, JSON.stringify(index, null, 2), "utf8");
    console.log("Saved", config.indexPath);

    // Also refresh index on Vercel Blob (1 advanced op) so prod picks new URLs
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
        console.log("Prod index.json → Blob", blob.url, "(1 advanced op)");
      } catch (err) {
        console.warn("Blob index put failed (redeploy instead):", err.message);
      }
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
