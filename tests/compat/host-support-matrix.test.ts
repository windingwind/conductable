/**
 * R08 Compatibility Gate — Host Support Matrix (`COMP-01`, spec p.36).
 * Emits evidence manifest `artifacts/evidence/COMP-01/` (renamed from `COMP-HOST` to match spec row `COMP-01`).
 *
 * Verifies:
 * 1. Pinned DSH Desktop & CLI versions, `@deepseek-ai/cordis` declared + installed version/peer
 *    range, Node version, invoking pnpm version, and platform match `docs/upstream-matrix.md` and
 *    the runtime they are tested on.
 * 2. The `tests/compat/host-compat.ts` validator refuses unsupported or malformed host DSH /
 *    Cordis / Node / platform combinations deterministically with a structured `ConductableErrorV1`
 *    (`code: 'UNSUPPORTED'`).
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isConductableErrorV1 } from '../../packages/api-v1/src/common/index.js'
import { afterAll, describe, expect, it } from 'vitest'
import { detectRuntimePnpmVersion, emitCompatEvidence } from './compat-evidence.js'
import { checkHostCompatibility, parseUpstreamMatrixDoc, satisfiesHostRange } from './host-compat.js'

const ROOT = resolve(import.meta.dirname, '../..')
const SUPPORTED_TEST_PLATFORMS = ['darwin', 'linux'] as const

interface PackageManifest {
  readonly name: string
  readonly version?: string
  readonly packageManager?: string
  readonly engines?: Record<string, string>
  readonly peerDependencies?: Record<string, string>
  readonly devDependencies?: Record<string, string>
  readonly dsh?: { readonly bundle?: { readonly patch?: string | string[] } }
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T
}

function loadInstallablePackages(): Array<{ rel: string; json: PackageManifest }> {
  const out: Array<{ rel: string; json: PackageManifest }> = []
  for (const group of ['packages', 'examples'] as const) {
    const base = join(ROOT, group)
    for (const dir of readdirSync(base).toSorted()) {
      const full = join(base, dir)
      if (!statSync(full).isDirectory()) continue
      const pkgPath = join(full, 'package.json')
      if (!existsSync(pkgPath)) continue
      const json = readJson<PackageManifest>(pkgPath)
      if (json.dsh) out.push({ rel: `${group}/${dir}`, json })
    }
  }
  return out
}

const matrix = parseUpstreamMatrixDoc(readFileSync(join(ROOT, 'docs/upstream-matrix.md'), 'utf8'))
const rootPkg = readJson<PackageManifest>(join(ROOT, 'package.json'))
const installedCordis = readJson<PackageManifest>(join(ROOT, 'node_modules/@deepseek-ai/cordis/package.json'))
const dotNodeVersion = readFileSync(join(ROOT, '.node-version'), 'utf8').trim()
const installables = loadInstallablePackages()

let hostMatrixPassed = 0
const HOST_MATRIX_EXPECTED = 15
let dshCliChecked = false
let detectedDshCliVersion: string | null = null

afterAll(() => {
  const status = hostMatrixPassed === HOST_MATRIX_EXPECTED ? 'PASS' : 'FAIL'
  emitCompatEvidence({
    requirement: 'R07',
    test: 'COMP-01',
    status,
    command: 'corepack pnpm test:compat',
    expected: {
      alignedInstallablePackages: installables.length,
      pinnedDshCliVersion: matrix.dshCliVersion,
      pinnedDshRange: matrix.dshRange,
      pinnedCordisVersion: matrix.cordisVersion,
      pinnedPnpmVersion: matrix.pnpmVersion,
      unsupportedCasesRefused: 12,
      totalCases: HOST_MATRIX_EXPECTED,
    },
    actual: {
      passedCases: hostMatrixPassed,
      dshCliChecked,
      detectedDshCliVersion,
      detectedCordisVersion: installedCordis.version ?? null,
      detectedPnpmVersion: detectRuntimePnpmVersion(),
      detectedNodeVersion: process.versions.node,
      platform: process.platform,
    },
    notes: status === 'PASS'
      ? (dshCliChecked
        ? 'Host support matrix alignment (including installed DSH CLI --version) and structured UNSUPPORTED validator checks passed.'
        : 'Host support matrix alignment and structured UNSUPPORTED validator checks passed; local DSH CLI binary not present on this runner (dshCliChecked=false).')
      : `Host support matrix compatibility check failed (${hostMatrixPassed}/${HOST_MATRIX_EXPECTED} cases passed; dshCliChecked=${String(dshCliChecked)}).`,
  })
})

describe('R08 host support matrix alignment', () => {
  it('aligns .node-version, root package.json, installed cordis, and invoking runtime with docs/upstream-matrix.md', () => {
    expect(dotNodeVersion).toBe(matrix.nodeVersion)
    expect(rootPkg.packageManager).toBe(`pnpm@${matrix.pnpmVersion}`)
    expect(detectRuntimePnpmVersion(), 'invoking pnpm version').toBe(matrix.pnpmVersion)
    expect(rootPkg.devDependencies?.['@deepseek-ai/cordis'], 'root devDependency cordis').toBe(matrix.cordisVersion)
    expect(installedCordis.version, 'installed node_modules/@deepseek-ai/cordis version').toBe(matrix.cordisVersion)
    expect(matrix.dshCliVersion).toBe(matrix.dshDesktopVersion)

    const nodeRange = rootPkg.engines?.['node']
    expect(nodeRange, 'root engines.node').toBeTypeOf('string')
    expect(satisfiesHostRange(dotNodeVersion, nodeRange!)).toBe(true)
    expect(satisfiesHostRange(process.versions.node, nodeRange!)).toBe(true)
    expect(SUPPORTED_TEST_PLATFORMS).toContain(process.platform)
    expect(matrix.desktopPlatform).toContain('macOS')
    hostMatrixPassed += 1
  })

  it('aligns every installable package engines.dsh and @deepseek-ai/cordis peer/dev pins with docs', () => {
    expect(installables.length).toBeGreaterThanOrEqual(14)
    for (const pkg of installables) {
      expect(pkg.json.engines?.['dsh'], `${pkg.rel} engines.dsh`).toBe(matrix.dshRange)
      expect(satisfiesHostRange(matrix.dshDesktopVersion, pkg.json.engines!['dsh']!), `${pkg.rel} satisfies pinned DSH Desktop`).toBe(true)
      expect(satisfiesHostRange(matrix.dshCliVersion, pkg.json.engines!['dsh']!), `${pkg.rel} satisfies pinned DSH CLI`).toBe(true)
      if (pkg.json.peerDependencies?.['@deepseek-ai/cordis'] !== undefined) {
        expect(pkg.json.peerDependencies['@deepseek-ai/cordis'], `${pkg.rel} cordis peer`).toBe(matrix.cordisPeerRange)
        expect(pkg.json.devDependencies?.['@deepseek-ai/cordis'], `${pkg.rel} cordis dev`).toBe(matrix.cordisVersion)
        expect(satisfiesHostRange(installedCordis.version!, pkg.json.peerDependencies['@deepseek-ai/cordis'])).toBe(true)
      }
    }
    hostMatrixPassed += 1
  })

  it('accepts the pinned host matrix and matches local DSH CLI when installed', () => {
    const nodeRange = rootPkg.engines!['node']!
    const res = checkHostCompatibility({
      dshVersion: matrix.dshCliVersion,
      cordisVersion: installedCordis.version!,
      nodeVersion: process.versions.node,
      platform: process.platform,
      requirements: {
        dshRange: matrix.dshRange,
        cordisPeerRange: matrix.cordisPeerRange,
        nodeRange,
        supportedPlatforms: SUPPORTED_TEST_PLATFORMS,
      },
    })
    expect(res).toEqual({ ok: true, value: { compatible: true } })

    const dshCli = process.env['DSH_CLI'] ?? '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
    if (existsSync(dshCli)) {
      dshCliChecked = true
      const cliOut = execFileSync(dshCli, ['--version'], { encoding: 'utf8' }).trim()
      const versionMatch = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(cliOut)
      detectedDshCliVersion = versionMatch?.[1] ?? null
      expect(detectedDshCliVersion, `dsh --version output: ${cliOut}`).toBe(matrix.dshCliVersion)
      expect(satisfiesHostRange(detectedDshCliVersion!, matrix.dshRange)).toBe(true)
    }
    hostMatrixPassed += 1
  })
})

describe('R08 host-compat validator: unsupported version refusal (structured error)', () => {
  const baseRequirements = {
    dshRange: matrix.dshRange,
    cordisPeerRange: matrix.cordisPeerRange,
    nodeRange: rootPkg.engines!['node']!,
    supportedPlatforms: SUPPORTED_TEST_PLATFORMS,
  }

  const unsupportedCases: ReadonlyArray<{
    label: string
    override: Partial<{ dshVersion: string; cordisVersion: string; nodeVersion: string; platform: string }>
    expectedComponent: string
  }> = [
    { label: 'older DSH minor (0.4.0)', override: { dshVersion: '0.4.0' }, expectedComponent: 'dsh' },
    { label: 'older DSH prerelease (0.4.1-alpha.0)', override: { dshVersion: '0.4.1-alpha.0' }, expectedComponent: 'dsh' },
    { label: 'next-minor DSH prerelease (0.5.0-alpha.1)', override: { dshVersion: '0.5.0-alpha.1' }, expectedComponent: 'dsh' },
    { label: 'malformed DSH prerelease leading zero (0.4.1-alpha.01)', override: { dshVersion: '0.4.1-alpha.01' }, expectedComponent: 'dsh' },
    { label: 'unsupported next DSH minor (0.5.0)', override: { dshVersion: '0.5.0' }, expectedComponent: 'dsh' },
    { label: 'unsupported DSH major (1.0.0)', override: { dshVersion: '1.0.0' }, expectedComponent: 'dsh' },
    { label: 'malformed DSH version string', override: { dshVersion: 'unknown-dev' }, expectedComponent: 'dsh' },
    { label: 'unsupported Cordis version (4.2.0)', override: { cordisVersion: '4.2.0' }, expectedComponent: '@deepseek-ai/cordis' },
    { label: 'next-minor Cordis prerelease (4.4.0-alpha.1)', override: { cordisVersion: '4.4.0-alpha.1' }, expectedComponent: '@deepseek-ai/cordis' },
    { label: 'unsupported Cordis minor (4.4.0)', override: { cordisVersion: '4.4.0' }, expectedComponent: '@deepseek-ai/cordis' },
    { label: 'unsupported Node version (22.12.0)', override: { nodeVersion: '22.12.0' }, expectedComponent: 'node' },
    { label: 'unsupported platform (freebsd)', override: { platform: 'freebsd' }, expectedComponent: 'platform' },
  ]

  for (const tc of unsupportedCases) {
    it(`refuses ${tc.label} with structured UNSUPPORTED ConductableErrorV1`, () => {
      const res = checkHostCompatibility({
        dshVersion: matrix.dshCliVersion,
        cordisVersion: matrix.cordisVersion,
        nodeVersion: matrix.nodeVersion,
        platform: 'darwin',
        ...tc.override,
        requirements: baseRequirements,
      })
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(isConductableErrorV1(res.error)).toBe(true)
        expect(res.error.code).toBe('UNSUPPORTED')
        expect(res.error.detail?.['component']).toBe(tc.expectedComponent)
      }
      hostMatrixPassed += 1
    })
  }
})
