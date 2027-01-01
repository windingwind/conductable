/**
 * Behaviour tests for ADR-0014 §2 (`INSTALL-01`) two-axis negative version-negotiation fixtures:
 * 1. Host support matrix (`engines.dsh`) refusal with structured `UNSUPPORTED` diagnostic.
 * 2. Installable negative fixture whose runtime `ProviderRegistrationV1.apiRange` (`^2.0.0`) is
 *    refused with `UNSUPPORTED` by `@conductable/session` while healthy v1 providers stay registered.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  NEG_APIRANGE_PKG_NAME,
  NEG_HOST_PKG_NAME,
  checkPackageHostEngine,
  createIncompatibleApiRangeTarball,
  createIncompatibleHostTarball,
  verifyRuntimeApiRangeRefusal,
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

describe('checkPackageHostEngine (ADR-0014 §2 Axis 1)', () => {
  it('accepts pinned DSH 0.4.1-alpha.1 against >=0.4.1-alpha.1 <0.5.0', () => {
    expect(checkPackageHostEngine({ engines: { dsh: '>=0.4.1-alpha.1 <0.5.0' } }, '0.4.1-alpha.1')).toEqual({ ok: true })
  })

  it('refuses incompatible engines.dsh >=0.5.0 with structured UNSUPPORTED error', () => {
    const res = checkPackageHostEngine({ engines: { dsh: '>=0.5.0' } }, '0.4.1-alpha.1')
    expect(res).toEqual({
      ok: false,
      error: {
        code: 'UNSUPPORTED',
        component: 'dsh',
        requiredRange: '>=0.5.0',
        actualVersion: '0.4.1-alpha.1',
      },
    })
  })

  it('refuses missing or malformed engines.dsh / host version deterministically', () => {
    expect(checkPackageHostEngine({ engines: {} }, '0.4.1-alpha.1')).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED', component: 'dsh' } })
    expect(checkPackageHostEngine({ engines: { dsh: '>=0.4.1-alpha.1' } }, 'not-a-semver')).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED', component: 'dsh' } })
  })
})

describe('negative fixture tarball builders and runtime apiRange refusal (ADR-0014 §2 Axis 2)', () => {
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

  it('packs an installable apiRange fixture (^2.0.0) that passes host check and is refused by @conductable/session with UNSUPPORTED', async () => {
    const workDir = makeTempDir('install-neg-api-')
    const dest = join(workDir, 'neg-api.tgz')
    const built = createIncompatibleApiRangeTarball(dest, workDir)
    expect(built.pkgJson.name).toBe(NEG_APIRANGE_PKG_NAME)
    // Must pass host engine check so it is installable via dsh plugin add
    expect(checkPackageHostEngine(built.pkgJson, '0.4.1-alpha.1')).toEqual({ ok: true })

    // Stage built @conductable/session and extracted negative fixture inside workDir/profile/node_modules
    const profileDir = join(workDir, 'profile')
    const nmConductable = join(profileDir, 'node_modules', '@conductable')
    mkdirSync(nmConductable, { recursive: true })
    const { execFileSync } = await import('node:child_process')
    const negPkgDir = join(nmConductable, 'install-neg-apirange')
    mkdirSync(negPkgDir, { recursive: true })
    execFileSync('tar', ['-xzf', dest, '--strip-components=1', '-C', negPkgDir])

    const result = await verifyRuntimeApiRangeRefusal({
      profileDir,
      workDir,
      sessionModulePath: join(REPO_ROOT, 'packages', 'session', 'lib', 'index.js'),
    })
    expect(result).toEqual({
      ok: true,
      errorCode: 'UNSUPPORTED',
      healthyProviderStillRegistered: true,
    })
  })

  it('rejects a symlinked negative fixture escaping workDir', async () => {
    const outsideDir = makeTempDir('install-neg-outside-')
    const workDir = makeTempDir('install-neg-work-')
    const profileDir = join(workDir, 'profile')
    const nmConductable = join(profileDir, 'node_modules', '@conductable')
    mkdirSync(nmConductable, { recursive: true })
    symlinkSync(outsideDir, join(nmConductable, 'install-neg-apirange'))

    await expect(verifyRuntimeApiRangeRefusal({
      profileDir,
      workDir,
      sessionModulePath: join(REPO_ROOT, 'packages', 'session', 'lib', 'index.js'),
    })).rejects.toThrow(/must be inside workDir/i)
  })
})
