/**
 * GET /api/search?q=парк,скамейка&limit=48
 * GET /api/search?q=куртка&expand=llm          — server Ollama (local dev)
 * POST /api/search  { q, limit, expandMap }    — client-provided synonyms
 */
import { canServerLlmExpand } from "../src/lib/config.js";
import { searchPhotos } from "../src/lib/search.js";

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  try {
    let q = "";
    let limit;
    // Default: offline RU↔EN expand (fast). Ollama only if expand=llm
    let expand = true;
    let llmExpand = false;
    let dedupe = true;
    /** @type {Record<string, string[]> | null} */
    let expandMap = null;
    let phase = "hard";

    if (req.method === "GET") {
      q = String(req.query?.q || req.query?.query || "");
      limit = req.query?.limit ? Number(req.query.limit) : undefined;
      const ex = String(req.query?.expand ?? "1").toLowerCase();
      if (ex === "0" || ex === "false" || ex === "off") expand = false;
      if (ex === "llm" || ex === "full" || ex === "2" || ex === "smart") {
        llmExpand = true;
        phase = "smart";
      }
      const dd = String(req.query?.dedupe ?? "1").toLowerCase();
      if (dd === "0" || dd === "false" || dd === "off") dedupe = false;
    } else if (req.method === "POST") {
      const body =
        typeof req.body === "string"
          ? JSON.parse(req.body || "{}")
          : req.body || {};
      q = String(body.q || body.query || "");
      limit = body.limit != null ? Number(body.limit) : undefined;
      if (body.expand === false) expand = false;
      if (body.expand === "llm" || body.llmExpand === true) {
        llmExpand = true;
        phase = "smart";
      }
      if (body.expandMap && typeof body.expandMap === "object") {
        expandMap = body.expandMap;
        phase = "smart";
        llmExpand = false;
      }
      if (body.phase === "smart") phase = "smart";
      if (body.dedupe === false) dedupe = false;
    } else {
      return res.status(405).json({ error: "Method not allowed" });
    }

    if (!q.trim()) {
      return res.status(400).json({
        error: "Missing query. Use ?q=парк or ?q=парк,скамейка",
      });
    }

    // On Vercel + localhost Ollama: skip slow hang, return offline as smart=false
    if (llmExpand && !canServerLlmExpand() && !expandMap) {
      const t0 = Date.now();
      const result = await searchPhotos({
        query: q,
        limit: Number.isFinite(limit) ? limit : undefined,
        expand: true,
        llmExpand: false,
        phase: "hard",
        dedupe,
      });
      result.ms = Date.now() - t0;
      result.phase = "hard";
      result.smartSkipped = true;
      result.smartAvailable = false;
      res.setHeader("Cache-Control", "s-maxage=30, stale-while-revalidate=120");
      return res.status(200).json(result);
    }

    const t0 = Date.now();
    const result = await searchPhotos({
      query: q,
      limit: Number.isFinite(limit) ? limit : undefined,
      expand,
      llmExpand,
      expandMap,
      phase,
      dedupe,
    });
    result.ms = Date.now() - t0;

    // Don't cache smart/llm responses aggressively (synonyms vary)
    if (phase === "smart" || expandMap || llmExpand) {
      res.setHeader("Cache-Control", "no-store");
    } else {
      res.setHeader("Cache-Control", "s-maxage=30, stale-while-revalidate=120");
    }
    return res.status(200).json(result);
  } catch (err) {
    console.error("search error", err);
    return res.status(500).json({
      error: err.message || "Search failed",
    });
  }
}
