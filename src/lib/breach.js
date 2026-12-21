/**
 * Offline breach dictionary helpers.
 *
 * SubVault never contacts a breach service: the user imports a local list and
 * every comparison happens on this device. Accepted line formats:
 *   - a 40-hex SHA-1 hash (case-insensitive), optionally followed by `:count`
 *     or `,count` (HIBP "hash:count" export) — the count is ignored;
 *   - any other non-comment line is treated as a plaintext password candidate
 *     and hashed locally by the caller.
 * Lines starting with `#`, `//` and blank lines are skipped.
 */

export const BREACH_DICT_MAX = 200000;
export const BREACH_PLAINTEXT_MAX = 20000;
const SHA1_RE = /^[a-f0-9]{40}$/i;

export function isSha1Hex(value) {
  return SHA1_RE.test(String(value || '').trim());
}

/**
 * Parse a dictionary file into SHA-1 hash candidates and plaintext candidates.
 * @param {string} text
 * @returns {{ hashes: string[], plaintexts: string[], skipped: number }}
 */
export function parseBreachDictionary(text) {
  const hashes = [];
  const plaintexts = [];
  let skipped = 0;
  const seen = new Set();
  const lines = String(text ?? '').split(/\r?\n/);
  for (const rawLine of lines) {
    if (hashes.length + plaintexts.length >= BREACH_DICT_MAX) {
      skipped += 1;
      break;
    }
    const line = rawLine.replace(/^\uFEFF/, '').trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    // "hash:count" / "hash,count" / quoted csv "hash",count
    const match = line.match(/^"?([a-f0-9]{40})"?(?:\s*[:,]\s*(\d+))?\s*$/i);
    if (match) {
      const hash = match[1].toUpperCase();
      if (!seen.has(hash)) {
        seen.add(hash);
        hashes.push(hash);
      }
      continue;
    }
    if (plaintexts.length >= BREACH_PLAINTEXT_MAX) {
      skipped += 1;
      continue;
    }
    if (!seen.has('p:' + line)) {
      seen.add('p:' + line);
      plaintexts.push(line);
    }
  }
  return { hashes, plaintexts, skipped };
}
