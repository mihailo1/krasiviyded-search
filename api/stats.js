/**
 * GET /api/stats — index size / last update
 */
import { loadIndex } from "../src/lib/store.js";

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const index = await loadIndex();
    return res.status(200).json({
      channel: index.channel,
      updatedAt: index.updatedAt,
      photos: index.photos?.length || 0,
      version: index.version,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
