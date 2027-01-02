/**
 * Deterministic "declarations + exports" report for a contract package (spec p.37: PR API diff).
 *
 * Two sections, each canonicalised so that two builds of the same contract are byte-identical and
 * CI can diff base against head:
 *   1. exports — `exports`, `main`, `types` from package.json; subpath keys sorted, condition order
 *      kept because resolution is first-match (removing a subpath breaks consumers even when every
 *      declaration still exists);
 *   2. declarations — built `lib/**\/*.d.ts`, sorted by path, source-map comments removed.
 * Runtime validation schemas are not covered yet (follow-up): a validation-only change does not
 * show up in this report.
 *
 * Usage: node scripts/api-report.mjs <packageDir> [outFile]
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const SOURCE_MAP_LINE = /^\/\/# sourceMappingURL=.*$/gm
const ENTRY_POINT_FIELDS = ['exports', 'main', 'types']
const INTERNAL_SUBPATH_PREFIX = './internal'
const INTERNAL_DECL_PREFIX = 'internal/'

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
  const declarations = listFiles(libDir, '.d.ts').filter(file => {
    const rel = relative(libDir, file).replace(/\\/g, '/')
    return !rel.startsWith(INTERNAL_DECL_PREFIX) && rel !== 'internal.d.ts'
  })
  if (declarations.length === 0) throw new ApiReportError(`no declarations under ${libDir}; build the package first`)
  return [
    section('exports', JSON.stringify(entryPoints(packageDir), null, 2)),
    section('declarations', declarations.map(file => fileBlock(libDir, file)).join('\n')),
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
  return Object.fromEntries(ENTRY_POINT_FIELDS.map(field => [field, field === 'exports' ? sortSubpaths(manifest.exports) : manifest[field] ?? null]))
}

/**
 * Sorts the subpath keys of an exports map. Condition objects keep their written order, because Node
 * and TypeScript resolve conditions first-match in that order.
 */
function sortSubpaths(exports) {
  if (exports === undefined) return null
  const isSubpathMap = exports !== null && typeof exports === 'object' && !Array.isArray(exports)
    && Object.keys(exports).every(key => key.startsWith('.'))
  if (!isSubpathMap) return exports
  const publicKeys = Object.keys(exports)
    .filter(key => key !== INTERNAL_SUBPATH_PREFIX && !key.startsWith(`${INTERNAL_SUBPATH_PREFIX}/`))
    .toSorted()
  return Object.fromEntries(publicKeys.map(key => [key, exports[key]]))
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
