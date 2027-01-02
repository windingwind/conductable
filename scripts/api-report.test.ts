/**
 * Tests for the "declarations + exports" report: the base-vs-head API diff in CI is only
 * trustworthy if the report changes when exports or declarations change and stays byte-identical
 * otherwise.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ApiReportError, buildApiReport } from './api-report.mjs'

const created: string[] = []
afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Creates a fake built package: package.json plus lib-relative files. */
function fakePackage(files: Record<string, string>, exportsMap: Record<string, unknown> = baseExports) {
  const dir = mkdtempSync(join(tmpdir(), 'api-report-'))
  created.push(dir)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', exports: exportsMap }))
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, 'lib', path)), { recursive: true })
    writeFileSync(join(dir, 'lib', path), content)
  }
  return dir
}

const baseExports = { '.': { types: './lib/index.d.ts', default: './lib/index.js' }, './session': './lib/session/index.js' }
const base = {
  'index.d.ts': "export * from './common/index.js';\n//# sourceMappingURL=index.d.ts.map\n",
  'common/index.d.ts': 'export declare const A = 1;\n',
  'common/index.js': 'export const A = 1;\n',
}

describe('buildApiReport', () => {
  it('is identical for unchanged contracts, ignoring source maps, JS output and subpath order', () => {
    const reordered = { './session': './lib/session/index.js', '.': { types: './lib/index.d.ts', default: './lib/index.js' } }
    const changedImplementation = { ...base, 'common/index.js': 'export const A = 2;\n' }
    expect(buildApiReport(fakePackage(changedImplementation, reordered))).toBe(buildApiReport(fakePackage(base)))
  })

  it('changes when export conditions are reordered, since resolution is first-match', () => {
    const swapped = { ...baseExports, '.': { default: './lib/index.js', types: './lib/index.d.ts' } }
    expect(buildApiReport(fakePackage(base, swapped))).not.toBe(buildApiReport(fakePackage(base)))
  })

  it('changes when a public subpath is removed even though declarations are identical', () => {
    const { './session': _removed, ...withoutSession } = baseExports
    expect(buildApiReport(fakePackage(base, withoutSession))).not.toBe(buildApiReport(fakePackage(base)))
  })

  it('changes when an exported declaration changes', () => {
    const added = { ...base, 'common/index.d.ts': 'export declare const A = 1;\nexport declare const B = 2;\n' }
    expect(buildApiReport(fakePackage(added))).not.toBe(buildApiReport(fakePackage(base)))
  })

  it('orders files by path and strips source-map comments', () => {
    const report = buildApiReport(fakePackage(base))
    expect(report.indexOf('// ==== common/index.d.ts')).toBeLessThan(report.indexOf('// ==== index.d.ts'))
    expect(report).not.toContain('sourceMappingURL')
  })

  it('excludes the Tier 2 ./internal subpath and lib/internal/** declarations from the public report', () => {
    const withInternalExports = {
      ...baseExports,
      './internal': { types: './lib/internal/index.d.ts', default: './lib/internal/index.js' },
    }
    const withInternalFiles = {
      ...base,
      'internal/index.d.ts': 'export declare const INTERNAL_RECOVERY_PROTOCOL_VERSION = 1;\n',
      'internal/index.js': 'export const INTERNAL_RECOVERY_PROTOCOL_VERSION = 1;\n',
    }
    const report = buildApiReport(fakePackage(withInternalFiles, withInternalExports))
    expect(report).toBe(buildApiReport(fakePackage(base)))
    expect(report).not.toContain('./internal')
    expect(report).not.toContain('INTERNAL_RECOVERY_PROTOCOL_VERSION')
  })

  it('ensures no public api-v1 declaration file imports from internal/', () => {
    const apiPkgDir = join(import.meta.dirname, '../packages/api-v1')
    const report = buildApiReport(apiPkgDir)
    expect(report).not.toMatch(/from\s+['"][^'"]*\/internal(?:\/|['"])/)
  })

  it('refuses an unbuilt package with a named error', () => {
    expect(() => buildApiReport(fakePackage({}))).toThrow(ApiReportError)
  })
})
