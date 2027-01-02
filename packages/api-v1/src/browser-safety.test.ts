import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// api-v1 is consumed by browser UIs and IPC clients (ADR-0007 §10, audit m8): its shipped sources
// must not reach Node-only modules or globals. Test files may use Node freely.
const SRC = dirname(fileURLToPath(import.meta.url))
const FORBIDDEN: ReadonlyArray<readonly [RegExp, string]> = [
  [/from\s+['"]node:/, 'node: import'],
  [/import\(\s*['"]node:/, 'dynamic node: import'],
  [/\brequire\s*\(/, 'require()'],
  [/\bcreateRequire\b/, 'createRequire'],
  [/\bBuffer\b/, 'Buffer'],
  [/\bprocess\./, 'process global'],
  [/\b__dirname\b|\b__filename\b/, 'CommonJS path globals'],
]

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : []
  })
}

function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
}

describe('api-v1 browser safety', () => {
  it('ships no Node-only imports or globals in any source file', () => {
    const files = sourceFiles(SRC)
    expect(files.length).toBeGreaterThan(20)
    const violations = files.flatMap(file => {
      const code = stripComments(readFileSync(file, 'utf8'))
      return FORBIDDEN.filter(([re]) => re.test(code)).map(([, what]) => `${relative(SRC, file)}: ${what}`)
    })
    expect(violations).toEqual([])
  })

  it('declares no runtime dependencies and only optional @deepseek-ai/cordis peer for ./internal types', () => {
    const pkg = JSON.parse(readFileSync(join(SRC, '..', 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
      peerDependenciesMeta?: Record<string, { optional?: boolean }>
    }
    expect(pkg.dependencies ?? {}).toEqual({})
    const peerKeys = Object.keys(pkg.peerDependencies ?? {})
    expect(peerKeys).toEqual(['@deepseek-ai/cordis'])
    expect(pkg.peerDependenciesMeta?.['@deepseek-ai/cordis']?.optional).toBe(true)
  })
})
