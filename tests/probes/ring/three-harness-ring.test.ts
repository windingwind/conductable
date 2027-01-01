/**
 * MSG-03 (R03): Real three-harness ring probe (DSH <-> Codex <-> Claude via `@conductable/agent-tools`
 * without conductor relay).
 *
 * Enforces directive §9:
 * - Never reads or copies `~/.dsh`, `~/.codex`, or `~/.claude`.
 * - Missing isolated credentials (including Codex login at `CONDUCTABLE_TEST_CODEX_HOME`) or
 *   unlanded `@conductable/agent-tools` (PR #30) MUST record `NOT_VERIFIED`, never `PASS`.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  HarnessIsolationError,
  writeMissingCredentialsEvidence,
} from '../support/index.js'
import { checkRingPreflight } from './ring-preflight.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('MSG-03 (R03): three-harness ring preflight and isolation', () => {
  it('rejects owner ~/.codex, ~/.claude, and ~/.dsh homes in preflight', async () => {
    const owner = homedir()
    await expect(
      checkRingPreflight({ CONDUCTABLE_TEST_CODEX_HOME: join(owner, '.codex') }),
    ).rejects.toThrow(HarnessIsolationError)
    await expect(
      checkRingPreflight({ CONDUCTABLE_TEST_DSH_HOME: join(owner, '.dsh') }),
    ).rejects.toThrow(HarnessIsolationError)
    await expect(
      checkRingPreflight({ CONDUCTABLE_TEST_CLAUDE_HOME: join(owner, '.claude') }),
    ).rejects.toThrow(HarnessIsolationError)
  })

  it('records NOT_VERIFIED (never PASS) when isolated credentials or agent-tools are absent', async () => {
    const root = mkdtempSync(join(tmpdir(), 'conductable-ring-ev-'))
    tempDirs.push(root)

    const report = await checkRingPreflight({})
    expect(report.ready).toBe(false)
    expect(report.missingReasons.length).toBeGreaterThan(0)

    const written = writeMissingCredentialsEvidence({
      requirement: 'R03',
      testId: 'MSG-03',
      caseSlug: 'ring-preflight-missing',
      command: 'pnpm test:probes tests/probes/ring/three-harness-ring.test.ts',
      versions: report.versions,
      reason: report.missingReasons.join(' | '),
      expected: { ring: 'DSH <-> Codex <-> Claude via agent-tools, conductorTurns=0' },
      actual: { ready: report.ready, agentToolsAvailable: report.agentToolsAvailable },
      rootDir: root,
    })
    expect(written.manifest.status).toBe('NOT_VERIFIED')
    expect(written.manifest.credentialsPresent).toBe(false)
  })
})

describe('MSG-03 (R03): live three-harness ring (DSH <-> Codex <-> Claude)', () => {
  it('executes live ring or records NOT_VERIFIED when preconditions are missing', async (ctx) => {
    const report = await checkRingPreflight(process.env)
    if (!report.ready) {
      const written = writeMissingCredentialsEvidence({
        requirement: 'R03',
        testId: 'MSG-03',
        caseSlug: 'three-harness-ring',
        command: 'pnpm test:probes tests/probes/ring/three-harness-ring.test.ts',
        versions: report.versions,
        reason: report.missingReasons.join(' | '),
        expected: {
          forward: ['dsh->codex', 'codex->claude', 'claude->dsh'],
          reverse: ['dsh->claude', 'claude->codex', 'codex->dsh'],
          conductorTurns: 0,
        },
        actual: {
          ready: false,
          agentToolsAvailable: report.agentToolsAvailable,
          harnesses: report.harnesses,
        },
      })
      expect(written.manifest.status).toBe('NOT_VERIFIED')
      // Explicitly skip live execution so Vitest does not report a false PASS; suite-runner
      // treats skipped probe tests as non-passing (exit 1), matching directive §9.
      ctx.skip()
      return
    }

    // Live execution requires PR #30 (@conductable/agent-tools) + all 3 isolated test homes.
    throw new Error('Live three-harness ring wiring activates once PR #30 lands on integration/m2.')
  }, 180_000)
})
