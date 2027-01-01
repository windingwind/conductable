/**
 * Deterministic evidence index generator (`tools/evidence-index`).
 *
 * Scans `artifacts/evidence/<TEST-ID>/<timestamp>/manifest.json`, validates that
 * every manifest carries versions and never labels a scripted/fake model as `real`,
 * and renders `docs/delivery/evidence-index.md`. Zero external dependencies.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'

const ALLOWED_STATUSES = new Set(['PASS', 'FAIL', 'NOT_VERIFIED', 'BLOCKED', 'NOT_APPLICABLE'])
const ALLOWED_MODES = new Set(['real', 'real-l3', 'fake', 'deterministic', 'scripted'])
const REAL_MODES = new Set(['real', 'real-l3'])
const SCRIPTED_MODEL_RE = /(?:^|[^a-z0-9])(probe-1|scripted|fake|mock|stub|synthetic)(?:$|[^a-z0-9])/i

/** Structured error thrown when one or more evidence manifests fail validation. */
export class EvidenceIndexError extends Error {
  /** @param {string} message @param {readonly string[]} violations */
  constructor(message, violations) {
    super(message)
    this.name = 'EvidenceIndexError'
    this.violations = violations
  }
}

/**
 * Checks whether a manifest claiming `mode === 'real'` actually references a scripted/fake model.
 * @param {Record<string, unknown>} manifest
 * @returns {string | null}
 */
export function detectScriptedAsReal(manifest) {
  const mode = typeof manifest.mode === 'string' ? manifest.mode : ''
  if (!REAL_MODES.has(mode)) return null
  if (manifest.scripted === true || manifest.isScripted === true) {
    return `manifest sets mode="${mode}" with scripted flag true`
  }
  const fields = collectModelFields(manifest)
  for (const [label, value] of fields) {
    if (SCRIPTED_MODEL_RE.test(value)) {
      return `mode="${mode}" labels scripted/fake model in ${label} (${value})`
    }
  }
  if (Array.isArray(manifest.models)) {
    for (let i = 0; i < manifest.models.length; i += 1) {
      const entry = manifest.models[i]
      if (!isPlainRecord(entry)) continue
      for (const field of ['kind', 'modelId', 'model', 'provider']) {
        const val = entry[field]
        if (typeof val === 'string' && SCRIPTED_MODEL_RE.test(val)) {
          return `mode="${mode}" labels scripted/fake model in models[${i}].${field} (${val})`
        }
      }
    }
  }
  return null
}

/**
 * Checks whether a real-mode manifest reports PASS while explicitly stating credentials are absent.
 * @param {Record<string, unknown>} manifest
 * @returns {string | null}
 */
export function detectMissingCredentialsPass(manifest) {
  const mode = typeof manifest.mode === 'string' ? manifest.mode : ''
  if (!REAL_MODES.has(mode) || manifest.status !== 'PASS') return null
  const sources = [manifest, manifest.actual, manifest.environment]
  for (const src of sources) {
    if (isPlainRecord(src) && src.credentialsPresent === false) {
      return `mode="${mode}" cannot report PASS when credentialsPresent is false (§9)`
    }
  }
  return null
}

/**
 * Extracts string model/provider identifiers from known manifest sections.
 * @param {Record<string, unknown>} manifest
 * @returns {Array<[string, string]>}
 */
function collectModelFields(manifest) {
  const out = []
  const sections = [
    ['versions', manifest.versions],
    ['environment', manifest.environment],
    ['actual', manifest.actual],
  ]
  const keys = ['model', 'llmModel', 'llmProvider', 'providerModel', 'driverMode']
  for (const [sectionName, section] of sections) {
    if (!isPlainRecord(section)) continue
    for (const key of keys) {
      const val = section[key]
      if (typeof val === 'string' && val.trim().length > 0) {
        out.push([`${sectionName}.${key}`, val.trim()])
      }
    }
  }
  return out
}

/**
 * Validates that `versions` is a plain object containing at least one non-empty version string.
 * @param {Record<string, unknown>} manifest
 * @returns {Array<[string, string]> | null}
 */
function extractValidVersions(manifest) {
  if (!isPlainRecord(manifest.versions)) return null
  const pairs = []
  for (const key of Object.keys(manifest.versions).toSorted(compareCodeUnits)) {
    const value = manifest.versions[key]
    if (typeof value === 'string' && value.trim().length > 0) {
      pairs.push([key, value.trim()])
    }
  }
  return pairs.length > 0 ? pairs : null
}

/**
 * Parses and validates one evidence manifest.
 * @param {string} rawText
 * @param {{ testId: string, runId: string, relPath: string }} meta
 * @returns {{ entry?: Record<string, string>, violations: string[] }}
 */
export function parseAndValidateManifest(rawText, meta) {
  const violations = []
  let parsed
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return { violations: [`${meta.relPath}: invalid JSON`] }
  }
  if (!isPlainRecord(parsed)) {
    return { violations: [`${meta.relPath}: manifest root must be a JSON object`] }
  }

  const status = typeof parsed.status === 'string' ? parsed.status : ''
  if (!ALLOWED_STATUSES.has(status)) {
    violations.push(`${meta.relPath}: invalid or missing status "${status}"`)
  }
  const mode = typeof parsed.mode === 'string' ? parsed.mode : ''
  if (!ALLOWED_MODES.has(mode)) {
    violations.push(`${meta.relPath}: invalid or missing mode "${mode}"`)
  }

  const versions = extractValidVersions(parsed)
  if (!versions) {
    violations.push(`${meta.relPath}: missing or empty versions object`)
  }

  const scriptedReason = detectScriptedAsReal(parsed)
  if (scriptedReason) {
    violations.push(`${meta.relPath}: ${scriptedReason}`)
  }

  const credsReason = detectMissingCredentialsPass(parsed)
  if (credsReason) {
    violations.push(`${meta.relPath}: ${credsReason}`)
  }

  const declaredTest = typeof parsed.test === 'string' ? parsed.test.trim() : ''
  if (declaredTest.length > 0 && declaredTest !== meta.testId) {
    violations.push(`${meta.relPath}: manifest test "${declaredTest}" does not match directory "${meta.testId}"`)
  }

  if (violations.length > 0) return { violations }

  const commit = formatCommit(parsed.conductableCommit)
  const environment = formatEnvironment(parsed.environment, versions)
  return {
    entry: {
      testId: meta.testId,
      latestRun: meta.runId,
      commit,
      environment,
      status,
      path: meta.relPath,
    },
    violations: [],
  }
}

/**
 * Scans `<evidenceDir>/<TEST-ID>/<timestamp>/manifest.json` deterministically and validates all runs.
 * @param {string} evidenceDir
 * @param {string} [displayPrefix='artifacts/evidence']
 * @returns {{ entries: Array<Record<string, string>>, violations: string[] }}
 */
export function scanEvidenceDir(evidenceDir, displayPrefix = 'artifacts/evidence') {
  if (!existsSync(evidenceDir)) {
    return { entries: [], violations: [] }
  }

  const testIds = listSubdirs(evidenceDir)
  const entries = []
  const violations = []

  for (const testId of testIds) {
    const testDir = join(evidenceDir, testId)
    const runIds = listSubdirs(testDir)
    let latestValid = null

    for (const runId of runIds) {
      const manifestPath = join(testDir, runId, 'manifest.json')
      if (!existsSync(manifestPath)) continue
      const relPath = posix.join(displayPrefix, testId, runId, 'manifest.json')
      const rawText = readFileSync(manifestPath, 'utf8')
      const result = parseAndValidateManifest(rawText, { testId, runId, relPath })
      violations.push(...result.violations)
      if (result.entry) {
        latestValid = result.entry
      }
    }

    if (latestValid) {
      entries.push(latestValid)
    }
  }

  entries.sort((a, b) => compareCodeUnits(a.testId, b.testId))
  return { entries, violations }
}

/**
 * Renders the deterministic Markdown index for `docs/delivery/evidence-index.md`.
 * @param {readonly Record<string, string>[]} entries
 * @returns {string}
 */
export function renderEvidenceIndex(entries) {
  const lines = [
    '# Evidence Index',
    '',
    'Generated deterministically by `node tools/evidence-index/cli.mjs` from `artifacts/evidence/<TEST-ID>/<timestamp>/manifest.json`.',
    '',
    '| Test ID | Latest Run | Commit | Environment | Status | Path |',
    '| --- | --- | --- | --- | --- | --- |',
  ]
  if (entries.length === 0) {
    lines.push('| _none_ | — | — | — | `NOT_VERIFIED` | _no manifests under `artifacts/evidence/`_ |')
  } else {
    for (const entry of entries) {
      lines.push(
        `| ${escapeCell(entry.testId)} | \`${escapeCell(entry.latestRun)}\` | \`${escapeCell(entry.commit)}\` | ${escapeCell(entry.environment)} | \`${escapeCell(entry.status)}\` | \`${escapeCell(entry.path)}\` |`,
      )
    }
  }
  lines.push('')
  return lines.join('\n')
}

/**
 * Scans, validates, renders, and optionally writes or checks the evidence index.
 * @param {{ evidenceDir: string, outputPath?: string, displayPrefix?: string, checkOnly?: boolean }} options
 * @returns {{ markdown: string, entries: Array<Record<string, string>>, changed: boolean }}
 */
export function generateEvidenceIndex(options) {
  const { evidenceDir, outputPath, displayPrefix = 'artifacts/evidence', checkOnly = false } = options
  const { entries, violations } = scanEvidenceDir(evidenceDir, displayPrefix)
  if (violations.length > 0) {
    throw new EvidenceIndexError(
      `Evidence index validation failed (${violations.length} violation(s)):\n- ${violations.join('\n- ')}`,
      violations,
    )
  }

  const markdown = renderEvidenceIndex(entries)
  let changed = false

  if (outputPath) {
    const existing = existsSync(outputPath) ? readFileSync(outputPath, 'utf8') : null
    changed = existing !== markdown
    if (!checkOnly && changed) {
      mkdirSync(dirname(outputPath), { recursive: true })
      writeFileSync(outputPath, markdown, 'utf8')
    }
  }

  return { markdown, entries, changed }
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isPlainRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @param {string} dir @returns {string[]} */
function listSubdirs(dir) {
  return readdirSync(dir)
    .filter((name) => !name.startsWith('.') && statSync(join(dir, name)).isDirectory())
    .toSorted(compareCodeUnits)
}

/** @param {string} a @param {string} b @returns {number} */
function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

/** @param {unknown} value @returns {string} */
function formatCommit(value) {
  if (typeof value !== 'string' || value.trim().length === 0) return 'unknown'
  const trimmed = value.trim()
  return trimmed.length > 12 ? trimmed.slice(0, 7) : trimmed
}

/**
 * Formats environment + versions into a deterministic single-line summary.
 * @param {unknown} envObj
 * @param {readonly [string, string][]} versions
 * @returns {string}
 */
function formatEnvironment(envObj, versions) {
  const parts = []
  if (isPlainRecord(envObj)) {
    const os = typeof envObj.os === 'string' ? envObj.os.trim() : ''
    const arch = typeof envObj.arch === 'string' ? envObj.arch.trim() : ''
    if (os && arch) parts.push(`${os}/${arch}`)
    else if (os) parts.push(os)
    if (typeof envObj.node === 'string' && envObj.node.trim().length > 0) {
      parts.push(`node ${envObj.node.trim()}`)
    }
  }
  const seenNode = parts.some((p) => p.startsWith('node '))
  for (const [k, v] of versions) {
    if (k === 'node' && seenNode) continue
    parts.push(`${k} ${v}`)
  }
  return parts.join('; ')
}

/** @param {string} value @returns {string} */
function escapeCell(value) {
  return value.replaceAll('|', '\\|').replaceAll('\n', ' ')
}
