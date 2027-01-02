/**
 * Architecture gate (W0, spec pp.10, 12, 14, 16, 17; AGENTS.md "Architecture rules"; audit m3).
 *
 * These tests encode package-boundary rules that require owner approval to change. Do not relax
 * them to make an implementation pass; change the implementation or request an approved ADR.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { extractModuleReferences } from '../../scripts/architecture/import-scanner.js'
import {
  buildAliasMap,
  checkFileModuleRefs,
  findApiV1ManifestViolations,
  findForbiddenConductableDeps,
  findForbiddenDshRuntimeDeps,
  resolveRuntimeDependencies,
  type PackageJsonLike,
} from '../../scripts/architecture/manifest-deps.js'

const ROOT = resolve(import.meta.dirname, '../..')

/** The 15 independently installable R1 packages (AGENTS.md + owner decision D315 2027-01-01). Merging/splitting needs owner approval. */
const REQUIRED_PACKAGES = [
  'api-v1', 'session', 'provider-dsh', 'provider-codex', 'provider-claude', 'organization',
  'messaging', 'coordination', 'agent-tools', 'conductor', 'channel-telegram', 'channel-discord',
  'channel-feishu', 'ui', 'bundle',
] as const
const REQUIRED_EXAMPLES = ['provider', 'policy', 'custom-client'] as const
const API = '@conductable/api-v1'
const CHANNELS = ['channel-telegram', 'channel-discord', 'channel-feishu']

interface Pkg {
  dir: string
  rel: string
  json: PackageJsonLike
}

function load(group: string, name: string): Pkg {
  const dir = join(ROOT, group, name)
  return { dir, rel: `${group}/${name}`, json: JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as PackageJsonLike }
}
const packages = REQUIRED_PACKAGES.map(n => load('packages', n))
const examples = REQUIRED_EXAMPLES.filter(n => existsSync(join(ROOT, 'examples', n))).map(n => load('examples', n))
const workspaceNameByDir = new Map<string, string>([...packages, ...examples].map(p => [p.dir, p.json.name]))
const byDir = (n: string) => packages.find(p => p.rel === `packages/${n}`)!
const pluginPackages = packages.filter(p => !['packages/api-v1', 'packages/bundle'].includes(p.rel))

function walk(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap(e => {
    const f = join(dir, e)
    if (e === 'node_modules' || e === 'lib') return []
    return statSync(f).isDirectory() ? walk(f) : [f]
  })
}
const SOURCE = /\.(c|m)?(t|j)sx?$/

describe('workspace shape', () => {
  it('contains exactly the 15 required independent packages', () => {
    const dirs = readdirSync(join(ROOT, 'packages')).filter(d => statSync(join(ROOT, 'packages', d)).isDirectory()).toSorted()
    expect(dirs).toEqual([...REQUIRED_PACKAGES].toSorted())
  })
  it('names packages @conductable/<dir>', () => {
    for (const p of packages) expect(p.json.name, p.rel).toBe(`@conductable/${p.rel.split('/')[1]}`)
  })
  it('ships the provider / policy / custom-client extension examples', () => {
    expect(examples.map(e => e.rel)).toEqual(REQUIRED_EXAMPLES.map(n => `examples/${n}`))
  })
})

describe('compile-time dependency direction', () => {
  it('api-v1 has no runtime dependencies (contracts only, no DSH implementation or database)', () => {
    const api = byDir('api-v1')
    expect(findApiV1ManifestViolations(api.json, api.dir, workspaceNameByDir)).toEqual([])
    expect(findForbiddenConductableDeps(api.json, undefined, api.dir, workspaceNameByDir)).toEqual([])
  })
  it('plugin packages depend on no conductable package other than api-v1 (including pnpm aliases)', () => {
    for (const p of pluginPackages) {
      expect(findForbiddenConductableDeps(p.json, API, p.dir, workspaceNameByDir), p.rel).toEqual([])
    }
  })
  it('examples depend on no conductable package other than api-v1 (including pnpm aliases)', () => {
    for (const e of examples) {
      expect(findForbiddenConductableDeps(e.json, API, e.dir, workspaceNameByDir), e.rel).toEqual([])
    }
  })
  it('bundle composes every plugin package and nothing else', () => {
    const bundle = byDir('bundle')
    const conductableTargets = resolveRuntimeDependencies(bundle.json, bundle.dir, workspaceNameByDir)
      .filter(d => d.target.startsWith('@conductable/'))
      .map(d => d.target)
      .toSorted()
    expect(conductableTargets).toEqual(pluginPackages.map(p => p.json.name).toSorted())
  })
  it('bundle contains no source code (composition only, no business logic)', () => {
    const files = walk(byDir('bundle').dir).filter(f => SOURCE.test(f))
    expect(files.map(f => relative(ROOT, f))).toEqual([])
  })
})

describe('source import rules', () => {
  const apiExports = Object.keys(byDir('api-v1').json.exports ?? {})
    .filter(k => k !== './package.json' && !k.endsWith('.yml'))
    .map(k => (k === '.' ? API : `${API}/${k.slice(2)}`))

  for (const p of [...packages, ...examples]) {
    const files = walk(join(p.dir, 'src')).filter(f => SOURCE.test(f))
    const aliasMap = buildAliasMap(p.json, p.dir, workspaceNameByDir)
    it(`${p.rel}: imports only declared public entry points`, () => {
      const violations: string[] = []
      for (const f of files) {
        const refs = extractModuleReferences(readFileSync(f, 'utf8'), f)
        violations.push(
          ...checkFileModuleRefs(f, refs, {
            rootDir: ROOT,
            pkgDir: p.dir,
            pkgRel: p.rel,
            apiExports,
            aliasMap,
          }),
        )
      }
      expect(violations).toEqual([])
    })
  }
})

describe('DSH plugin manifests', () => {
  const installable = [...pluginPackages, byDir('bundle'), ...examples.filter(e => e.json.dsh)]
  for (const p of installable) {
    it(`${p.rel}: declares dsh.bundle, engines.dsh and ships its patch`, () => {
      const patch = p.json.dsh?.bundle?.patch
      expect(typeof patch, 'dsh.bundle.patch').toBe('string')
      expect(existsSync(join(p.dir, patch as string))).toBe(true)
      expect(p.json.files ?? []).toContain((patch as string).replace(/^\.\//, ''))
      expect(p.json.engines?.dsh, 'engines.dsh').toMatch(/\d+\.\d+/)
      const rows = parseYaml(readFileSync(join(p.dir, patch as string), 'utf8'))
      expect(Array.isArray(rows)).toBe(true)
    })
  }
  for (const p of [...pluginPackages, ...examples.filter(e => e.json.dsh)]) {
    it(`${p.rel}: shares host instances via peer + dev dependency pairs`, () => {
      for (const dep of Object.keys(p.json.peerDependencies ?? {})) {
        // devDependency pins the exact host version for type-checking; the peer range is the runtime contract.
        expect(p.json.devDependencies?.[dep], `${dep} devDependency`).toBeTypeOf('string')
      }
      expect(findForbiddenDshRuntimeDeps(p.json, p.dir, workspaceNameByDir), p.rel).toEqual([])
    })
  }
  it('bundle inserts channel adapters disabled (explicit user opt-in)', () => {
    const rows = parseYaml(readFileSync(join(byDir('bundle').dir, 'cordis.patch.yml'), 'utf8')) as Array<{ insert?: Array<{ name: string; disabled?: boolean }> }>
    const inserted = rows.flatMap(r => r.insert ?? [])
    expect(inserted.map(r => r.name).toSorted()).toEqual(pluginPackages.map(p => p.json.name).toSorted())
    for (const r of inserted) {
      const isChannel = CHANNELS.some(c => r.name === `@conductable/${c}`)
      expect(r.disabled === true, r.name).toBe(isChannel)
    }
  })
})

describe('release hygiene', () => {
  it('no package is publishable before an approved release', () => {
    for (const p of [...packages, ...examples]) expect(p.json.private, p.rel).toBe(true)
  })
})
