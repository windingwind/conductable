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
  installAndVerifyTarballsInDshProfile,
  packAndAuditR1Packages,
  R1_PUBLISH_PACKAGES,
  resolveDshCliBinary,
  verifyTarballContents,
} from '../../scripts/compat/check-r1-distribution.mjs'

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

    // Examples remain private pre-release / loopback-only fixtures per ADR-0014.
    for (const exDir of readdirSync(join(REPO_ROOT, 'examples'))) {
      const exPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'examples', exDir, 'package.json'), 'utf8')) as {
        private?: boolean
      }
      expect(exPkg.private, `examples/${exDir} must remain private`).toBe(true)
    }
  }, 60_000)

  it('rejects tarballs containing tests, fixtures, private-docs, undeclared files, secrets, or local paths', () => {
    const workDir = makeTempDir('r1-dist-neg')
    tempDirs.push(workDir)
    const stagePkg = join(workDir, 'package')
    mkdirSync(join(stagePkg, 'lib'), { recursive: true })
    mkdirSync(join(stagePkg, 'fixtures'), { recursive: true })
    mkdirSync(join(stagePkg, 'private-docs'), { recursive: true })

    writeFileSync(join(stagePkg, 'package.json'), JSON.stringify({ name: '@conductable/fake', version: '0.0.0' }))
    writeFileSync(join(stagePkg, 'README.md'), 'ok\n')
    const syntheticLocalPath = ['', 'Users', 'alice', 'secret'].join('/')
    const syntheticNpmToken = ['npm', '0'.repeat(24)].join('_')
    writeFileSync(join(stagePkg, 'lib/index.js'), `export const path = "${syntheticLocalPath}"\n`)
    writeFileSync(join(stagePkg, 'lib/index.test.js'), `export const value = "${syntheticNpmToken}"\n`)
    writeFileSync(join(stagePkg, 'fixtures/leak.json'), '{}\n')
    writeFileSync(join(stagePkg, 'private-docs/internal.md'), 'internal\n')
    writeFileSync(join(stagePkg, 'undeclared.txt'), 'nope\n')

    const badTar = join(workDir, 'bad.tgz')
    execFileSync('tar', ['-czf', badTar, '-C', workDir, 'package'])

    const audit = verifyTarballContents(badTar, ['lib', 'README.md'])
    expect(audit.violations.some((v) => v.includes('forbidden test file'))).toBe(true)
    expect(audit.violations.some((v) => v.includes('forbidden fixtures path'))).toBe(true)
    expect(audit.violations.some((v) => v.includes('forbidden private-docs path'))).toBe(true)
    expect(audit.violations.some((v) => v.includes('undeclared file in tarball: undeclared.txt'))).toBe(true)
    expect(audit.violations.some((v) => v.includes('forbidden npm token'))).toBe(true)
    expect(audit.violations.some((v) => v.includes('forbidden local absolute path'))).toBe(true)
  })

  it('installs every packed DSH plugin tarball into a clean disposable DSH profile via dsh plugin add and verifies it loads', async () => {
    const dshCli = resolveDshCliBinary()
    if (!dshCli) {
      // Linux CI runners do not install DSH Desktop (A-L6-01); live DSH install is NOT_VERIFIED here.
      expect(dshCli).toBeNull()
      return
    }

    const workDir = makeTempDir('r1-dist-dsh')
    tempDirs.push(workDir)
    const packDir = join(workDir, 'packed')
    const report = packAndAuditR1Packages({ repoRoot: REPO_ROOT, outDir: packDir })
    expect(report.totalStructuralErrors).toBe(0)
    expect(report.totalTarballViolations).toBe(0)

    const installed = await installAndVerifyTarballsInDshProfile({
      dshCli,
      packedPackages: report.packages,
      workDir: join(workDir, 'profile-run'),
    })
    expect(installed.installedTarballCount).toBe(14)
    expect(installed.verifiedPluginIds).toHaveLength(13)
    expect(installed.verifiedPluginIds).toContain('conductable-session')
    expect(installed.verifiedPluginIds).toContain('conductable-channel-feishu')
  }, 180_000)
})
