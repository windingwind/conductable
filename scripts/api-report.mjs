/**
 * Deterministic public-declaration report for a contract package (spec p.37: PR API/schema diff).
 * Concatenates the built `lib/**\/*.d.ts` files sorted by path, without source-map comments, so two
 * builds of the same API produce byte-identical reports and CI can diff base against head.
 *
 * Usage: node scripts/api-report.mjs <packageDir> [outFile]
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const SOURCE_MAP_LINE = /^\/\/# sourceMappingURL=.*$/gm

/**
 * Builds the report text for one package directory (must already be built).
 * @param {string} packageDir
 * @returns {string}
 */
export function buildApiReport(packageDir) {
  const libDir = join(packageDir, 'lib')
  const files = listDeclarations(libDir).toSorted()
  if (files.length === 0) throw new Error(`no declarations under ${libDir}; build the package first`)
  return files.map(file => {
    const body = readFileSync(file, 'utf8').replace(SOURCE_MAP_LINE, '').trimEnd()
    return `// ==== ${relative(libDir, file)}\n${body}\n`
  }).join('\n')
}

/** Recursively lists `.d.ts` files under `dir`. */
function listDeclarations(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return listDeclarations(path)
    return entry.name.endsWith('.d.ts') ? [path] : []
  })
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
