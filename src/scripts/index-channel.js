#!/usr/bin/env node
/**
 * Index all photos from @krasiviyded (or CHANNEL_USERNAME):
 * scrape → download → vision describe → local/Blob store.
 * Each entry keeps messageLink (https://t.me/channel/id).
 *
 * Resume-safe: skips ids already in index. Re-run anytime.
 *
 * Usage:
 *   npm run index
 *   npm run index -- --limit 20
 *   npm run index -- --dry-run --limit 5
 *   npm run index -- --force          # re-describe existing
 */
import { config, visionModelLabel } from "../lib/config.js";
import { disconnectUserClient, getUserClient } from "../lib/userClient.js";
import { listChannelPhotos, downloadScrapedPhoto } from "../lib/scrape.js";
import { describeImage } from "../lib/vision.js";
import {
  loadIndex,
  saveIndex,
  storeImage,
  upsertPhoto,
  emptyIndex,
  flushIndexToBlob,
} from "../lib/store.js";

// Fresh reindex after schema change: backup old index and start empty,
// then skip-existing is ON for crash-resume mid-run.
// Usage: npm run index -- --fresh

function parseArgs(argv) {
  const args = {
    limit: config.indexLimit,
    dryRun: false,
    force: false,
    fresh: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--force") args.force = true;
    else if (a === "--fresh") args.fresh = true;
    else if (a === "--limit") args.limit = Number(argv[++i]) || 0;
    else if (a.startsWith("--limit=")) {
      args.limit = Number(a.split("=")[1]) || 0;
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  console.log("Channel:", config.channelUsername);
  console.log("Provider:", config.visionProvider, visionModelLabel());
  if (config.visionProvider === "ollama") {
    console.log("Ollama host:", config.ollamaHost);
  }
  console.log("Limit:", args.limit || "ALL photos in channel");
  console.log("Dry run:", args.dryRun);
  console.log("Force re-index:", args.force);
  console.log("Fresh (backup + empty):", args.fresh);
  console.log(
    "Skip existing:",
    config.skipExisting && !args.force && !args.fresh,
  );
  console.log(
    "Blob images:",
    config.blobToken && config.blobUploadImages
      ? "ON (costs Advanced ops)"
      : "OFF → local data/images only",
  );
  console.log(
    "Blob index.json:",
    config.blobToken && config.blobIndexEveryN > 0
      ? `every ${config.blobIndexEveryN} saves`
      : "OFF during run (local only)",
  );

  const client = await getUserClient({ interactive: true });
  let index;

  if (args.fresh) {
    index = await backupAndResetIndex();
  } else {
    index = await loadIndex();
    if (!index.photos) index = emptyIndex();
  }

  const existing = new Set(index.photos.map((p) => p.id));
  console.log("Existing index size:", existing.size);

  try {
    console.log("Scanning channel history…");
    const photos = await listChannelPhotos(client, {
      channel: config.channelUsername,
      limit: args.limit,
      onProgress: ({ scanned, photos: n }) => {
        if (scanned % 200 === 0 || n % 100 === 0) {
          process.stdout.write(`\r  scan: messages=${scanned} photos=${n}   `);
        }
      },
    });
    process.stdout.write("\n");
    console.log(`Found ${photos.length} photo(s) to consider.`);

    // --force: re-describe all. Otherwise skip ids already in index
    // (including after --fresh wipe + crash resume).
    const skipExisting = !args.force;

    const todo = photos.filter(
      (p) => !skipExisting || !existing.has(p.id),
    );
    console.log(
      `To process: ${todo.length} (skip ${photos.length - todo.length} already indexed)`,
    );

    let done = 0;
    let skipped = photos.length - todo.length;
    let failed = 0;
    const started = Date.now();
    /** @type {string[]} */
    const failedIds = [];

    const total = todo.length;
    console.log(
      `\n▶ Indexing ${total} photos · provider=${config.visionProvider} ${visionModelLabel()}\n`,
    );

    for (let i = 0; i < todo.length; i++) {
      const item = todo[i];
      const n = i + 1;
      const elapsed = (Date.now() - started) / 1000;
      const rate = done > 0 ? elapsed / done : 0;
      const remain = total - done;
      const eta = rate > 0 ? formatDuration(rate * remain) : "?";
      const pct = ((done / total) * 100).toFixed(1);
      const bar = progressBar(done, total, 24);
      const secPer = rate > 0 ? rate.toFixed(1) : "?";

      console.log(
        `\n${bar} ${pct}%  [${n}/${total}]  ok=${done} fail=${failed}  ${secPer}s/фото  ETA ${eta}`,
      );
      console.log(`  → ${item.id}  ${item.messageLink}`);

      if (args.dryRun) {
        console.log("  dry-run");
        done += 1;
        continue;
      }

      const tPhoto = Date.now();
      // Ensure MTProto still up before each download (long runs)
      try {
        if (!client.connected) {
          console.log("  reconnecting Telegram…");
          await client.connect();
        }
      } catch (err) {
        console.log("  ✗ reconnect:", err.message);
      }

      const buf = await downloadScrapedPhoto(client, item);
      if (!buf || buf.length < 100) {
        console.log("  ✗ download empty (will retry on next full run)");
        failed += 1;
        failedIds.push(item.id);
        // Brief pause so a bad streak does not hammer the DC
        await sleep(500);
        continue;
      }

      let vision;
      try {
        vision = await describeWithRetries(buf, "image/jpeg");
      } catch (err) {
        console.log("  ✗ vision:", err.message);
        failed += 1;
        failedIds.push(item.id);
        await sleep(2000);
        continue;
      }

      const { localPath, imageUrl, contentHash } = await storeImage(
        buf,
        item.id,
        "jpg",
      );

      /** @type {import('../lib/store.js').PhotoEntry} */
      const entry = {
        id: item.id,
        messageId: item.messageId,
        photoIndex: item.photoIndex,
        mediaGroupId: item.mediaGroupId,
        messageLink: item.messageLink,
        caption: item.caption,
        date: item.date,
        imageUrl: imageUrl || null,
        localPath,
        contentHash: contentHash || undefined,
        clothing: vision.clothing || "",
        gait_pose: vision.gait_pose || "",
        environment: vision.environment || "",
        description: vision.description || "",
        tags: vision.tags || [],
        visionProvider: config.visionProvider,
        visionModel: visionModelLabel(),
        indexedAt: new Date().toISOString(),
      };

      upsertPhoto(index, entry);
      existing.add(item.id);
      done += 1;
      const took = ((Date.now() - tPhoto) / 1000).toFixed(1);
      const preview = (
        vision.clothing ||
        vision.environment ||
        vision.description ||
        ""
      )
        .slice(0, 70)
        .replace(/\n/g, " ");
      console.log(
        `  ✓ ${took}s  tags=${vision.tags.length}  index=${index.photos.length}  "${preview}…"`,
      );

      // Checkpoint every photo
      await saveIndex(index);
    }

    await saveIndex(index);
    // Optional one-shot Blob mirror at end only if explicitly enabled
    if (
      config.blobToken &&
      process.env.BLOB_FLUSH_INDEX_ON_DONE === "true"
    ) {
      try {
        await flushIndexToBlob(index);
      } catch (err) {
        console.warn("Blob flush failed:", err.message);
      }
    }
    console.log("\n========== Done ==========");
    console.log({
      indexedThisRun: done,
      skippedAlreadyInIndex: skipped,
      failed,
      totalInIndex: index.photos.length,
      channelPhotosSeen: photos.length,
      indexPath: config.indexPath,
      failedIds: failedIds.slice(0, 50),
    });
    if (failedIds.length) {
      console.log(
        "Re-run `npm run index` to retry failures (successful ids are skipped).",
      );
    }
  } finally {
    await disconnectUserClient(client);
  }
}

/**
 * @param {Buffer} buf
 * @param {string} mime
 */
async function describeWithRetries(buf, mime, maxAttempts = 6) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await describeImage(buf, mime);
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || err);
      const retryable =
        /429|RESOURCE_EXHAUSTED|rate|quota|503|500|timeout|ECONNRESET|fetch failed/i.test(
          msg,
        );
      if (!retryable || attempt === maxAttempts) throw err;
      const wait = Math.min(120_000, 2000 * 2 ** (attempt - 1));
      console.log(`\n  retry ${attempt}/${maxAttempts} in ${wait / 1000}s (${msg.slice(0, 80)})`);
      await sleep(wait);
    }
  }
  throw lastErr;
}

function formatDuration(sec) {
  if (!Number.isFinite(sec) || sec < 0) return "?";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m${String(s).padStart(2, "0")}s`;
  return `${s}s`;
}

/** ASCII progress bar */
function progressBar(done, total, width = 24) {
  if (!total) return `[${" ".repeat(width)}]`;
  const filled = Math.min(width, Math.round((done / total) * width));
  return `[${"█".repeat(filled)}${"░".repeat(width - filled)}]`;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Backup current index.json then return empty index (for schema reindex).
 * @returns {Promise<import('../lib/store.js').PhotoIndex>}
 */
async function backupAndResetIndex() {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const idxPath = config.indexPath;
  if (fs.existsSync(idxPath)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backup = path.join(
      path.dirname(idxPath),
      `index.json.gemini-backup-${stamp}`,
    );
    // Prefer stable name if user asked for index.json.gemini-backup
    const preferred = path.join(path.dirname(idxPath), "index.json.gemini-backup");
    const dest = fs.existsSync(preferred) ? backup : preferred;
    fs.copyFileSync(idxPath, dest);
    console.log("Backed up index →", dest);
  }
  const empty = emptyIndex();
  empty.version = "2";
  await saveIndex(empty);
  console.log("Started fresh empty index at", idxPath);
  return empty;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
