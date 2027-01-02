/**
 * Live `mode=real` E03 scenario probe & deterministic credential-isolation controls
 * (`tests/probes/scenarios/`, R02 / R04 / E03).
 *
 * Includes deterministic controls verifying:
 * - Missing D309 test homes fail closed with `NOT_VERIFIED`, `credentialsPresent: false`,
 *   `releaseGateEligible: false`, and zero provider launches.
 * - `cloneCodexAuthToDisposableHome` creates a `0700` dir with `0600` regular `auth.json`,
 *   rejects `~/.codex` and symlinked `auth.json`, leaves the source home untouched, and deletes
 *   the disposable clone on `dispose()`.
 * - Live E03 test calls `ctx.skip(...)` on `NOT_VERIFIED` so missing credentials never report a
 *   passing live run.
 */
import {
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
import { HarnessIsolationError } from '../support/isolation.js'
import { cloneCodexAuthToDisposableHome, runLiveE03 } from './e03-live-runner.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')

function makeTempDir(prefix: string): string {
  const base = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${prefix}-`))
}

describe('Wave-2 live-tier E03 scenario probe (three-provider org hierarchy, mode=real)', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('controls: fails closed NOT_VERIFIED without D309 homes and enforces disposable 0700/0600 Codex auth clone', async () => {
    const scratch = makeTempDir('e03-live-controls')
    const evidenceRoot = join(scratch, 'evidence')
    tempDirs.push(scratch)

    // 1. Empty env fails closed NOT_VERIFIED with zero provider launches.
    const skipped = await runLiveE03({ env: {}, evidenceRoot })
    expect(skipped.status).toBe('NOT_VERIFIED')
    expect(skipped.releaseGateEligible).toBe(false)
    expect(skipped.manifest.mode).toBe('real')
    expect(skipped.manifest.credentialsPresent).toBe(false)
    expect(skipped.attempts).toEqual([])
    expect(existsSync(skipped.written.manifestPath)).toBe(true)

    // 2. Codex disposable clone: rejects ~/.codex and symlinked auth.json; clones 0700/0600 regular auth.json and cleans up.
    expect(() => cloneCodexAuthToDisposableHome(join(homedir(), '.codex'), {})).toThrow(HarnessIsolationError)

    const fakeCodexSource = join(scratch, 'source-codex-home')
    mkdirSync(fakeCodexSource, { recursive: true })
    const authPayload = JSON.stringify({ tokens: { access_token: 'dummy-control-token' } })
    writeFileSync(join(fakeCodexSource, 'auth.json'), authPayload, 'utf8')
    const sourceBefore = readdirSync(fakeCodexSource).toSorted()

    const symlinkCodex = join(scratch, 'symlink-codex-home')
    mkdirSync(symlinkCodex, { recursive: true })
    symlinkSync(join(fakeCodexSource, 'auth.json'), join(symlinkCodex, 'auth.json'))
    expect(() =>
      cloneCodexAuthToDisposableHome(symlinkCodex, { CONDUCTABLE_TEST_CODEX_HOME: symlinkCodex }),
    ).toThrow(HarnessIsolationError)

    const cloned = cloneCodexAuthToDisposableHome(fakeCodexSource, {
      CONDUCTABLE_TEST_CODEX_HOME: fakeCodexSource,
    })
    try {
      expect(cloned.codexHome).not.toBe(fakeCodexSource)
      expect(statSync(cloned.codexHome).mode & 0o777).toBe(0o700)
      expect(statSync(join(cloned.codexHome, 'auth.json')).mode & 0o777).toBe(0o600)
      expect(readFileSync(join(cloned.codexHome, 'auth.json'), 'utf8')).toBe(authPayload)
      expect(readdirSync(fakeCodexSource).toSorted()).toEqual(sourceBefore)
    } finally {
      cloned.dispose()
    }
    expect(existsSync(cloned.codexHome)).toBe(false)
    expect(readdirSync(fakeCodexSource).toSorted()).toEqual(sourceBefore)
  })

  it('E03 (mode=real, three-provider): verifies 4-level acyclic hierarchy, cross-group membership, independent reporting, grant lifecycle, live providers, and task/report completion', async (ctx) => {
    const res = await runLiveE03({ env: process.env })
    expect(existsSync(res.written.manifestPath)).toBe(true)
    if (res.status === 'NOT_VERIFIED') {
      expect(res.releaseGateEligible).toBe(false)
      expect(res.manifest.credentialsPresent).toBe(false)
      ctx.skip(res.manifest.notes ?? 'D309 test homes not provisioned')
    }
    expect(res.status).toBe('PASS')
    expect(res.releaseGateEligible).toBe(true)
    expect(res.manifest.mode).toBe('real')
    expect(res.manifest.credentialsPresent).toBe(true)
    expect(res.manifest.models?.length).toBe(3)
    const sub = (res.manifest.actual as Record<string, unknown>)['subCriteria'] as Record<string, string>
    expect(sub['fourLevelAcyclicHierarchy']).toBe('PASS')
    expect(sub['cycleRejected']).toBe('PASS')
    expect(sub['crossGroupMembership']).toBe('PASS')
    expect(sub['independentReportRoute']).toBe('PASS')
    expect(sub['unroutableDeadLetter']).toBe('PASS')
    expect(sub['boundedGrantExpiryAndRevocation']).toBe('PASS')
    expect(sub['unauthorizedMutationRefused']).toBe('PASS')
    expect(sub['realProvidersExecuted']).toBe('PASS')
    expect(sub['taskAndIndependentReportCompleted']).toBe('PASS')
  }, 300_000)
})
