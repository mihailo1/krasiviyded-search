/**
 * Match user query against photo index.
 * Comma-separated terms = AND (all must match via expanded synonyms).
 *
 * Fast path: offline synonym expand (~50ms).
 * Smart path: LLM / custom expandMap (optional second phase).
 */
import { expandSearchTerms } from "./vision.js";
import { loadIndex } from "./store.js";
import { canServerLlmExpand, config } from "./config.js";
import { dedupeScored } from "./dedupe.js";

/**
 * @param {string} query
 * @returns {string[]}
 */
export function parseQueryTerms(query) {
  // URL form may leave "+" as literal (not space) after some proxies
  return String(query || "")
    .replace(/\+/g, " ")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * @param {object} opts
 * @param {string} opts.query
 * @param {number} [opts.limit]
 * @param {boolean} [opts.expand=true] offline RU↔EN synonyms (fast)
 * @param {boolean} [opts.llmExpand=false] call Ollama/Gemini (slow)
 * @param {Record<string, string[]>} [opts.expandMap] precomputed synonyms (browser Ollama)
 * @param {'hard'|'smart'} [opts.phase]
 * @param {boolean} [opts.dedupe=true] drop exact/near-duplicate photos
 * @returns {Promise<object>}
 */
export async function searchPhotos(opts) {
  const query = String(opts.query || "").trim();
  const limit = opts.limit ?? config.searchDefaultLimit;
  const expand = opts.expand !== false;
  const llmExpand = opts.llmExpand === true;
  const dedupe = opts.dedupe !== false;
  /** @type {Record<string, string[]> | null} */
  const expandMap =
    opts.expandMap && typeof opts.expandMap === "object" ? opts.expandMap : null;
  const phase =
    opts.phase ||
    (llmExpand || expandMap ? "smart" : "hard");

  const index = await loadIndex();
  const terms = parseQueryTerms(query);

  if (!terms.length) {
    return {
      terms: [],
      expanded: {},
      results: [],
      total: 0,
      indexSize: index.photos.length,
      phase: "hard",
      expandSource: "none",
      smartAvailable: canServerLlmExpand(),
    };
  }

  let expandSource = "literal";
  let expanded;
  if (expandMap) {
    expanded = await expandSearchTerms(terms, { expandMap });
    expandSource = "custom";
  } else if (expand && llmExpand) {
    expanded = await expandSearchTerms(terms, { llm: true });
    expandSource = canServerLlmExpand() ? "llm" : "offline";
  } else if (expand) {
    expanded = await expandSearchTerms(terms, { llm: false });
    expandSource = "offline";
  } else {
    expanded = Object.fromEntries(terms.map((t) => [t, [t.toLowerCase()]]));
    expandSource = "literal";
  }

  /** @type {{ entry: import('./store.js').PhotoEntry, score: number, matched: string[] }[]} */
  const scored = [];

  for (const entry of index.photos) {
    // searchText is precomputed at index time
    const hay = entry.searchText || buildHay(entry);
    const matched = [];
    let score = 0;
    let ok = true;

    for (const term of terms) {
      const variants = expanded[term] || [term];
      let best = 0;
      let hitVariant = null;
      for (const v of variants) {
        if (!v || v.length < 2) continue;
        // includes is enough; full countOccurrences was ~O(n·variants) extra work
        if (hay.includes(v)) {
          const weight = 1 + Math.min(v.length, 24) / 24;
          if (weight > best) {
            best = weight;
            hitVariant = v;
          }
        }
      }
      if (best === 0) {
        ok = false;
        break;
      }
      score += best;
      if (hitVariant) matched.push(hitVariant);
    }

    if (ok) scored.push({ entry, score, matched });
  }

  scored.sort((a, b) => b.score - a.score || b.entry.date - a.entry.date);

  const { kept, removed: duplicatesRemoved } = dedupeScored(scored, {
    enabled: dedupe,
  });

  // Slim payload for grid (lightbox still has clothing / tags)
  const results = kept.slice(0, limit).map(({ entry, score, matched }) => ({
    id: entry.id,
    messageId: entry.messageId,
    photoIndex: entry.photoIndex,
    messageLink: entry.messageLink,
    imageUrl: entry.imageUrl || null,
    clothing: (entry.clothing || "").slice(0, 180),
    gait_pose: (entry.gait_pose || "").slice(0, 120),
    environment: (entry.environment || "").slice(0, 120),
    description: (
      entry.description ||
      [entry.clothing, entry.gait_pose, entry.environment]
        .filter(Boolean)
        .join("\n\n")
    ).slice(0, 280),
    tags: entry.tags?.slice(0, 16) || [],
    caption: entry.caption || "",
    date: entry.date,
    score: Math.round(score * 100) / 100,
    matched,
  }));

  return {
    terms,
    expanded,
    results,
    total: kept.length,
    totalBeforeDedupe: scored.length,
    duplicatesRemoved,
    indexSize: index.photos.length,
    phase,
    expandSource,
    smartAvailable: canServerLlmExpand(),
    dedupe,
  };
}

function buildHay(entry) {
  return [
    entry.clothing,
    entry.gait_pose,
    entry.environment,
    entry.description,
    entry.caption,
    ...(entry.tags || []),
    entry.mood,
    entry.text_in_image,
    ...(entry.objects || []),
    ...(entry.places || []),
    ...(entry.activities || []),
    ...(entry.people || []),
    ...(entry.colors || []),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}


