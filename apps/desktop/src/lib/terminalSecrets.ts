/// Shapes that are a credential on sight: providers' own prefixes, a JWT, and
/// the value after a name that says it is one (`API_KEY=…`, `token: …`).
// shortcut: known shapes only, so an unprefixed random key shows; add a shape when one is met.
const SHAPES = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\b(?:lin_api|glpat|npm|pypi|sq0atp|shpat)[_-][A-Za-z0-9_-]{16,}/g,
];
const NAMED = /\b[A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY)[A-Za-z0-9_]*\s*[=:]\s*["']?([^\s"']{6,})/gi;

/// The column ranges of `line` that Hide secrets covers, `[from, to)`, merged.
/// Columns are UTF-16 indexes, which is what a terminal row's text gives back
/// for everything but wide characters.
export function hideSecrets(line: string): [number, number][] {
  const found: [number, number][] = [];
  for (const re of SHAPES) {
    for (const m of line.matchAll(re)) found.push([m.index!, m.index! + m[0].length]);
  }
  for (const m of line.matchAll(NAMED)) {
    const value = m[1];
    const at = m.index! + m[0].length - value.length;
    found.push([at, at + value.length]);
  }
  found.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const r of found) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([...r]);
  }
  return merged;
}
