/**
 * R1 Distribution Readiness Contract Tests (`ADR-0014`, `D316`, `R07` / `R08`).
 *
 * NOTHING is published by this suite. Verifies:
 * 1. All 15 npm-bound `@conductable/*` packages (`packages/*`) satisfy ADR-0014 structural
 *    packaging rules (scope, `files`/`exports`, DSH `dsh.bundle.patch` + `engines.dsh`, Cordis
 *    peer range) and accurately report pre-R1 release-gate metadata gaps (`private`, `version`,
 *    `license`, `repository`, `publishConfig`) without flipping `private: true` before owner go.
 * 2. Packing all 15 packages via `pnpm pack` into `artifacts/tmp/` produces clean tarballs with
 *    only declared files and zero tests, fixtures, evidence, private-docs, raw `src/`, secrets,
 *    or local absolute paths (plus negative controls proving the auditor catches leaks).
 * 3. When the packaged DSH CLI binary is available locally, installs all 14 packed DSH plugin
 *    tarballs into a clean disposable DSH test profile via `dsh plugin add <local-tarball>` and
 *    verifies `dsh --profile <name> --dump-config` loads every plugin cleanly.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  auditPackageMetadata,
  packAndAuditR1Packages,
  R1_PUBLISH_PACKAGES,
  resolveDshCliBinary,
  verifyTarballContents,
} from '../../scripts/compat/check-r1-distribution.mjs'
import {
  assertExactConfiguredPlugins,
  parseDumpConfigPluginEntries,
  runDshTarballInstallCheck,
} from '../../scripts/compat/dsh-tarball-install.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '../..')

function makeTempDir(prefix: string): string {
  const base = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${prefix}-`))
}

describe('R1 distribution readiness (ADR-0014 / D316)', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('packs all 15 R1 publishable packages into artifacts/tmp and verifies ADR-0014 metadata and clean tarball contents', () => {
    const outDir = makeTempDir('r1-dist-pack')
    tempDirs.push(outDir)

    const report = packAndAuditR1Packages({ repoRoot: REPO_ROOT, outDir })

    expect(report.missingFromWorkspace).toEqual([])
    expect(report.unexpectedInWorkspace).toEqual([])
    expect(report.packages).toHaveLength(R1_PUBLISH_PACKAGES.length)
    expect(report.totalStructuralErrors).toBe(0)
    expect(report.totalTarballViolations).toBe(0)

    for (const pkg of report.packages) {
      expect(pkg.structuralErrors, `${pkg.name} structural errors`).toEqual([])
      expect(pkg.tarballViolations, `${pkg.name} tarball violations`).toEqual([])
      expect(pkg.tarballFileCount).toBeGreaterThan(0)
      expect(pkg.tarballSha256).toMatch(/^[0-9a-f]{64}$/)
      // Pre-R1 guard: nothing is publishable before explicit owner R1 go (ADR-0014).
      expect(pkg.r1ReleaseGaps.some((g) => g.includes('private=true'))).toBe(true)
    }

    // Root LICENSE exists with standard MIT text and copyright (D323).
    const rootLicense = readFileSync(join(REPO_ROOT, 'LICENSE'), 'utf8')
    expect(rootLicense).toContain('MIT License')
    expect(rootLicense).toContain('Copyright (c) 2027 conductable contributors')

    // Examples remain private pre-release / loopback-only fixtures per ADR-0014, with MIT license + matching LICENSE.
    for (const exDir of readdirSync(join(REPO_ROOT, 'examples'))) {
      const exPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'examples', exDir, 'package.json'), 'utf8')) as {
        private?: boolean
        license?: string
      }
      expect(exPkg.private, `examples/${exDir} must remain private`).toBe(true)
      expect(exPkg.license, `examples/${exDir} must declare MIT license`).toBe('MIT')
      expect(readFileSync(join(REPO_ROOT, 'examples', exDir, 'LICENSE'), 'utf8')).toBe(rootLicense)
    }
  }, 60_000)

  it('rejects tarballs with missing entry points, extensionless secret canaries, cross-OS local paths, or forbidden files', () => {
    const workDir = makeTempDir('r1-dist-neg')
    tempDirs.push(workDir)
    const stagePkg = join(workDir, 'package')
    mkdirSync(join(stagePkg, 'lib'), { recursive: true })
    mkdirSync(join(stagePkg, 'fixtures'), { recursive: true })
    mkdirSync(join(stagePkg, 'private-docs'), { recursive: true })

    writeFileSync(
      join(stagePkg, 'package.json'),
      JSON.stringify({
        name: '@conductable/fake',
        version: '0.0.0',
        main: 'lib/index.js',
        types: 'lib/index.d.ts',
        exports: { '.': { types: './lib/index.d.ts', default: './lib/index.js' } },
      }),
    )
    writeFileSync(join(stagePkg, 'README.md'), 'ok\n')
    const syntheticMacPath = ['', 'Users', 'alice', 'secret'].join('/')
    const syntheticLinuxPath = ['', 'home', 'alice', 'project', 'sample'].join('/')
    const syntheticWinPath = ['C:', 'Users', 'alice', 'project'].join('\\')
    const syntheticNpmToken = ['npm', '0'.repeat(24)].join('_')
    // Intentionally omit lib/index.js and lib/index.d.ts while keeping lib/ present.
    // Put each platform's local path in its own file so no platform match can mask another.
    writeFileSync(join(stagePkg, 'lib/other.js'), `export const mac = "${syntheticMacPath}"\n`)
    writeFileSync(join(stagePkg, 'lib/linux-path.js'), `export const linux = "${syntheticLinuxPath}"\n`)
    writeFileSync(join(stagePkg, 'lib/win-path.js'), `export const win = ${JSON.stringify(syntheticWinPath)}\n`)
    writeFileSync(join(stagePkg, 'lib/NOTICE'), `canary=${syntheticNpmToken}\n`)
    writeFileSync(join(stagePkg, 'lib/index.test.js'), 'export const t = 1\n')
    writeFileSync(join(stagePkg, 'fixtures/leak.json'), '{}\n')
    writeFileSync(join(stagePkg, 'private-docs/internal.md'), 'internal\n')
    writeFileSync(join(stagePkg, 'undeclared.txt'), 'nope\n')

    const badTar = join(workDir, 'bad.tgz')
    execFileSync('tar', ['-czf', badTar, '-C', workDir, 'package'])

    const audit = verifyTarballContents(badTar, ['lib', 'README.md'], readFileSync(join(REPO_ROOT, 'LICENSE'), 'utf8'))
    expect(audit.violations.some((v) => v.includes('missing packed LICENSE file'))).toBe(true)
    expect(audit.violations.some((v) => v.includes('missing packed entry target: lib/index.js'))).toBe(true)
    expect(audit.violations.some((v) => v.includes('missing packed entry target: lib/index.d.ts'))).toBe(true)
    expect(audit.violations.some((v) => v.includes('forbidden test file'))).toBe(true)
    expect(audit.violations.some((v) => v.includes('forbidden fixtures path'))).toBe(true)
    expect(audit.violations.some((v) => v.includes('forbidden private-docs path'))).toBe(true)
    expect(audit.violations.some((v) => v.includes('undeclared file in tarball: undeclared.txt'))).toBe(true)
    expect(audit.violations.some((v) => v.includes('forbidden npm token found in lib/NOTICE'))).toBe(true)
    expect(audit.violations.some((v) => v.includes('forbidden local absolute path found in lib/other.js'))).toBe(true)
    expect(audit.violations.some((v) => v.includes('forbidden local absolute path found in lib/linux-path.js'))).toBe(true)
    expect(audit.violations.some((v) => v.includes('forbidden local absolute path found in lib/win-path.js'))).toBe(true)

    // Drifted LICENSE in tarball is rejected against root LICENSE.
    writeFileSync(join(stagePkg, 'LICENSE'), 'Drifted license text\n')
    const driftedTar = join(workDir, 'drifted-license.tgz')
    execFileSync('tar', ['-czf', driftedTar, '-C', workDir, 'package'])
    const driftedAudit = verifyTarballContents(
      driftedTar,
      ['lib', 'README.md'],
      readFileSync(join(REPO_ROOT, 'LICENSE'), 'utf8'),
    )
    expect(driftedAudit.violations.some((v) => v.includes('packed LICENSE does not match root LICENSE'))).toBe(true)

    // Metadata audit rejects missing or mismatched repository field, non-MIT license, and missing LICENSE.
    const badMetaDir = join(workDir, 'api-v1')
    mkdirSync(join(badMetaDir, 'lib'), { recursive: true })
    writeFileSync(
      join(badMetaDir, 'package.json'),
      JSON.stringify({
        name: '@conductable/api-v1',
        version: '0.0.0',
        private: true,
        license: 'UNLICENSED',
        files: ['lib'],
        exports: { '.': './lib/index.js' },
      }),
    )
    const missingRepo = auditPackageMetadata(badMetaDir, undefined, readFileSync(join(REPO_ROOT, 'LICENSE'), 'utf8'))
    expect(missingRepo.structuralErrors.some((e) => e.includes('repository must be'))).toBe(true)
    expect(missingRepo.structuralErrors.some((e) => e.includes('license must be "MIT"'))).toBe(true)
    expect(missingRepo.structuralErrors.some((e) => e.includes('missing LICENSE file'))).toBe(true)

    writeFileSync(
      join(badMetaDir, 'package.json'),
      JSON.stringify({
        name: '@conductable/api-v1',
        version: '0.0.0',
        private: true,
        license: 'UNLICENSED',
        repository: {
          type: 'git',
          url: 'https://github.com/windingwind/conductable.git',
          directory: 'packages/wrong-dir',
        },
        files: ['lib'],
        exports: { '.': './lib/index.js' },
      }),
    )
    const wrongRepoDir = auditPackageMetadata(badMetaDir)
    expect(wrongRepoDir.structuralErrors.some((e) => e.includes('packages/api-v1'))).toBe(true)

    // Dump-config parser rejects wrong-suffix IDs and wrong package names on the same entry,
    // while accepting exact (id, name) pairs even when disabled: true.
    const parsedBad = parseDumpConfigPluginEntries(
      'plugins:\n  - id: conductable-session-old\n    name: "@conductable/session"\n  - id: conductable-ui\n    name: "other-pkg"\n',
    )
    expect(() =>
      assertExactConfiguredPlugins(parsedBad, [{ id: 'conductable-session', name: '@conductable/session' }]),
    ).toThrow(/conductable-session/)
    expect(() =>
      assertExactConfiguredPlugins(parsedBad, [{ id: 'conductable-ui', name: '@conductable/ui' }]),
    ).toThrow(/conductable-ui/)

    const parsedDisabled = parseDumpConfigPluginEntries(
      '- id: conductable-channel-feishu\n  name: "@conductable/channel-feishu"\n  disabled: true\n',
    )
    expect(() =>
      assertExactConfiguredPlugins(parsedDisabled, [
        { id: 'conductable-channel-feishu', name: '@conductable/channel-feishu' },
      ]),
    ).not.toThrow()
  })

  it('installs standalone plugin tarballs and @conductable/bundle separately into clean disposable DSH profiles when DSH CLI is present, and reports explicit NOT_VERIFIED when absent', async () => {
    // Always verify absent-CLI path returns explicit NOT_VERIFIED (never PASS).
    const absentRes = await runDshTarballInstallCheck({
      dshCli: null,
      packedPackages: [],
      workDir: join(REPO_ROOT, 'artifacts/tmp/unused-absent-dsh'),
    })
    expect(absentRes.status).toBe('NOT_VERIFIED')
    expect(absentRes.verificationScope).toBe('configuration')

    const dshCli = resolveDshCliBinary()
    if (!dshCli) {
      return
    }

    const workDir = makeTempDir('r1-dist-dsh')
    tempDirs.push(workDir)
    const packDir = join(workDir, 'packed')
    const report = packAndAuditR1Packages({ repoRoot: REPO_ROOT, outDir: packDir })
    expect(report.totalStructuralErrors).toBe(0)
    expect(report.totalTarballViolations).toBe(0)

    const installed = await runDshTarballInstallCheck({
      dshCli,
      packedPackages: report.packages,
      workDir: join(workDir, 'profile-run'),
    })
    expect(installed.status).toBe('PASS')
    if (installed.status !== 'PASS' || !('profiles' in installed)) return
    expect(installed.verificationScope).toBe('configuration')
    expect(installed.profiles).toEqual(['r1-standalone-check', 'r1-bundle-check'])
    expect(installed.installedTarballCount).toBe(14)
    expect(installed.configuredPlugins).toHaveLength(13)
    expect(installed.configuredPlugins).toContainEqual({
      id: 'conductable-session',
      name: '@conductable/session',
    })
    expect(installed.configuredPlugins).toContainEqual({
      id: 'conductable-channel-feishu',
      name: '@conductable/channel-feishu',
    })
  }, 180_000)
})
