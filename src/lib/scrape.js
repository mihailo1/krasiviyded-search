/**
 * Walk channel history and yield every photo (including album parts).
 *
 * Note: Telegram `file_reference` expires after ~1–2h. Do not rely on photo
 * objects kept in memory from a long-ago history scan — re-fetch the message
 * before download when you get FILE_REFERENCE_EXPIRED.
 */
import { Api } from "telegram";

/**
 * @typedef {object} ScrapedPhoto
 * @property {number} messageId
 * @property {number} photoIndex
 * @property {string} id
 * @property {string|null} mediaGroupId
 * @property {string} messageLink
 * @property {string} caption
 * @property {number} date
 * @property {string} channel - username without @
 * @property {import('telegram').Api.Message} [message] - may go stale
 * @property {import('telegram').Api.TypePhoto|null} [photo] - may go stale
 */

/**
 * @param {import('telegram').TelegramClient} client
 * @param {object} opts
 * @param {string} opts.channel
 * @param {number} [opts.limit=0] max messages with media to collect (0=all)
 * @param {(info: { scanned: number, photos: number }) => void} [opts.onProgress]
 * @returns {Promise<ScrapedPhoto[]>}
 */
export async function listChannelPhotos(client, opts) {
  const channel = opts.channel.replace(/^@/, "");
  const entity = await client.getEntity(channel);
  const username = entity.username || channel;
  const limit = opts.limit || 0;

  /** @type {ScrapedPhoto[]} */
  const out = [];
  let scanned = 0;

  for await (const message of client.iterMessages(entity, {})) {
    if (!message) continue;
    scanned += 1;

    const photos = extractPhotosFromMessage(message);
    if (!photos.length) {
      if (opts.onProgress && scanned % 50 === 0) {
        opts.onProgress({ scanned, photos: out.length });
      }
      continue;
    }

    const mediaGroupId = message.groupedId
      ? String(message.groupedId)
      : null;
    const messageLink = entity.username
      ? `https://t.me/${username}/${message.id}`
      : `https://t.me/c/${String(entity.id).replace(/^-100/, "")}/${message.id}`;

    photos.forEach((photo, photoIndex) => {
      out.push({
        messageId: message.id,
        photoIndex,
        id: `${message.id}_${photoIndex}`,
        mediaGroupId,
        messageLink,
        caption: message.message || "",
        date: message.date || 0,
        channel,
        // Keep lightweight refs only; download always refreshes message
        message: undefined,
        photo: photo || null,
      });
    });

    if (opts.onProgress) {
      opts.onProgress({ scanned, photos: out.length });
    }

    // limit counts photo entries when set
    if (limit > 0 && out.length >= limit) break;
  }

  return out;
}

/**
 * Re-fetch a channel message so file_reference is fresh.
 * @param {import('telegram').TelegramClient} client
 * @param {string} channel
 * @param {number} messageId
 */
export async function fetchFreshMessage(client, channel, messageId) {
  const entity = await client.getEntity(channel.replace(/^@/, ""));
  const messages = await client.getMessages(entity, { ids: [messageId] });
  const msg = Array.isArray(messages) ? messages[0] : messages;
  if (!msg || !msg.id) {
    throw new Error(`Message ${messageId} not found in @${channel}`);
  }
  return msg;
}

/**
 * Download best available bytes for a scraped photo.
 * Always re-fetches the message first (avoids FILE_REFERENCE_EXPIRED after long runs).
 * @param {import('telegram').TelegramClient} client
 * @param {ScrapedPhoto} item
 * @param {{ maxAttempts?: number }} [opts]
 * @returns {Promise<Buffer|null>}
 */
export async function downloadScrapedPhoto(client, item, opts = {}) {
  const maxAttempts = opts.maxAttempts ?? 4;
  const channel = (item.channel || "krasiviyded").replace(/^@/, "");
  let lastErr;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      // Fresh message every attempt — file_reference expires ~1–2h
      const message = await fetchFreshMessage(client, channel, item.messageId);
      const photos = extractPhotosFromMessage(message);
      const photo = photos[item.photoIndex] ?? photos[0] ?? null;

      // Do NOT pass thumb: -1 — GramJS returns empty buffer (0 bytes).
      // downloadMedia(message) / downloadMedia(photo) already picks full size.
      let buf;
      if (photo) {
        buf = await client.downloadMedia(photo, {});
      } else {
        buf = await client.downloadMedia(message, {});
      }
      // Fallback: try message if photo path returned empty
      if ((!buf || (Buffer.isBuffer(buf) && buf.length < 100)) && message) {
        buf = await client.downloadMedia(message, {});
      }

      const out = toBuffer(buf);
      if (out && out.length >= 100) return out;

      lastErr = new Error("empty buffer after download");
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || err);
      const retryable =
        /FILE_REFERENCE|EXPIRED|FLOOD|TIMEOUT|DISCONNECT|CONNECTION|RESET|ECONN|ENOTFOUND|ETIMEDOUT|Not connected|TIMEOUT/i.test(
          msg,
        );
      console.warn(
        `  download ${item.id} attempt ${attempt}/${maxAttempts}: ${msg.slice(0, 120)}`,
      );

      if (!retryable && attempt >= 2) break;

      // FLOOD_WAIT_N
      const flood = msg.match(/FLOOD_WAIT_(\d+)/i);
      const waitMs = flood
        ? (Number(flood[1]) + 1) * 1000
        : Math.min(30_000, 1500 * 2 ** (attempt - 1));

      // Reconnect if connection died
      if (/DISCONNECT|Not connected|CONNECTION|RESET/i.test(msg)) {
        try {
          if (!client.connected) await client.connect();
        } catch {
          /* ignore */
        }
      }

      await sleep(waitMs);
    }
  }

  console.warn(
    `Download failed ${item.id}:`,
    lastErr?.message || lastErr || "unknown",
  );
  return null;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * @param {import('telegram').Api.Message} message
 * @returns {import('telegram').Api.TypePhoto[]}
 */
function extractPhotosFromMessage(message) {
  /** @type {import('telegram').Api.TypePhoto[]} */
  const photos = [];

  if (message.photo) {
    photos.push(message.photo);
    return photos;
  }

  const media = message.media;
  if (!media) return photos;

  // MessageMediaPhoto
  if (media.className === "MessageMediaPhoto" && media.photo) {
    photos.push(media.photo);
    return photos;
  }

  // MessageMediaDocument that is an image
  if (media.className === "MessageMediaDocument" && media.document) {
    const doc = media.document;
    const isImage =
      doc.mimeType?.startsWith("image/") ||
      (doc.attributes || []).some(
        (a) => a.className === "DocumentAttributeImageSize",
      );
    if (isImage) {
      // treat document as downloadable media via message
      photos.push(/** @type {any} */ (null));
    }
  }

  // WebPage preview photo (rare for this channel)
  if (media.className === "MessageMediaWebPage" && media.webpage?.photo) {
    photos.push(media.webpage.photo);
  }

  return photos;
}

function toBuffer(buf) {
  if (!buf) return null;
  if (Buffer.isBuffer(buf)) return buf;
  if (buf instanceof Uint8Array) return Buffer.from(buf);
  return null;
}

// re-export Api for callers that need it
export { Api };
