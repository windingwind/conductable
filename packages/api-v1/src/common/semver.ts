/**
 * Minimal zero-dependency semver comparator for API range negotiation (spec p.16, T-L1-01).
 * Supports space-separated AND comparators (`^`, `>=`, `<=`, `>`, `<`, `=`, exact `X.Y.Z`).
 */

interface SemVer {
  readonly major: number
  readonly minor: number
  readonly patch: number
}

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/

function parseSemVer(version: string): SemVer | null {
  const m = SEMVER_RE.exec(version.trim())
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) }
}

function cmpSemVer(a: SemVer, b: SemVer): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  return a.patch - b.patch
}

function caretUpperBound(base: SemVer): SemVer {
  if (base.major > 0) return { major: base.major + 1, minor: 0, patch: 0 }
  if (base.minor > 0) return { major: 0, minor: base.minor + 1, patch: 0 }
  return { major: 0, minor: 0, patch: base.patch + 1 }
}

const PREFIX_OPS: ReadonlyArray<readonly [string, (cmp: number) => boolean]> = [
  ['>=', c => c >= 0],
  ['<=', c => c <= 0],
  ['>', c => c > 0],
  ['<', c => c < 0],
  ['=', c => c === 0],
]

function satisfiesComparator(ver: SemVer, comparator: string): boolean {
  const trimmed = comparator.trim()
  if (trimmed.startsWith('^')) {
    const base = parseSemVer(trimmed.slice(1))
    return base !== null && cmpSemVer(ver, base) >= 0 && cmpSemVer(ver, caretUpperBound(base)) < 0
  }
  for (const [prefix, check] of PREFIX_OPS) {
    if (trimmed.startsWith(prefix)) {
      const base = parseSemVer(trimmed.slice(prefix.length))
      return base !== null && check(cmpSemVer(ver, base))
    }
  }
  const exact = parseSemVer(trimmed)
  return exact !== null && cmpSemVer(ver, exact) === 0
}

/** Returns true when `version` (`MAJOR.MINOR.PATCH`) satisfies all comparators in `range`. */
export function satisfiesApiRange(version: string, range: string): boolean {
  const ver = parseSemVer(version)
  if (!ver) return false
  const parts = range.trim().split(/\s+/).filter(Boolean)
  return parts.length > 0 && parts.every(part => satisfiesComparator(ver, part))
}
