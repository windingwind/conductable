/**
 * Negative-fixture tests for the architecture boundary gate (audit m3).
 *
 * Proves that every bypass form identified in audit finding m3 is deterministically detected:
 * 1. Static imports / exports without spaces (and with inline comments / type-only modifiers)
 * 2. Template-literal `import()`, constant concatenations, `const` aliases, and dynamic specifiers
 * 3. `require()`, `require.resolve()`, `createRequire()` (direct, aliased, namespace, destructured),
 *    `import.meta.resolve()`, and TypeScript `import = require()` / `import('...').Type`
 * 4. pnpm alias dependencies (`npm:...`, `workspace:<pkg>@...`, `file:`/`link:`) in `package.json`
 *    and source imports through those aliases
 */
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { extractModuleReferences } from '../../scripts/architecture/import-scanner.js'
import {
  buildAliasMap,
  checkFileModuleRefs,
  findApiV1ManifestViolations,
  findForbiddenConductableDeps,
  findForbiddenDshRuntimeDeps,
  type PackageJsonLike,
} from '../../scripts/architecture/manifest-deps.js'

const FAKE_ROOT = resolve('/virtual/conductable')
const PLUGIN_DIR = join(FAKE_ROOT, 'packages/provider-codex')
const PLUGIN_FILE = join(PLUGIN_DIR, 'src/index.ts')
const API_DIR = join(FAKE_ROOT, 'packages/api-v1')
const API_FILE = join(API_DIR, 'src/index.ts')
const API_EXPORTS = [
  '@conductable/api-v1',
  '@conductable/api-v1/common',
  '@conductable/api-v1/access',
  '@conductable/api-v1/session',
  '@conductable/api-v1/organization',
  '@conductable/api-v1/messaging',
  '@conductable/api-v1/coordination',
] as const
const WORKSPACE_NAMES = new Map<string, string>([
  [join(FAKE_ROOT, 'packages/api-v1'), '@conductable/api-v1'],
  [join(FAKE_ROOT, 'packages/session'), '@conductable/session'],
  [PLUGIN_DIR, '@conductable/provider-codex'],
])

function checkPluginSource(code: string, pkgJson: PackageJsonLike = { name: '@conductable/provider-codex' }): string[] {
  const refs = extractModuleReferences(code, PLUGIN_FILE)
  const aliasMap = buildAliasMap(pkgJson, PLUGIN_DIR, WORKSPACE_NAMES)
  return checkFileModuleRefs(PLUGIN_FILE, refs, {
    rootDir: FAKE_ROOT,
    pkgDir: PLUGIN_DIR,
    pkgRel: 'packages/provider-codex',
    apiExports: API_EXPORTS,
    aliasMap,
  })
}

function checkApiV1Source(code: string, pkgJson: PackageJsonLike = { name: '@conductable/api-v1' }): string[] {
  const refs = extractModuleReferences(code, API_FILE)
  const aliasMap = buildAliasMap(pkgJson, API_DIR, WORKSPACE_NAMES)
  return checkFileModuleRefs(API_FILE, refs, {
    rootDir: FAKE_ROOT,
    pkgDir: API_DIR,
    pkgRel: 'packages/api-v1',
    apiExports: API_EXPORTS,
    aliasMap,
  })
}

describe('architecture boundary negative fixtures (audit m3)', () => {
  describe('imports and exports without spaces', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['named import without spaces', `import{x}from'@conductable/session'`],
      ['namespace import without spaces', `import*as s from'@conductable/session'`],
      ['side-effect import without space', `import'@conductable/session'`],
      ['type import without spaces', `import type{T}from'@conductable/session'`],
      ['named re-export without spaces', `export{x}from'@conductable/session'`],
      ['star re-export without spaces', `export*from'@conductable/session'`],
      ['namespace re-export without spaces', `export*as s from'@conductable/session'`],
      ['comment between import keyword and bindings', `import/*c*/{x}from'@conductable/session'`],
      ['relative escape without spaces', `import{x}from'../../session/src/index.js'`],
    ]

    for (const [label, code] of cases) {
      it(`detects ${label}`, () => {
        const violations = checkPluginSource(code)
        expect(violations.length).toBeGreaterThan(0)
      })
    }
  })

  describe('template-literal and dynamic import()', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['no-substitution template literal import()', 'export const load = () => import(`@conductable/session`)'],
      ['template expression targeting @conductable/', 'export const load = (p: string) => import(`@conductable/${p}`)'],
      ['template expression targeting deep DSH internals', 'export const load = (p: string) => import(`@deepseek-ai/cordis/lib/${p}`)'],
      ['template expression escaping src/', 'export const load = (p: string) => import(`../../${p}`)'],
      ['unverifiable template expression import()', 'export const load = (p: string) => import(`${p}`)'],
      ['constant string concatenation import()', `export const load = () => import('@conductable/' + 'session')`],
      ['const string variable passed to import() (fails closed)', `const target = '@conductable/session'; export const load = () => import(target)`],
      ['shadowed const string identifier in destructured parameter (fails closed)', `const key = './local.js'; export function load({ key }: { key: string }) { return import(key) }`],
      ['arbitrary expression passed to import()', 'export const load = (fn: () => string) => import(fn())'],
      ['TypeScript import() type query with single quotes', `export type Leak = import('@conductable/session').Secret`],
      ['TypeScript import() type query with template literal', 'export type Leak = import(`@conductable/session`).Secret'],
    ]

    for (const [label, code] of cases) {
      it(`detects ${label}`, () => {
        const violations = checkPluginSource(code)
        expect(violations.length).toBeGreaterThan(0)
      })
    }
  })

  describe('createRequire, require, require.resolve, and import.meta.resolve', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['direct require()', `export const s = require('@conductable/session')`],
      ['template-literal require()', 'export const s = require(`@conductable/session`)'],
      ['require.resolve()', `export const p = require.resolve('@conductable/session')`],
      ['require.resolve.paths()', `export const p = require.resolve.paths('@conductable/session')`],
      ['createRequire stored in variable', `import { createRequire } from 'node:module'\nconst req = createRequire(import.meta.url)\nexport const s = req('@conductable/session')`],
      ['createRequire variable .resolve()', `import { createRequire } from 'node:module'\nconst req = createRequire(import.meta.url)\nexport const p = req.resolve('@conductable/session')`],
      ['aliased createRequire direct call', `import { createRequire as makeReq } from 'node:module'\nexport const s = makeReq(import.meta.url)('@conductable/session')`],
      ['aliased createRequire direct .resolve()', `import { createRequire as makeReq } from 'node:module'\nexport const p = makeReq(import.meta.url).resolve('@conductable/session')`],
      ['namespace import mod.createRequire', `import * as mod from 'node:module'\nconst r = mod.createRequire(import.meta.url)\nexport const s = r('@conductable/session')`],
      ['default import mod.createRequire from bare module', `import mod from 'module'\nexport const s = mod.createRequire(import.meta.url)('@conductable/session')`],
      ['destructured resolve from createRequire', `import { createRequire } from 'node:module'\nconst { resolve: res } = createRequire(import.meta.url)\nexport const p = res('@conductable/session')`],
      ['dynamic import of node:module + createRequire', `export async function f() { const m = await import('node:module'); const r = m.createRequire(import.meta.url); return r('@conductable/session') }`],
      ['property access createRequire on awaited import(node:module)', `export async function f() { const mk = (await import('node:module')).createRequire; const req = mk(import.meta.url); return req('@conductable/session') }`],
      ['import.meta.resolve()', `export const p = import.meta.resolve('@conductable/session')`],
      ['TypeScript import = require()', `import s = require('@conductable/session')\nexport { s }`],
    ]

    for (const [label, code] of cases) {
      it(`detects ${label}`, () => {
        const violations = checkPluginSource(code)
        expect(violations.length).toBeGreaterThan(0)
      })
    }
  })

  describe('pnpm alias dependencies (npm:, workspace:, file:/link:)', () => {
    it('detects npm: alias to a forbidden @conductable/* package in dependencies', () => {
      const pkg: PackageJsonLike = {
        name: '@conductable/provider-codex',
        dependencies: {
          '@conductable/api-v1': 'workspace:^',
          'sneaky-session': 'npm:@conductable/session@0.0.0',
        },
      }
      expect(findForbiddenConductableDeps(pkg, '@conductable/api-v1', PLUGIN_DIR, WORKSPACE_NAMES)).toEqual([
        'sneaky-session (npm:@conductable/session@0.0.0 -> @conductable/session)',
      ])
    })

    it('detects versionless npm: alias in devDependencies', () => {
      const pkg: PackageJsonLike = {
        name: '@conductable/provider-codex',
        devDependencies: {
          'org-alias': 'npm:@conductable/organization',
        },
      }
      expect(findForbiddenConductableDeps(pkg, '@conductable/api-v1', PLUGIN_DIR, WORKSPACE_NAMES)).toEqual([
        'org-alias (npm:@conductable/organization -> @conductable/organization)',
      ])
    })

    it('detects workspace:<pkg>@<range> alias in dependencies', () => {
      const pkg: PackageJsonLike = {
        name: '@conductable/provider-codex',
        dependencies: {
          'sess': 'workspace:@conductable/session@*',
        },
      }
      expect(findForbiddenConductableDeps(pkg, '@conductable/api-v1', PLUGIN_DIR, WORKSPACE_NAMES)).toEqual([
        'sess (workspace:@conductable/session@* -> @conductable/session)',
      ])
    })

    it('detects relative workspace:../<pkg> alias in manifest and source imports', () => {
      const pkg: PackageJsonLike = {
        name: '@conductable/provider-codex',
        dependencies: {
          'other': 'workspace:../session',
        },
      }
      expect(findForbiddenConductableDeps(pkg, '@conductable/api-v1', PLUGIN_DIR, WORKSPACE_NAMES)).toEqual([
        'other (workspace:../session -> @conductable/session)',
      ])
      const violations = checkPluginSource(`import { x } from 'other'\nimport { y } from 'other/internal'`, pkg)
      expect(violations).toHaveLength(2)
      expect(violations).toEqual(expect.arrayContaining([
        expect.stringContaining('other [alias for @conductable/session]'),
        expect.stringContaining('other/internal [alias for @conductable/session]'),
      ]))
    })

    it('detects file:/link: alias pointing to another workspace package', () => {
      const pkg: PackageJsonLike = {
        name: '@conductable/provider-codex',
        dependencies: {
          'sess': 'file:../session',
        },
      }
      expect(findForbiddenConductableDeps(pkg, '@conductable/api-v1', PLUGIN_DIR, WORKSPACE_NAMES)).toEqual([
        'sess (file:../session -> @conductable/session)',
      ])
    })

    it('detects npm: alias to @deepseek-ai/* in runtime dependencies (must be peer)', () => {
      const pkg: PackageJsonLike = {
        name: '@conductable/provider-codex',
        dependencies: {
          'host-cordis': 'npm:@deepseek-ai/cordis@4.3.1-alpha.1',
        },
      }
      expect(findForbiddenDshRuntimeDeps(pkg, PLUGIN_DIR, WORKSPACE_NAMES)).toEqual([
        'host-cordis (npm:@deepseek-ai/cordis@4.3.1-alpha.1 -> @deepseek-ai/cordis) must be a peer, not a dependency',
      ])
    })

    it('detects npm: alias in api-v1 runtime or peer dependencies', () => {
      const pkg: PackageJsonLike = {
        name: '@conductable/api-v1',
        dependencies: { 'util': 'npm:lodash@^4.17.21' },
        peerDependencies: { 'bad-peer': 'npm:@conductable/session@0.0.0' },
      }
      expect(findApiV1ManifestViolations(pkg, API_DIR, WORKSPACE_NAMES)).toHaveLength(2)
    })

    it('detects source imports through a pnpm alias (root and subpath)', () => {
      const pkg: PackageJsonLike = {
        name: '@conductable/provider-codex',
        dependencies: {
          'sneaky': 'npm:@conductable/session@0.0.0',
          'dsh-pkg': 'npm:@deepseek-ai/cordis@4.3.1-alpha.1',
        },
      }
      const code = [
        `import { a } from 'sneaky'`,
        `export const b = () => import('sneaky/internal')`,
        `import { c } from 'dsh-pkg/lib/private'`,
      ].join('\n')
      const violations = checkPluginSource(code, pkg)
      expect(violations).toHaveLength(3)
      expect(violations).toEqual(expect.arrayContaining([
        expect.stringContaining('sneaky [alias for @conductable/session]'),
        expect.stringContaining('sneaky/internal [alias for @conductable/session]'),
        expect.stringContaining('deep import into DSH internals'),
      ]))
    })

    it('detects api-v1 importing an implementation library via createRequire or template import()', () => {
      const code = [
        `import { createRequire } from 'node:module'`,
        `const req = createRequire(import.meta.url)`,
        `export const db = req('better-sqlite3')`,
        'export const load = () => import(`lodash`)',
      ].join('\n')
      const violations = checkApiV1Source(code)
      expect(violations).toHaveLength(2)
    })
  })

  describe('positive controls (no false positives)', () => {
    it('ignores import-like text inside comments and string literals', () => {
      const code = [
        `// import '@conductable/session'`,
        `/* export * from '@conductable/session' */`,
        `export const doc = "import { x } from '@conductable/session'"`,
        'export const tpl = `await import("@conductable/session")`',
        `import { type SessionRef } from '@conductable/api-v1/session'`,
        `import './local-helper.js'`,
        `export type Local = import('./local-helper.js').Foo`,
        `export type Ref = SessionRef`,
      ].join('\n')
      expect(checkPluginSource(code)).toEqual([])
    })

    it('allows normal workspace:^ dependency on @conductable/api-v1', () => {
      const pkg: PackageJsonLike = {
        name: '@conductable/provider-codex',
        dependencies: { '@conductable/api-v1': 'workspace:^' },
        peerDependencies: { '@deepseek-ai/cordis': '~4.3.1-alpha.1' },
        devDependencies: { '@deepseek-ai/cordis': '4.3.1-alpha.1' },
      }
      expect(findForbiddenConductableDeps(pkg, '@conductable/api-v1', PLUGIN_DIR, WORKSPACE_NAMES)).toEqual([])
      expect(findForbiddenDshRuntimeDeps(pkg, PLUGIN_DIR, WORKSPACE_NAMES)).toEqual([])
    })
  })
})
