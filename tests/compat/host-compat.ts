/**
 * Host support matrix validator for the R08 `compat` gate.
 *
 * Parses documented version pins from `docs/upstream-matrix.md`, evaluates SemVer ranges
 * (including prerelease tags like `0.4.1-alpha.1` and tilde/caret/comparator ranges), and refuses
 * unsupported host DSH / Cordis / Node / platform combinations with structured `ConductableErrorV1`
 * errors (`code: 'UNSUPPORTED'`).
 */
import { conductableError, fail, ok, type ResultV1 } from '../../packages/api-v1/src/common/index.js'

export interface ParsedSemVer {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly (number | string)[]
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

export function parseSemVer(raw: string): ParsedSemVer | null {
  const match = SEMVER_RE.exec(raw.trim())
  if (!match) return null
  const pre = match[4]
    ? match[4].split('.').map(id => (/^\d+$/.test(id) ? Number(id) : id))
    : []
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: pre,
  }
}

export function compareSemVer(a: ParsedSemVer, b: ParsedSemVer): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch

  const aPre = a.prerelease
  const bPre = b.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1

  const len = Math.max(aPre.length, bPre.length)
  for (let i = 0; i < len; i += 1) {
    const ai = aPre[i]
    const bi = bPre[i]
    if (ai === undefined) return -1
    if (bi === undefined) return 1
    if (ai === bi) continue
    if (typeof ai === 'number' && typeof bi === 'number') return ai - bi
    if (typeof ai === 'number') return -1
    if (typeof bi === 'number') return 1
    return ai < bi ? -1 : 1
  }
  return 0
}

function satisfiesComparator(ver: ParsedSemVer, comparator: string): boolean {
  const trimmed = comparator.trim()
  if (trimmed.startsWith('~')) {
    const base = parseSemVer(trimmed.slice(1))
    if (!base) return false
    const upper: ParsedSemVer = { major: base.major, minor: base.minor + 1, patch: 0, prerelease: [] }
    return compareSemVer(ver, base) >= 0 && compareSemVer(ver, upper) < 0
  }
  if (trimmed.startsWith('^')) {
    const base = parseSemVer(trimmed.slice(1))
    if (!base) return false
    const upper: ParsedSemVer = base.major > 0
      ? { major: base.major + 1, minor: 0, patch: 0, prerelease: [] }
      : base.minor > 0
        ? { major: 0, minor: base.minor + 1, patch: 0, prerelease: [] }
        : { major: 0, minor: 0, patch: base.patch + 1, prerelease: [] }
    return compareSemVer(ver, base) >= 0 && compareSemVer(ver, upper) < 0
  }
  const ops: ReadonlyArray<readonly [string, (cmp: number) => boolean]> = [
    ['>=', c => c >= 0],
    ['<=', c => c <= 0],
    ['>', c => c > 0],
    ['<', c => c < 0],
    ['=', c => c === 0],
  ]
  for (const [prefix, check] of ops) {
    if (trimmed.startsWith(prefix)) {
      const base = parseSemVer(trimmed.slice(prefix.length))
      return base !== null && check(compareSemVer(ver, base))
    }
  }
  const exact = parseSemVer(trimmed)
  return exact !== null && compareSemVer(ver, exact) === 0
}

/** Returns true when `version` satisfies all whitespace-separated comparators in `range`. */
export function satisfiesHostRange(version: string, range: string): boolean {
  const ver = parseSemVer(version)
  if (!ver) return false
  const parts = range.trim().split(/\s+/).filter(Boolean)
  return parts.length > 0 && parts.every(part => satisfiesComparator(ver, part))
}

export interface DocumentedHostMatrix {
  readonly dshVersion: string
  readonly dshRange: string
  readonly cordisVersion: string
  readonly cordisPeerRange: string
  readonly nodeVersion: string
  readonly pnpmVersion: string
  readonly desktopPlatform: string
}

/** Extracts the pinned host versions from `docs/upstream-matrix.md`. */
export function parseUpstreamMatrixDoc(markdown: string): DocumentedHostMatrix {
  const dshRow = /\|\s*DSH Desktop\s*\|\s*([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?),\s*([^,|]+)/.exec(markdown)
  const dshRangeRow = /\|\s*conductable `engines\.dsh`\s*\|\s*`([^`]+)`/.exec(markdown)
  const cordisRow = /\|\s*`@deepseek-ai\/cordis`\s*\|\s*([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\s*\([^)]*\);\s*peer range `([^`]+)`/.exec(markdown)
  const runtimeRow = /\|\s*DSH bundled runtime\s*\|\s*node\s+([0-9]+\.[0-9]+\.[0-9]+),\s*pnpm\s+([0-9]+\.[0-9]+\.[0-9]+)/.exec(markdown)

  if (!dshRow?.[1] || !dshRow[2] || !dshRangeRow?.[1] || !cordisRow?.[1] || !cordisRow[2] || !runtimeRow?.[1] || !runtimeRow[2]) {
    throw new Error('docs/upstream-matrix.md is missing one or more required pinned host rows')
  }

  return {
    dshVersion: dshRow[1].trim(),
    desktopPlatform: dshRow[2].trim(),
    dshRange: dshRangeRow[1].trim(),
    cordisVersion: cordisRow[1].trim(),
    cordisPeerRange: cordisRow[2].trim(),
    nodeVersion: runtimeRow[1].trim(),
    pnpmVersion: runtimeRow[2].trim(),
  }
}

export interface HostCompatibilityInput {
  readonly dshVersion: string
  readonly cordisVersion: string
  readonly nodeVersion: string
  readonly platform: string
  readonly requirements: {
    readonly dshRange: string
    readonly cordisPeerRange: string
    readonly nodeRange: string
    readonly supportedPlatforms: readonly string[]
  }
}

/**
 * Evaluates a runtime host against package manifest requirements.
 * Refuses unsupported or unparseable host versions with a structured `ConductableErrorV1` (`UNSUPPORTED`).
 */
export function checkHostCompatibility(
  input: HostCompatibilityInput,
): ResultV1<{ readonly compatible: true }> {
  const { requirements } = input

  if (!satisfiesHostRange(input.dshVersion, requirements.dshRange)) {
    return fail(
      conductableError(
        'UNSUPPORTED',
        `Unsupported DSH host version ${input.dshVersion}; requires ${requirements.dshRange}`,
        { component: 'dsh', actual: input.dshVersion, required: requirements.dshRange },
      ),
    )
  }

  if (!satisfiesHostRange(input.cordisVersion, requirements.cordisPeerRange)) {
    return fail(
      conductableError(
        'UNSUPPORTED',
        `Unsupported @deepseek-ai/cordis version ${input.cordisVersion}; requires ${requirements.cordisPeerRange}`,
        { component: '@deepseek-ai/cordis', actual: input.cordisVersion, required: requirements.cordisPeerRange },
      ),
    )
  }

  if (!satisfiesHostRange(input.nodeVersion, requirements.nodeRange)) {
    return fail(
      conductableError(
        'UNSUPPORTED',
        `Unsupported Node.js version ${input.nodeVersion}; requires ${requirements.nodeRange}`,
        { component: 'node', actual: input.nodeVersion, required: requirements.nodeRange },
      ),
    )
  }

  if (!requirements.supportedPlatforms.includes(input.platform)) {
    return fail(
      conductableError(
        'UNSUPPORTED',
        `Unsupported host platform ${input.platform}; supported: ${requirements.supportedPlatforms.join(', ')}`,
        { component: 'platform', actual: input.platform, required: requirements.supportedPlatforms },
      ),
    )
  }

  return ok({ compatible: true })
}
