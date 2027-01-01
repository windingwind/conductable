/**
 * Host support matrix validator for the R08 `compat` gate.
 *
 * Parses documented version pins from `docs/upstream-matrix.md`, evaluates SemVer 2.0 ranges
 * (with strict identifier validation and SemVer prerelease eligibility matching `semver.satisfies`),
 * and refuses unsupported host DSH / Cordis / Node / platform combinations with structured
 * `ConductableErrorV1` errors (`code: 'UNSUPPORTED'`).
 */
import { conductableError, fail, ok, type ResultV1 } from '../../packages/api-v1/src/common/index.js'

/** Parsed SemVer 2.0 components (major, minor, patch, and prerelease identifiers). */
export interface ParsedSemVer {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly (number | string)[]
}

// Strict SemVer 2.0: no leading zeros on numeric major/minor/patch or numeric prerelease identifiers.
const CORE_NUM = '(?:0|[1-9]\\d*)'
const PRE_IDENT = '(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)'
const BUILD_IDENT = '[0-9A-Za-z-]+'
const SEMVER_RE = new RegExp(
  `^v?(${CORE_NUM})\\.(${CORE_NUM})\\.(${CORE_NUM})(?:-(${PRE_IDENT}(?:\\.${PRE_IDENT})*))?(?:\\+${BUILD_IDENT}(?:\\.${BUILD_IDENT})*)?$`,
)

/** Parses a strict SemVer 2.0 version string, returning `null` for malformed inputs. */
export function parseSemVer(raw: string): ParsedSemVer | null {
  const match = SEMVER_RE.exec(raw.trim())
  if (!match) return null
  const pre = match[4]
    ? match[4].split('.').map(id => (/^(?:0|[1-9]\d*)$/.test(id) ? Number(id) : id))
    : []
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: pre,
  }
}

/** Compares two parsed SemVer 2.0 versions per SemVer precedence rules. */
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

interface ParsedComparator {
  readonly base: ParsedSemVer
  readonly test: (ver: ParsedSemVer) => boolean
}

function parseComparator(raw: string): ParsedComparator | null {
  const trimmed = raw.trim()
  if (trimmed.startsWith('~')) {
    const base = parseSemVer(trimmed.slice(1))
    if (!base) return null
    const upper: ParsedSemVer = { major: base.major, minor: base.minor + 1, patch: 0, prerelease: [0] }
    return { base, test: ver => compareSemVer(ver, base) >= 0 && compareSemVer(ver, upper) < 0 }
  }
  if (trimmed.startsWith('^')) {
    const base = parseSemVer(trimmed.slice(1))
    if (!base) return null
    const upper: ParsedSemVer = base.major > 0
      ? { major: base.major + 1, minor: 0, patch: 0, prerelease: [0] }
      : base.minor > 0
        ? { major: 0, minor: base.minor + 1, patch: 0, prerelease: [0] }
        : { major: 0, minor: 0, patch: base.patch + 1, prerelease: [0] }
    return { base, test: ver => compareSemVer(ver, base) >= 0 && compareSemVer(ver, upper) < 0 }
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
      return base !== null ? { base, test: ver => check(compareSemVer(ver, base)) } : null
    }
  }
  const exact = parseSemVer(trimmed)
  return exact !== null ? { base: exact, test: ver => compareSemVer(ver, exact) === 0 } : null
}

/**
 * Returns true when `version` satisfies all whitespace-separated comparators in `range`,
 * enforcing SemVer prerelease eligibility (a prerelease version only matches if at least one
 * comparator in the set has a prerelease tag on the exact same `[major, minor, patch]` tuple).
 */
export function satisfiesHostRange(version: string, range: string): boolean {
  const ver = parseSemVer(version)
  if (!ver) return false
  const parts = range.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return false

  const comparators: ParsedComparator[] = []
  for (const part of parts) {
    const parsed = parseComparator(part)
    if (!parsed) return false
    comparators.push(parsed)
  }

  if (!comparators.every(c => c.test(ver))) return false

  if (ver.prerelease.length > 0) {
    const allowedTuple = comparators.some(
      c =>
        c.base.prerelease.length > 0 &&
        c.base.major === ver.major &&
        c.base.minor === ver.minor &&
        c.base.patch === ver.patch,
    )
    if (!allowedTuple) return false
  }

  return true
}

/** Host version pins extracted from `docs/upstream-matrix.md`. */
export interface DocumentedHostMatrix {
  readonly dshDesktopVersion: string
  readonly dshCliVersion: string
  readonly dshRange: string
  readonly cordisVersion: string
  readonly cordisPeerRange: string
  readonly nodeVersion: string
  readonly pnpmVersion: string
  readonly desktopPlatform: string
}

/** Extracts the pinned host versions from `docs/upstream-matrix.md`. */
export function parseUpstreamMatrixDoc(markdown: string): DocumentedHostMatrix {
  const desktopRow = /\|\s*DSH Desktop\s*\|\s*([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?),\s*([^,|]+)/.exec(markdown)
  const cliRow = /\|\s*DSH CLI\s*\|\s*([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)/.exec(markdown)
  const dshRangeRow = /\|\s*conductable `engines\.dsh`\s*\|\s*`([^`]+)`/.exec(markdown)
  const cordisRow = /\|\s*`@deepseek-ai\/cordis`\s*\|\s*([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\s*\([^)]*\);\s*peer range `([^`]+)`/.exec(markdown)
  const runtimeRow = /\|\s*DSH bundled runtime\s*\|\s*node\s+([0-9]+\.[0-9]+\.[0-9]+),\s*pnpm\s+([0-9]+\.[0-9]+\.[0-9]+)/.exec(markdown)

  if (
    !desktopRow?.[1] ||
    !desktopRow[2] ||
    !cliRow?.[1] ||
    !dshRangeRow?.[1] ||
    !cordisRow?.[1] ||
    !cordisRow[2] ||
    !runtimeRow?.[1] ||
    !runtimeRow[2]
  ) {
    throw new Error('docs/upstream-matrix.md is missing one or more required pinned host rows')
  }

  return {
    dshDesktopVersion: desktopRow[1].trim(),
    desktopPlatform: desktopRow[2].trim(),
    dshCliVersion: cliRow[1].trim(),
    dshRange: dshRangeRow[1].trim(),
    cordisVersion: cordisRow[1].trim(),
    cordisPeerRange: cordisRow[2].trim(),
    nodeVersion: runtimeRow[1].trim(),
    pnpmVersion: runtimeRow[2].trim(),
  }
}

/** Runtime host versions and manifest requirements evaluated by `checkHostCompatibility`. */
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
