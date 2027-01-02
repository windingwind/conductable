/**
 * Live `mode=real` E06 scenario probe & deterministic credential-isolation guards
 * (`tests/probes/scenarios/`, R07 / E06, DSH-only).
 *
 * Includes deterministic controls verifying:
 * - Missing `CONDUCTABLE_TEST_DSH_HOME` fails closed with `NOT_VERIFIED`, `credentialsPresent: false`,
 *   `releaseGateEligible: false`, and zero DSH launches.
 * - `copyDshCredentialsReadOnly` rejects `~/.dsh`, direct use of `CONDUCTABLE_TEST_DSH_HOME`,
 *   subdirectories of `CONDUCTABLE_TEST_DSH_HOME`, and symlinked `.credentials.yaml`.
 * - Valid disposable copy sets mode `0700` on host dir and `0600` on `.credentials.yaml` without
 *   writing to the source home.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createIsolatedDshHost } from '../../integration/support/index.js'
import { HarnessIsolationError } from '../support/isolation.js'
import {
  cleanupDisposableDshHost,
  copyDshCredentialsReadOnly,
  preflightDshTestHome,
} from './dsh-home-copy.js'
import { runLiveE06 } from './e06-live-runner.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')

function makeTempDir(prefix: string): string {
  const base = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${prefix}-`))
}

describe('Wave-2 live-tier E06 scenario probe (DSH-only, mode=real)', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('controls: fails closed NOT_VERIFIED without CONDUCTABLE_TEST_DSH_HOME and enforces read-only disposable DSH credential copy', async () => {
    const scratch = makeTempDir('e06-live-controls')
    const evidenceRoot = join(scratch, 'evidence')
    tempDirs.push(scratch)

    // 1. Empty env fails closed with NOT_VERIFIED and releaseGateEligible=false.
    const emptyPreflight = preflightDshTestHome({})
    expect(emptyPreflight.ok).toBe(false)

    const skipped = await runLiveE06({ env: {}, evidenceRoot })
    expect(skipped.status).toBe('NOT_VERIFIED')
    expect(skipped.releaseGateEligible).toBe(false)
    expect(skipped.manifest.mode).toBe('real')
    expect(skipped.manifest.credentialsPresent).toBe(false)
    expect(existsSync(skipped.written.manifestPath)).toBe(true)

    // 2. Fake source DSH home with valid-shaped .credentials.yaml.
    const fakeSource = join(scratch, 'source-dsh-home')
    const disposableDest = join(scratch, 'disposable-dsh-host')
    mkdirSync(fakeSource, { recursive: true })
    mkdirSync(disposableDest, { recursive: true })
    const credsContent = 'records:\n  deepseek-account/test:\n    payload:\n      token: dummy-control-token\n'
    writeFileSync(join(fakeSource, '.credentials.yaml'), credsContent, 'utf8')
    const sourceBeforeEntries = readdirSync(fakeSource).toSorted()

    // Rejects ~/.dsh, direct source home, and subdirectory of source home.
    const ownerDsh = join(homedir(), '.dsh')
    expect(() => copyDshCredentialsReadOnly(fakeSource, ownerDsh, { CONDUCTABLE_TEST_DSH_HOME: fakeSource })).toThrow(
      HarnessIsolationError,
    )
    expect(() => copyDshCredentialsReadOnly(fakeSource, fakeSource, { CONDUCTABLE_TEST_DSH_HOME: fakeSource })).toThrow(
      HarnessIsolationError,
    )
    const nestedDest = join(fakeSource, 'nested-host')
    mkdirSync(nestedDest, { recursive: true })
    expect(() => copyDshCredentialsReadOnly(fakeSource, nestedDest, { CONDUCTABLE_TEST_DSH_HOME: fakeSource })).toThrow(
      HarnessIsolationError,
    )
    rmSync(nestedDest, { recursive: true, force: true })

    // Rejects symlinked .credentials.yaml.
    const symlinkSource = join(scratch, 'symlink-dsh-home')
    mkdirSync(symlinkSource, { recursive: true })
    symlinkSync(join(fakeSource, '.credentials.yaml'), join(symlinkSource, '.credentials.yaml'))
    expect(preflightDshTestHome({ CONDUCTABLE_TEST_DSH_HOME: symlinkSource }).ok).toBe(false)
    expect(() =>
      copyDshCredentialsReadOnly(symlinkSource, disposableDest, { CONDUCTABLE_TEST_DSH_HOME: symlinkSource }),
    ).toThrow(HarnessIsolationError)

    // Valid disposable copy sets 0700 host dir, 0600 credentials file, and leaves source untouched.
    const copiedPath = copyDshCredentialsReadOnly(fakeSource, disposableDest, {
      CONDUCTABLE_TEST_DSH_HOME: fakeSource,
    })
    expect(readFileSync(copiedPath, 'utf8')).toBe(credsContent)
    expect(statSync(disposableDest).mode & 0o777).toBe(0o700)
    expect(statSync(copiedPath).mode & 0o777).toBe(0o600)
    expect(readdirSync(fakeSource).toSorted()).toEqual(sourceBeforeEntries)

    // 3. Version pin check: a stub DSH CLI reporting 9.9.9 MUST be refused before boot.
    const stubCli = join(scratch, 'stub-dsh-cli.sh')
    writeFileSync(stubCli, '#!/bin/sh\necho "9.9.9"\n', 'utf8')
    chmodSync(stubCli, 0o755)
    const mismatchedPin = preflightDshTestHome({
      CONDUCTABLE_TEST_DSH_HOME: fakeSource,
      DSH_CLI: stubCli,
    })
    expect(mismatchedPin.ok).toBe(false)
    if (!mismatchedPin.ok) {
      expect(mismatchedPin.reasons.join(' ')).toContain('DSH_EXPECTED_VERSION')
    }

    // 4. KEEP_DSH_TMP=1 regression: credential-bearing disposable host MUST still be removed.
    const prevKeep = process.env['KEEP_DSH_TMP']
    process.env['KEEP_DSH_TMP'] = '1'
    try {
      const credHost = await createIsolatedDshHost({ prefix: 'e06-keep-tmp-reg', profile: 'web' })
      const copiedCreds = copyDshCredentialsReadOnly(fakeSource, credHost.homeDir, {
        CONDUCTABLE_TEST_DSH_HOME: fakeSource,
      })
      expect(existsSync(copiedCreds)).toBe(true)
      const cleaned = await cleanupDisposableDshHost(credHost)
      expect(cleaned).toBe(true)
      expect(existsSync(credHost.homeDir)).toBe(false)
      expect(existsSync(copiedCreds)).toBe(false)
    } finally {
      if (prevKeep === undefined) delete process.env['KEEP_DSH_TMP']
      else process.env['KEEP_DSH_TMP'] = prevKeep
    }

    // 5. Two-path CLI binding control: when runLiveE06({ env }) supplies DSH_CLI=A while
    //    ambient process.env.DSH_CLI=B, the host MUST boot A (never B).
    const stubACalled = join(scratch, 'stub-a-boot.marker')
    const stubBCalled = join(scratch, 'stub-b-called.marker')
    const stubA = join(scratch, 'stub-dsh-a.sh')
    const stubB = join(scratch, 'stub-dsh-b.sh')
    writeFileSync(
      stubA,
      [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then echo "0.4.1-alpha.1"; exit 0; fi',
        `echo "$@" >> ${JSON.stringify(stubACalled)}`,
        'exit 1',
        '',
      ].join('\n'),
      'utf8',
    )
    writeFileSync(
      stubB,
      [
        '#!/bin/sh',
        `echo "$@" >> ${JSON.stringify(stubBCalled)}`,
        'echo "9.9.9"',
        'exit 1',
        '',
      ].join('\n'),
      'utf8',
    )
    chmodSync(stubA, 0o755)
    chmodSync(stubB, 0o755)
    const prevAmbientCli = process.env['DSH_CLI']
    process.env['DSH_CLI'] = stubB
    try {
      await expect(
        runLiveE06({
          env: { CONDUCTABLE_TEST_DSH_HOME: fakeSource, DSH_CLI: stubA },
          evidenceRoot,
        }),
      ).rejects.toThrow()
      expect(existsSync(stubACalled)).toBe(true)
      expect(existsSync(stubBCalled)).toBe(false)
    } finally {
      if (prevAmbientCli === undefined) delete process.env['DSH_CLI']
      else process.env['DSH_CLI'] = prevAmbientCli
    }
  })

  it('E06 (mode=real, DSH-only): verifies personal zero-setup, team template lifecycle, config retention across restart, live DSH turn, and packed third-party tarballs', async (ctx) => {
    const res = await runLiveE06({ env: process.env })
    expect(existsSync(res.written.manifestPath)).toBe(true)
    if (res.status === 'NOT_VERIFIED') {
      expect(res.releaseGateEligible).toBe(false)
      expect(res.manifest.credentialsPresent).toBe(false)
      ctx.skip(res.manifest.notes ?? 'CONDUCTABLE_TEST_DSH_HOME not provisioned')
    }
    expect(res.status).toBe('PASS')
    expect(res.releaseGateEligible).toBe(true)
    expect(res.manifest.mode).toBe('real')
    expect(res.manifest.credentialsPresent).toBe(true)
    expect(res.manifest.models?.length).toBeGreaterThan(0)
    const sub = (res.manifest.actual as Record<string, unknown>)['subCriteria'] as Record<string, string>
    expect(sub['personalDefaultZeroSetup']).toBe('PASS')
    expect(sub['teamTemplatePreviewApply']).toBe('PASS')
    expect(sub['templateReapplyIdempotent']).toBe('PASS')
    expect(sub['templateUserEditsPreserved']).toBe('PASS')
    expect(sub['templateConflictExplicit']).toBe('PASS')
    expect(sub['thirdPartyTarballLifecycle']).toBe('PASS')
  }, 240_000)
})
