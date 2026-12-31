/**
 * Architecture gate (W0, spec pp.10, 12, 14, 16, 17; AGENTS.md "Architecture rules").
 *
 * These tests encode package-boundary rules that require owner approval to change. Do not relax
 * them to make an implementation pass; change the implementation or request an approved ADR.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'

const ROOT = resolve(import.meta.dirname, '../..')

/** The 14 independently installable R1 packages (AGENTS.md). Merging/splitting needs owner approval. */
const REQUIRED_PACKAGES = [
  'api-v1', 'session', 'provider-dsh', 'provider-codex', 'provider-claude', 'organization',
  'messaging', 'coordination', 'agent-tools', 'conductor', 'channel-telegram', 'channel-discord',
  'ui', 'bundle',
] as const
const REQUIRED_EXAMPLES = ['provider', 'policy', 'custom-client'] as const
const API = '@conductable/api-v1'
const CHANNELS = ['channel-telegram', 'channel-discord']

interface Pkg {
  dir: string
  rel: string
  json: {
    name: string
    exports?: Record<string, unknown>
    files?: string[]
    engines?: Record<string, string>
    dsh?: { bundle?: { patch?: string | string[] } }
    dependencies?: Record<string, string>
    peerDependencies?: Record<string, string>
    devDependencies?: Record<string, string>
    optionalDependencies?: Record<string, string>
  }
}

function load(group: string, name: string): Pkg {
  const dir = join(ROOT, group, name)
  return { dir, rel: `${group}/${name}`, json: JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) }
}
const packages = REQUIRED_PACKAGES.map(n => load('packages', n))
const examples = REQUIRED_EXAMPLES.filter(n => existsSync(join(ROOT, 'examples', n))).map(n => load('examples', n))
const byDir = (n: string) => packages.find(p => p.rel === `packages/${n}`)!
const allDeps = (p: Pkg) => ({ ...p.json.dependencies, ...p.json.peerDependencies, ...p.json.optionalDependencies })
const conductableDeps = (p: Pkg) => Object.keys(allDeps(p)).filter(d => d.startsWith('@conductable/'))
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
function importSpecifiers(file: string): string[] {
  const text = readFileSync(file, 'utf8')
  const out: string[] = []
  const re = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|import\s+['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)/g
  for (const m of text.matchAll(re)) out.push((m[1] ?? m[2] ?? m[3] ?? m[4])!)
  return out
}

describe('workspace shape', () => {
  it('contains exactly the 14 required independent packages', () => {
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
    expect(Object.keys(api.json.dependencies ?? {})).toEqual([])
    expect(Object.keys(api.json.peerDependencies ?? {}).filter(d => !d.startsWith('@deepseek-ai/cordis'))).toEqual([])
  })
  it('plugin packages depend on no conductable package other than api-v1', () => {
    for (const p of pluginPackages) {
      expect(conductableDeps(p).filter(d => d !== API), p.rel).toEqual([])
    }
  })
  it('examples depend on no conductable package other than api-v1', () => {
    for (const e of examples) expect(conductableDeps(e).filter(d => d !== API), e.rel).toEqual([])
  })
  it('bundle composes every plugin package and nothing else', () => {
    const bundle = byDir('bundle')
    expect(conductableDeps(bundle).toSorted()).toEqual(pluginPackages.map(p => p.json.name).toSorted())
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
    it(`${p.rel}: imports only declared public entry points`, () => {
      const violations: string[] = []
      for (const f of files) {
        for (const spec of importSpecifiers(f)) {
          const where = `${relative(ROOT, f)} -> ${spec}`
          if (spec.startsWith('.')) {
            const target = resolve(dirname(f), spec)
            if (!(target + sep).startsWith(join(p.dir, 'src') + sep) && target !== join(p.dir, 'src')) violations.push(`${where} (relative import escapes package src)`)
          } else if (spec.startsWith('@conductable/')) {
            if (p.rel === 'packages/api-v1') violations.push(`${where} (api-v1 must not import conductable packages)`)
            else if (!apiExports.includes(spec)) violations.push(`${where} (only ${apiExports.join(', ')} allowed)`)
          } else if (/^@deepseek-ai\/[^/]+\/(src|lib)(\/|$)/.test(spec)) {
            violations.push(`${where} (deep import into DSH internals)`)
          } else if (p.rel === 'packages/api-v1' && !f.endsWith('.test.ts') && !spec.startsWith('node:') && spec !== '@deepseek-ai/cordis') {
            violations.push(`${where} (api-v1 may not import implementation libraries)`)
          }
        }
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
      for (const dep of Object.keys(p.json.dependencies ?? {})) {
        expect(dep.startsWith('@deepseek-ai/'), `${dep} must be a peer, not a dependency`).toBe(false)
      }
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
    for (const p of [...packages, ...examples]) expect((p.json as { private?: boolean }).private, p.rel).toBe(true)
  })
})
