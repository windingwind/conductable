/**
 * Parsers and assertions for `dsh --dump-config` YAML and activation warning diagnostics.
 *
 * Keeps `!!js` scalars inert (`{ __jsExpr }`) so tests inspect composed Cordis plugin trees
 * without evaluating arbitrary JavaScript expressions.
 */
import { parse as parseYaml, type ScalarTag } from 'yaml'
import { DshHostError } from './errors.js'

const JS_EXPR_TAG: ScalarTag = {
  tag: 'tag:yaml.org,2002:js',
  resolve(value: string) {
    return { __jsExpr: value }
  },
}

const JS_SHORT_TAG: ScalarTag = {
  tag: '!js',
  resolve(value: string) {
    return { __jsExpr: value }
  },
}

/** One plugin row from `dsh --dump-config`. */
export interface DshConfigEntry {
  /** Optional Cordis entry id. */
  id?: string
  /** Module or package name for the plugin entry. */
  name?: string
  /** Literal boolean or inert `{ __jsExpr }` marker when disabled via expression. */
  disabled?: unknown
  /** Plugin configuration object, if present. */
  config?: unknown
  [key: string]: unknown
}

/** Result of running `dsh --dump-config` or `--dump-default-config`. */
export interface DumpConfigResult {
  /** Raw YAML text printed to stdout. */
  raw: string
  /** Any warnings printed to stderr (e.g. unmatched patch targets). */
  stderr: string
  /** Parsed sequence of top-level plugin entries. */
  entries: DshConfigEntry[]
}

/** Filter criteria for asserting presence or absence of a plugin in `--dump-config`. */
export interface PluginMatcher {
  /** Exact `id` to match. */
  id?: string
  /** Exact `name` to match. */
  name?: string
  /** Expected literal `disabled === true` state. */
  disabled?: boolean
}

/** One inactive plugin entry parsed from `dsh: warning: N entries did not activate`. */
export interface InactiveEntry {
  /** Cordis entry id reported by the host. */
  id: string
  /** Package or plugin name reported in parentheses. */
  name: string
  /** First-line error or pending-service reason. */
  reason: string
}

/** Parses `--dump-config` YAML with inert `!!js` tags; throws `DshHostError` if root is not a sequence. */
export function parseDumpConfigYaml(raw: string): DshConfigEntry[] {
  if (!raw.trim()) return []
  const parsed: unknown = parseYaml(raw, {
    customTags: [JS_EXPR_TAG, JS_SHORT_TAG],
  })
  if (!Array.isArray(parsed)) {
    throw new DshHostError(`Expected --dump-config YAML to be a sequence, got ${typeof parsed}`)
  }
  return parsed as DshConfigEntry[]
}

function entryMatches(entry: DshConfigEntry, matcher: PluginMatcher): boolean {
  if (matcher.id !== undefined && entry.id !== matcher.id) return false
  if (matcher.name !== undefined && entry.name !== matcher.name) return false
  if (matcher.disabled !== undefined && (entry.disabled === true) !== matcher.disabled) return false
  return true
}

/** Returns the first entry matching `matcher`; throws `DshHostError` if none matches. */
export function assertHasPlugin(dump: DumpConfigResult, matcher: PluginMatcher): DshConfigEntry {
  const found = dump.entries.find((entry) => entryMatches(entry, matcher))
  if (!found) {
    throw new DshHostError(
      `Expected --dump-config to contain plugin matching ${JSON.stringify(matcher)}, but none matched across ${dump.entries.length} entries.`,
    )
  }
  return found
}

/** Throws `DshHostError` if any entry in `dump` matches `matcher`. */
export function assertNoPlugin(
  dump: DumpConfigResult,
  matcher: Pick<PluginMatcher, 'id' | 'name'>,
): void {
  const found = dump.entries.find((entry) => entryMatches(entry, matcher))
  if (found) {
    throw new DshHostError(
      `Expected --dump-config NOT to contain plugin matching ${JSON.stringify(matcher)}, but found ${JSON.stringify({ id: found.id, name: found.name })}.`,
    )
  }
}

/** Extracts inactive plugin entries from `dsh` optional-activation warning output on stderr. */
export function parseInactiveWarnings(stderr: string): InactiveEntry[] {
  const entries: InactiveEntry[] = []
  let inWarningBlock = false

  for (const line of stderr.split(/\r?\n/)) {
    if (/^dsh: warning: \d+ entr(?:y|ies) did not activate/.test(line)) {
      inWarningBlock = true
      continue
    }
    if (!inWarningBlock) continue
    if (!line.trim()) {
      inWarningBlock = false
      continue
    }
    if (/^\s+/.test(line)) continue
    const match = /^([^\s(]+)\s+\(([^)]+)\):\s*(.+)$/.exec(line)
    if (match?.[1] && match[2] && match[3]) {
      entries.push({ id: match[1], name: match[2], reason: match[3].trim() })
    }
  }
  return entries
}
