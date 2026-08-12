/**
 * GET /api/media?id=123_0 — serve locally stored image (dev / no Blob).
 * Production should use Vercel Blob URLs written into the index.
 */
import fs from "node:fs";
import path from "node:path";
import { config } from "../src/lib/config.js";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).end("Method not allowed");
  }

  const id = String(req.query?.id || "").replace(/[^0-9_a-zA-Z-]/g, "");
  if (!id) return res.status(400).end("Missing id");

  const candidates = [
    path.join(config.imagesDir, `${id}.jpg`),
    path.join(config.imagesDir, `${id}.jpeg`),
    path.join(config.imagesDir, `${id}.png`),
  ];

  const file = candidates.find((p) => fs.existsSync(p));
  if (!file) {
    return res.status(404).end("Not found");
  }

  const ext = path.extname(file).toLowerCase();
  const type =
    ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";

  res.setHeader("Content-Type", type);
  res.setHeader("Cache-Control", "public, max-age=86400, immutable");
  const buf = fs.readFileSync(file);
  return res.status(200).send(buf);
}
