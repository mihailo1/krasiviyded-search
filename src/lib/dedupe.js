/**
 * Dedupe search hits: exact file copies + near-identical clothing text.
 * Channel often re-posts / re-shoots same outfit with slightly different vision text.
 */

/**
 * @param {string} s
 * @returns {string[]}
 */
function significantTokens(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length > 3);
}

/**
 * Clothing-first fingerprint (outfit is the main identity for this channel).
 * @param {object} entry
 * @returns {string}
 */
export function textFingerprint(entry) {
  const clothing = significantTokens(entry.clothing).slice(0, 22);
  if (clothing.length >= 6) return clothing.join(" ");
  // fallback if clothing short
  const rest = significantTokens(
    [entry.clothing, entry.gait_pose, entry.environment, entry.description]
      .filter(Boolean)
      .join(" "),
  ).slice(0, 28);
  return rest.join(" ");
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {number} Jaccard on whitespace tokens, 0..1
 */
export function tokenJaccard(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const sa = new Set(a.split(/\s+/).filter(Boolean));
  const sb = new Set(b.split(/\s+/).filter(Boolean));
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  return inter / (sa.size + sb.size - inter);
}

/**
 * |A∩B| / min(|A|,|B|) — catches same outfit when one desc is longer.
 * @param {string} a
 * @param {string} b
 */
export function tokenContainment(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const sa = new Set(a.split(/\s+/).filter(Boolean));
  const sb = new Set(b.split(/\s+/).filter(Boolean));
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  return inter / Math.min(sa.size, sb.size);
}

/**
 * @param {string} a
 * @param {string} b
 * @param {{ jaccard?: number, containment?: number }} thr
 */
export function isNearDuplicateText(a, b, thr = {}) {
  const jMin = thr.jaccard ?? 0.42;
  const cMin = thr.containment ?? 0.55;
  return tokenJaccard(a, b) >= jMin || tokenContainment(a, b) >= cMin;
}

/**
 * Keep best-scored unique photos.
 * 1) exact contentHash (identical files)
 * 2) near-identical clothing text (same outfit, different post / framing)
 *
 * @template {{ entry: object, score: number }} T
 * @param {T[]} scored  already sorted best-first
 * @param {{ nearThreshold?: number, containmentThreshold?: number, enabled?: boolean }} [opts]
 * @returns {{ kept: T[], removed: number }}
 */
export function dedupeScored(scored, opts = {}) {
  if (opts.enabled === false) {
    return { kept: scored, removed: 0 };
  }
  const jaccard = opts.nearThreshold ?? 0.42;
  const containment = opts.containmentThreshold ?? 0.55;
  const seenHash = new Set();
  /** @type {string[]} */
  const keptFp = [];
  /** @type {T[]} */
  const kept = [];

  for (const row of scored) {
    const entry = row.entry;
    const hash = entry.contentHash || null;
    if (hash && seenHash.has(hash)) continue;

    const fp = textFingerprint(entry);
    if (fp) {
      let near = false;
      for (const prev of keptFp) {
        if (isNearDuplicateText(fp, prev, { jaccard, containment })) {
          near = true;
          break;
        }
      }
      if (near) continue;
      keptFp.push(fp);
    }

    if (hash) seenHash.add(hash);
    kept.push(row);
  }

  return { kept, removed: scored.length - kept.length };
}
