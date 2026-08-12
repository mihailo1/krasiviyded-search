#!/usr/bin/env node
/**
 * Upload local data/images/*.jpg that still use /api/media to Vercel Blob,
 * update data/index.json imageUrl, and put index.json to Blob.
 *
 * Usage:
 *   node src/scripts/upload-images-to-blob.js
 *   node src/scripts/upload-images-to-blob.js --limit 50
 *   node src/scripts/upload-images-to-blob.js --dry-run
 *
 * Hobby free: Advanced ops = put/list/copy (2k/mo). Each image = 1 put.
 */
import fs from "node:fs";
import path from "node:path";
import { put } from "@vercel/blob";
import { config } from "../lib/config.js";
import { buildSearchText } from "../lib/store.js";

function parseArgs(argv) {
  const args = { limit: 0, dryRun: false, delayMs: 50 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--limit") args.limit = Number(argv[++i]) || 0;
    else if (a.startsWith("--limit=")) args.limit = Number(a.split("=")[1]) || 0;
    else if (a === "--delay") args.delayMs = Number(argv[++i]) || 50;
  }
  return args;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!config.blobToken) {
    throw new Error("Set BLOB_READ_WRITE_TOKEN in .env");
  }

  const raw = fs.readFileSync(config.indexPath, "utf8");
  const index = JSON.parse(raw);
  const photos = index.photos || [];

  const todo = photos.filter(
    (p) => !p.imageUrl || String(p.imageUrl).includes("/api/media"),
  );
  const slice = args.limit > 0 ? todo.slice(0, args.limit) : todo;

  console.log("Total photos:", photos.length);
  console.log("Need upload:", todo.length);
  console.log("This run:", slice.length, args.dryRun ? "(dry-run)" : "");
  console.log("Already blob:", photos.length - todo.length);

  let ok = 0;
  let fail = 0;
  let skippedNoFile = 0;

  for (let i = 0; i < slice.length; i++) {
    const p = slice[i];
    const n = i + 1;
    const local =
      p.localPath && fs.existsSync(p.localPath)
        ? p.localPath
        : path.join(config.imagesDir, `${p.id}.jpg`);

    if (!fs.existsSync(local)) {
      console.log(`[${n}/${slice.length}] ${p.id} skip — no local file`);
      skippedNoFile += 1;
      continue;
    }

    if (args.dryRun) {
      console.log(`[${n}/${slice.length}] ${p.id} dry-run ${fs.statSync(local).size}b`);
      ok += 1;
      continue;
    }

    try {
      const buf = fs.readFileSync(local);
      const blob = await put(`krasiviyded-search/images/${p.id}.jpg`, buf, {
        access: "public",
        token: config.blobToken,
        contentType: "image/jpeg",
        addRandomSuffix: false,
        allowOverwrite: true,
      });
      p.imageUrl = blob.url;
      p.searchText = buildSearchText(p);
      ok += 1;
      if (n % 10 === 0 || n === slice.length) {
        // checkpoint index every 10
        index.updatedAt = new Date().toISOString();
        fs.writeFileSync(config.indexPath, JSON.stringify(index, null, 2), "utf8");
      }
      process.stdout.write(
        `\r[${n}/${slice.length}] ok=${ok} fail=${fail} ${p.id}          `,
      );
      await sleep(args.delayMs);
    } catch (err) {
      fail += 1;
      console.log(
        `\n[${n}/${slice.length}] ${p.id} FAIL: ${err.message?.slice(0, 200)}`,
      );
      // Quota / hard fail — stop to avoid hammering
      if (/403|429|quota|limit|Too Many|payment|billing/i.test(String(err.message))) {
        console.log("Stopping early (likely Blob quota / rate limit).");
        break;
      }
    }
  }

  console.log("\n========== Done ==========");
  console.log({ ok, fail, skippedNoFile, remainingNeed: todo.length - ok });

  if (!args.dryRun) {
    index.updatedAt = new Date().toISOString();
    for (const p of index.photos) {
      if (!p.searchText) p.searchText = buildSearchText(p);
    }
    fs.writeFileSync(config.indexPath, JSON.stringify(index, null, 2), "utf8");
    console.log("Saved local index.json");

    try {
      const body = fs.readFileSync(config.indexPath);
      const blob = await put("krasiviyded-search/index.json", body, {
        access: "public",
        token: config.blobToken,
        contentType: "application/json",
        addRandomSuffix: false,
        allowOverwrite: true,
      });
      console.log("Uploaded index.json →", blob.url);
    } catch (err) {
      console.warn("index.json blob put failed:", err.message);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
