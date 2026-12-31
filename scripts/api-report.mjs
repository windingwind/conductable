/**
 * Deterministic public-contract report for a contract package (spec pp.16, 37: PR API/schema diff).
 *
 * The report has three sections, each canonicalised so that two builds of the same contract are
 * byte-identical and CI can diff base against head:
 *   1. package entry points — `exports`, `main`, `types` from package.json, keys sorted recursively
 *      (removing a subpath breaks consumers even when every declaration still exists);
 *   2. declarations — built `lib/**\/*.d.ts`, sorted by path, source-map comments removed;
 *   3. runtime schemas — emitted JS of public validation modules (`lib/**\/*.schema.js`, built from
 *      `src/**\/*.schema.ts`), because a validation-only change leaves declarations untouched.
 * Contract packages must keep request/response validation in `*.schema.ts` modules for section 3
 * to see it.
 *
 * Usage: node scripts/api-report.mjs <packageDir> [outFile]
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const SOURCE_MAP_LINE = /^\/\/# sourceMappingURL=.*$/gm
const ENTRY_POINT_FIELDS = ['exports', 'main', 'types']

/** Raised when a package cannot produce a report (missing manifest or build output). */
export class ApiReportError extends Error {
  name = 'ApiReportError'
}

/**
 * Builds the report text for one built package directory.
 * @param {string} packageDir
 * @returns {string}
 */
export function buildApiReport(packageDir) {
  const libDir = join(packageDir, 'lib')
  const declarations = listFiles(libDir, '.d.ts')
  if (declarations.length === 0) throw new ApiReportError(`no declarations under ${libDir}; build the package first`)
  return [
    section('package entry points', JSON.stringify(entryPoints(packageDir), null, 2)),
    section('declarations', declarations.map(file => fileBlock(libDir, file)).join('\n')),
    section('runtime schemas', listFiles(libDir, '.schema.js').map(file => fileBlock(libDir, file)).join('\n') || '(none)'),
  ].join('\n')
}

/** Reads the canonical entry-point fields from package.json. */
function entryPoints(packageDir) {
  let manifest
  try {
    manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'))
  } catch (cause) {
    throw new ApiReportError(`cannot read ${packageDir}/package.json`, { cause })
  }
  return canonical(Object.fromEntries(ENTRY_POINT_FIELDS.map(field => [field, manifest[field] ?? null])))
}

/** Returns `value` with object keys sorted recursively; arrays keep their order. */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value).toSorted().map(key => [key, canonical(value[key])]))
}

function section(title, body) {
  return `// ======== ${title}\n${body}\n`
}

function fileBlock(libDir, file) {
  const body = readFileSync(file, 'utf8').replace(SOURCE_MAP_LINE, '').trimEnd()
  return `// ==== ${relative(libDir, file)}\n${body}\n`
}

/** Recursively lists files under `dir` ending in `suffix`, sorted by path; [] when `dir` is missing. */
function listFiles(dir, suffix) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return [] // documented fallback: an unbuilt package has no lib/ and is reported by the caller
  }
  return entries.flatMap(entry => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return listFiles(path, suffix)
    return entry.name.endsWith(suffix) ? [path] : []
  }).toSorted()
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [packageDir, outFile] = process.argv.slice(2)
  if (!packageDir) {
    console.error('usage: api-report.mjs <packageDir> [outFile]')
    process.exit(2)
  }
  const report = buildApiReport(packageDir)
  if (outFile) writeFileSync(outFile, report)
  else process.stdout.write(report)
}
