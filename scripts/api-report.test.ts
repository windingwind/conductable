import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildApiReport } from './api-report.mjs'

/** Creates a fake built package with the given lib-relative declaration files. */
function fakePackage(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'api-report-'))
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, 'lib', path, '..'), { recursive: true })
    writeFileSync(join(dir, 'lib', path), content)
  }
  return dir
}

const base = {
  'index.d.ts': "export * from './common/index.js';\n//# sourceMappingURL=index.d.ts.map\n",
  'common/index.d.ts': 'export declare const A = 1;\n//# sourceMappingURL=index.d.ts.map\n',
  'common/index.js': 'export const A = 1;\n',
}

describe('buildApiReport', () => {
  it('is identical for unchanged declarations and ignores source maps and JS output', () => {
    const changedSourceMapOnly = { ...base, 'common/index.js': 'export const A = 2;\n' }
    expect(buildApiReport(fakePackage(base))).toBe(buildApiReport(fakePackage(changedSourceMapOnly)))
  })

  it('orders files by path and excludes source-map comments', () => {
    const report = buildApiReport(fakePackage(base))
    expect(report.indexOf('// ==== common/index.d.ts')).toBeLessThan(report.indexOf('// ==== index.d.ts'))
    expect(report).not.toContain('sourceMappingURL')
  })

  it('changes when an export changes', () => {
    const changed = { ...base, 'common/index.d.ts': 'export declare const A = 1;\nexport declare const B = 2;\n' }
    expect(buildApiReport(fakePackage(changed))).not.toBe(buildApiReport(fakePackage(base)))
  })

  it('refuses an unbuilt package', () => {
    expect(() => buildApiReport(fakePackage({ 'readme.txt': '' }))).toThrow(/build the package first/)
  })
})
