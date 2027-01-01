/**
 * Behaviour tests for ADR-0014 §2 (`INSTALL-01`) two-axis negative version-negotiation fixtures:
 * 1. Host support matrix (`engines.dsh` + `@deepseek-ai/cordis` peer range) with SemVer parity.
 * 2. Host `dsh plugin add` refusal probe separating add cause from cleanup failures.
 * 3. Installable negative fixture whose real Cordis `apply(ctx)` attempts `apiRange: '^2.0.0'`
 *    registration on `conductableSessionV1`, plus strict Desktop probe report validation.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  NEG_APIRANGE_PKG_NAME,
  NEG_HOST_PKG_NAME,
  checkPackageHostEngine,
  createIncompatibleApiRangeTarball,
  createIncompatibleHostTarball,
  probeIncompatibleHostInstall,
  readHostApiRangeProbeReport,
  satisfiesSemverRange,
  verifyPluginApplyApiRangeRefusal,
} from './install-neg-fixtures.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('checkPackageHostEngine and satisfiesSemverRange (ADR-0014 §2 Axis 1)', () => {
  it('accepts pinned DSH 0.4.1-alpha.1 and Cordis 4.3.1-alpha.1 against pinned ranges', () => {
    expect(checkPackageHostEngine(
      { engines: { dsh: '>=0.4.1-alpha.1 <0.5.0' }, peerDependencies: { '@deepseek-ai/cordis': '~4.3.1-alpha.1' } },
      '0.4.1-alpha.1',
      '4.3.1-alpha.1',
    )).toEqual({ ok: true })
  })

  it('matches tests/compat/host-compat.ts on prerelease eligibility, ^0.0.x, ~ upper prerelease, and +build metadata', () => {
    expect(satisfiesSemverRange('0.5.0-alpha.1', '>=0.4.1-alpha.1 <0.5.0')).toBe(false)
    expect(satisfiesSemverRange('0.0.4', '^0.0.3')).toBe(false)
    expect(satisfiesSemverRange('0.0.3', '^0.0.3')).toBe(true)
    expect(satisfiesSemverRange('0.5.0-alpha.1', '~0.4.1 >=0.5.0-alpha.1')).toBe(false)
    expect(satisfiesSemverRange('0.4.1-alpha.1+build', '>=0.4.1-alpha.1 <0.5.0')).toBe(true)
  })

  it('refuses incompatible engines.dsh >=0.5.0 and incompatible @deepseek-ai/cordis peer with UNSUPPORTED', () => {
    expect(checkPackageHostEngine({ engines: { dsh: '>=0.5.0' } }, '0.4.1-alpha.1')).toEqual({
      ok: false,
      error: { code: 'UNSUPPORTED', component: 'dsh', requiredRange: '>=0.5.0', actualVersion: '0.4.1-alpha.1' },
    })
    expect(checkPackageHostEngine(
      { engines: { dsh: '>=0.4.1-alpha.1 <0.5.0' }, peerDependencies: { '@deepseek-ai/cordis': '~4.3.1-alpha.1' } },
      '0.4.1-alpha.1',
      '4.4.0',
    )).toEqual({
      ok: false,
      error: { code: 'UNSUPPORTED', component: '@deepseek-ai/cordis', requiredRange: '~4.3.1-alpha.1', actualVersion: '4.4.0' },
    })
  })

  it('refuses missing or malformed engines.dsh / host version deterministically', () => {
    expect(checkPackageHostEngine({ engines: {} }, '0.4.1-alpha.1')).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED', component: 'dsh' } })
    expect(checkPackageHostEngine({ engines: { dsh: '>=0.4.1-alpha.1' } }, 'not-a-semver')).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED', component: 'dsh' } })
  })
})

describe('probeIncompatibleHostInstall', () => {
  it('counts refusal only when add fails with a specific DSH refusal diagnostic for the fixture and range', async () => {
    const realDshRefusal = [
      'dsh: installation rejected: Plugin @conductable/install-neg-host@0.0.0 is incompatible with dsh 0.4.1-alpha.1: requirements {"engines.dsh":">=0.5.0"}.',
      'dsh: to accept the risk, run: dsh plugin --profile desktop allow-version @conductable/install-neg-host@0.0.0 --dsh-version 0.4.1-alpha.1 --accept-risk',
    ].join('\n')
    const res = await probeIncompatibleHostInstall({
      addNegHost: async () => ({ ok: false, output: realDshRefusal }),
      removeNegHost: async () => { throw new Error('should not be called') },
      expected: { dshVersion: '0.4.1-alpha.1' },
    })
    expect(res).toEqual({ refusedByHost: true, reason: 'engine-incompatible', cleanupOk: true })
  })

  it('rejects generic Node/pnpm engine errors, mixed WARN/INFO+error lines, wrong DSH version, and unrelated range mentions', async () => {
    const ambiguousOutputs = [
      'ECONNREFUSED 127.0.0.1',
      'ERR_PNPM_UNSUPPORTED_ENGINE Unsupported environment (bad pnpm and/or Node.js version)',
      'WARN Unsupported engine: wanted: {"node":">=26"}\nERR_PNPM_FETCH_503 Service Unavailable',
      'WARN engines.dsh >=0.5.0\nERR_PNPM_FETCH_503 Service Unavailable',
      'Unable to download dependency foo@>=0.5.0',
      'INFO @conductable/install-neg-host@0.0.0 engines.dsh >=0.5.0\nERR_PNPM_UNSUPPORTED_ENGINE Unsupported environment (bad Node.js version)',
      'dsh: installation rejected: Plugin @conductable/install-neg-host@0.0.0 is incompatible with dsh 0.3.0: requirements {"engines.dsh":">=0.5.0"}.',
      'dsh: @conductable/install-neg-host@0.0.0 is incompatible with DSH 0.4.1-alpha.1.1 (engines.dsh >=0.5.0)',
      'dsh: @conductable/install-neg-host@0.0.0-beta.1 is incompatible with DSH 0.4.1-alpha.1 (engines.dsh >=0.5.0)',
      'dsh: installation rejected: Plugin @conductable/install-neg-host@0.0.0 is incompatible with dsh 0.4.1-alpha.1.1: requirements {"engines.dsh":">=0.5.0"}.',
      'dsh: installation rejected: Plugin @conductable/install-neg-host@0.0.0-beta.1 is incompatible with dsh 0.4.1-alpha.1: requirements {"engines.dsh":">=0.5.0"}.',
    ]
    for (const output of ambiguousOutputs) {
      const res = await probeIncompatibleHostInstall({
        addNegHost: async () => ({ ok: false, output }),
        removeNegHost: async () => {},
        expected: { dshVersion: '0.4.1-alpha.1' },
      })
      expect(res, `output=${output}`).toEqual({ refusedByHost: false, reason: 'unrelated-add-error', cleanupOk: true })
    }
  })

  it('does not count a successful add followed by a failed remove as a host engine refusal', async () => {
    const res = await probeIncompatibleHostInstall({
      addNegHost: async () => ({ ok: true, output: 'added' }),
      removeNegHost: async () => { throw new Error('remove failed') },
    })
    expect(res).toEqual({ refusedByHost: false, reason: 'accepted-by-host', cleanupOk: false })
  })
})

describe('negative fixture tarballs and plugin apply(ctx) runtime refusal (ADR-0014 §2 Axis 2)', () => {
  it('packs an incompatible-host tarball (>=0.5.0) with SHA-256 digest', () => {
    const scratch = makeTempDir('install-neg-host-')
    const dest = join(scratch, 'neg-host.tgz')
    const built = createIncompatibleHostTarball(dest, scratch)
    expect(existsSync(built.tarballPath)).toBe(true)
    expect(built.pkgJson.name).toBe(NEG_HOST_PKG_NAME)
    expect(built.pkgJson.engines.dsh).toBe('>=0.5.0')
    expect(built.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(checkPackageHostEngine(built.pkgJson, '0.4.1-alpha.1')).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED', component: 'dsh' } })
  })

  it('packs an installable apiRange fixture whose real apply(ctx) hits UNSUPPORTED on conductableSessionV1 while healthy v1 stays active', async () => {
    const workDir = makeTempDir('install-neg-api-')
    const dest = join(workDir, 'neg-api.tgz')
    const built = createIncompatibleApiRangeTarball(dest, workDir)
    expect(built.pkgJson.name).toBe(NEG_APIRANGE_PKG_NAME)
    expect(checkPackageHostEngine(built.pkgJson, '0.4.1-alpha.1', '4.3.1-alpha.1')).toEqual({ ok: true })

    const profileDir = join(workDir, 'profile')
    const negPkgDir = join(profileDir, 'node_modules', '@conductable', 'install-neg-apirange')
    mkdirSync(negPkgDir, { recursive: true })
    execFileSync('tar', ['-xzf', dest, '--strip-components=1', '-C', negPkgDir])

    const result = await verifyPluginApplyApiRangeRefusal({
      profileDir,
      workDir,
      sessionModulePath: join(REPO_ROOT, 'packages', 'session', 'lib', 'index.js'),
    })
    expect(result).toMatchObject({
      ok: true,
      activatedInHost: true,
      errorCode: 'UNSUPPORTED',
      healthyProviderRegistered: true,
      negProviderAbsent: true,
    })
  })

  it('enforces dshProviderActive=true and prevents spoofed ok=true in readHostApiRangeProbeReport', async () => {
    const outsideDir = makeTempDir('install-neg-outside-')
    const workDir = makeTempDir('install-neg-work-')
    const profileDir = join(workDir, 'profile')
    const nmConductable = join(profileDir, 'node_modules', '@conductable')
    mkdirSync(nmConductable, { recursive: true })
    symlinkSync(outsideDir, join(nmConductable, 'install-neg-apirange'))

    await expect(verifyPluginApplyApiRangeRefusal({
      profileDir,
      workDir,
      sessionModulePath: join(REPO_ROOT, 'packages', 'session', 'lib', 'index.js'),
    })).rejects.toThrow(/must be inside workDir/i)

    const validPath = join(workDir, 'valid.json')
    writeFileSync(validPath, JSON.stringify({
      activatedInHost: true,
      errorCode: 'UNSUPPORTED',
      healthyProviderRegistered: true,
      negProviderAbsent: true,
      dshProviderActive: true,
      cordisVersion: '4.3.1-alpha.1',
    }))
    expect(readHostApiRangeProbeReport(validPath, workDir)).toMatchObject({
      ok: true,
      errorCode: 'UNSUPPORTED',
      dshProviderActive: true,
      cordisVersion: '4.3.1-alpha.1',
    })

    // Inactive real provider must fail ok
    const inactiveDshPath = join(workDir, 'inactive-dsh.json')
    writeFileSync(inactiveDshPath, JSON.stringify({
      activatedInHost: true,
      errorCode: 'UNSUPPORTED',
      healthyProviderRegistered: true,
      negProviderAbsent: true,
      dshProviderActive: false,
    }))
    expect(readHostApiRangeProbeReport(inactiveDshPath, workDir).ok).toBe(false)

    // Spoofed ok=true with wrong errorCode must fail ok
    const spoofedPath = join(workDir, 'spoofed.json')
    writeFileSync(spoofedPath, JSON.stringify({ ok: true, errorCode: 'OTHER' }))
    expect(readHostApiRangeProbeReport(spoofedPath, workDir).ok).toBe(false)
  })
})
