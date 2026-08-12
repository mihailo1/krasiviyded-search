#!/usr/bin/env node
/**
 * CLI search:
 *   npm run search:cli -- "парк, скамейка"
 *   npm run search:cli -- --no-expand "куртка"
 */
import { searchPhotos } from "../lib/search.js";

const argv = process.argv.slice(2);
const expand = !argv.includes("--no-expand");
const query = argv.filter((a) => a !== "--no-expand").join(" ").trim();
if (!query) {
  console.error('Usage: npm run search:cli -- "парк, скамейка"');
  console.error("       npm run search:cli -- --no-expand куртка");
  process.exit(1);
}

const result = await searchPhotos({ query, limit: 20, expand });
console.log(
  JSON.stringify(
    {
      terms: result.terms,
      expanded: result.expanded,
      total: result.total,
      indexSize: result.indexSize,
      results: result.results.map((r) => ({
        id: r.id,
        score: r.score,
        matched: r.matched,
        link: r.messageLink,
        clothing: r.clothing?.slice(0, 80),
        description: r.description?.slice(0, 120),
      })),
    },
    null,
    2,
  ),
);
