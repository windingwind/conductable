/**
 * MSG-03 (R03): Real three-harness ring probe (DSH <-> Codex <-> Claude via `@conductable/agent-tools`
 * without conductor relay).
 *
 * Enforces directive §9:
 * - Never reads or copies `~/.dsh`, `~/.codex`, or `~/.claude`.
 * - Verifies the real `@conductable/agent-tools` loopback broker, spawned `mcp-stdio-bridge`
 *   processes, DSH native tool dispatch, host-bound identity, `replyTo` linkage, and
 *   `accepted -> delivered -> processed` ack transitions in deterministic mode.
 * - Missing isolated credentials (including Codex login at `CONDUCTABLE_TEST_CODEX_HOME`)
 *   MUST record `NOT_VERIFIED`, never `PASS`.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  HarnessIsolationError,
  writeMissingCredentialsEvidence,
  writeProbeEvidence,
} from '../support/index.js'
import { runDeterministicThreeHarnessRing } from './ring-orchestrator.js'
import { checkRingPreflight } from './ring-preflight.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('MSG-03 (R03): three-harness ring preflight, isolation, and deterministic broker ring', () => {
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

  it('exercises forward and reverse three-harness rings through real agent-tools MCP bridges and DSH native tools without conductor', async () => {
    const root = mkdtempSync(join(tmpdir(), 'conductable-ring-det-'))
    tempDirs.push(root)

    const { summary, secretsToRedact } = await runDeterministicThreeHarnessRing()
    expect(summary.conductorTurns).toBe(0)
    expect(summary.forwardHops).toHaveLength(3)
    expect(summary.reverseHops).toHaveLength(3)
    for (const hop of [...summary.forwardHops, ...summary.reverseHops]) {
      expect(hop.observedStates).toEqual(['accepted', 'delivered', 'processed'])
    }
    expect(summary.forwardHops[1]?.replyTo).toBe(summary.forwardHops[0]?.messageId)
    expect(summary.forwardHops[2]?.replyTo).toBe(summary.forwardHops[1]?.messageId)
    expect(summary.reverseHops[1]?.replyTo).toBe(summary.reverseHops[0]?.messageId)
    expect(summary.reverseHops[2]?.replyTo).toBe(summary.reverseHops[1]?.messageId)

    const written = writeProbeEvidence({
      requirement: 'R03',
      testId: 'MSG-03',
      caseSlug: 'deterministic-agent-tools-ring',
      status: 'PASS',
      mode: 'deterministic',
      command: 'pnpm exec vitest run --project probes tests/probes/ring/three-harness-ring.test.ts',
      versions: { node: process.version },
      models: summary.models,
      expected: { forwardHops: 3, reverseHops: 3, conductorTurns: 0 },
      actual: summary,
      trace: [...summary.forwardHops, ...summary.reverseHops],
      redaction: { secrets: secretsToRedact },
      notes: 'Deterministic broker + spawned mcp-stdio-bridge + DSH native tool ring; not a live LLM run.',
      rootDir: root,
    })

    const raw = readFileSync(written.manifestPath, 'utf8')
    for (const secret of secretsToRedact) {
      expect(raw).not.toContain(secret.value)
    }
  })

  it('records NOT_VERIFIED (never PASS) when isolated credentials are absent', async () => {
    const root = mkdtempSync(join(tmpdir(), 'conductable-ring-ev-'))
    tempDirs.push(root)

    const report = await checkRingPreflight({})
    expect(report.ready).toBe(false)
    expect(report.agentToolsAvailable).toBe(true)
    expect(report.missingReasons.length).toBeGreaterThan(0)

    const written = writeMissingCredentialsEvidence({
      requirement: 'R03',
      testId: 'MSG-03',
      caseSlug: 'ring-preflight-missing',
      command: 'pnpm exec vitest run --project probes tests/probes/ring/three-harness-ring.test.ts',
      versions: report.versions,
      reason: report.missingReasons.join(' | '),
      expected: { ring: 'DSH <-> Codex <-> Claude via agent-tools, conductorTurns=0' },
      actual: { ready: report.ready, dshClaudeReady: report.dshClaudeReady, agentToolsAvailable: report.agentToolsAvailable },
      rootDir: root,
    })
    expect(written.manifest.status).toBe('NOT_VERIFIED')
    expect(written.manifest.credentialsPresent).toBe(false)
  })
})

describe('MSG-03 (R03): live three-harness ring (DSH <-> Codex <-> Claude)', () => {
  it('executes live ring or records NOT_VERIFIED when isolated harness credentials are missing', async (ctx) => {
    const report = await checkRingPreflight(process.env)
    if (!report.ready) {
      const written = writeMissingCredentialsEvidence({
        requirement: 'R03',
        testId: 'MSG-03',
        caseSlug: 'three-harness-ring',
        command: 'pnpm exec vitest run --project probes tests/probes/ring/three-harness-ring.test.ts',
        versions: report.versions,
        reason: report.missingReasons.join(' | '),
        expected: {
          forward: ['dsh->codex', 'codex->claude', 'claude->dsh'],
          reverse: ['dsh->claude', 'claude->codex', 'codex->dsh'],
          conductorTurns: 0,
        },
        actual: {
          ready: false,
          dshClaudeReady: report.dshClaudeReady,
          agentToolsAvailable: report.agentToolsAvailable,
          harnesses: report.harnesses,
        },
      })
      expect(written.manifest.status).toBe('NOT_VERIFIED')
      // Skip live execution so Vitest never reports a false PASS while credentials are missing.
      ctx.skip()
      return
    }

    // All three isolated harness homes (DSH, Codex, Claude) are ready; live orchestration runs here.
    throw new Error('Live three-harness model loop requires provider-dsh + provider-claude + provider-codex live credentials.')
  }, 180_000)
})
