/**
 * Behaviour tests for ADR-0014 §2 (`INSTALL-01`) two-axis negative version-negotiation fixtures:
 * 1. Host support matrix (`engines.dsh` + `@deepseek-ai/cordis` peer range) with SemVer prerelease
 *    eligibility matching `tests/compat/host-compat.ts`.
 * 2. Installable negative fixture whose real Cordis `apply(ctx)` attempts `apiRange: '^2.0.0'`
 *    registration on `conductableSessionV1`, observing `UNSUPPORTED` while healthy v1 providers stay active.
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

  it('rejects next-minor prerelease 0.5.0-alpha.1 against >=0.4.1-alpha.1 <0.5.0 (SemVer prerelease eligibility)', () => {
    expect(satisfiesSemverRange('0.5.0-alpha.1', '>=0.4.1-alpha.1 <0.5.0')).toBe(false)
    expect(checkPackageHostEngine({ engines: { dsh: '>=0.4.1-alpha.1 <0.5.0' } }, '0.5.0-alpha.1'))
      .toMatchObject({ ok: false, error: { code: 'UNSUPPORTED', component: 'dsh' } })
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

  it('reads and validates the host probe report inside workDir and rejects escaping symlinks', async () => {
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

    const reportPath = join(workDir, 'probe.json')
    writeFileSync(reportPath, JSON.stringify({
      activatedInHost: true,
      errorCode: 'UNSUPPORTED',
      healthyProviderRegistered: true,
      negProviderAbsent: true,
      dshProviderActive: true,
    }))
    expect(readHostApiRangeProbeReport(reportPath, workDir)).toMatchObject({
      ok: true,
      errorCode: 'UNSUPPORTED',
      dshProviderActive: true,
    })
  })
})
