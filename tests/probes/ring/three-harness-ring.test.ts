/**
 * MSG-03 (R03): Real three-harness ring probe (DSH <-> Codex <-> Claude via `@conductable/agent-tools`
 * without conductor relay).
 *
 * Enforces R03 isolation and verification rules:
 * - Never reads or copies `~/.dsh`, `~/.codex`, or `~/.claude`.
 * - Rejects empty/unusable credential fixtures (0-byte DSH `.credentials.yaml`, empty Claude home).
 * - Verifies the real `@conductable/session` AccessService, `@conductable/agent-tools` loopback
 *   broker, spawned `mcp-stdio-bridge` processes, DSH native tool dispatch, host-bound identity,
 *   per-hop `replyTo` linkage, and `accepted -> delivered -> processed` ack transitions.
 * - Live runner verifies every expected hop against the real `@conductable/messaging` ledger and
 *   records `NOT_VERIFIED` for missing credentials, `FAIL` for missing/unacked hops, and `PASS`
 *   only when all three harnesses complete with real models.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { InboxEntryV1 } from '../../../packages/api-v1/src/messaging/index.js'
import { DEFAULT_PERSONAL_SCOPE_ID } from '../../../packages/organization/src/index.js'
import {
  HarnessIsolationError,
  writeProbeEvidence,
} from '../support/index.js'
import { runLiveMsg03Ring, type LiveSessionFactory } from './live-ring-runner.js'
import {
  runDeterministicThreeHarnessRing,
  spawnRingMcpBridge,
} from './ring-orchestrator.js'
import {
  checkRingPreflight,
  evaluateLiveRingPreconditions,
  type RingPreflightReport,
} from './ring-preflight.js'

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

/** Creates an injected session factory that drives real `@conductable/agent-tools` (DSH native + MCP bridges). */
function createToolBackedLiveSessionFactory(opts: { readonly dropAllCalls?: boolean } = {}): LiveSessionFactory {
  return async ({ harness, env, attachment }) => {
    const mcp = harness !== 'dsh' && attachment ? spawnRingMcpBridge(attachment) : null
    const dshCtx = { agent: { id: env.dshSessionRef.nativeId } }
    const callTool = async (name: string, args: Record<string, unknown>) =>
      harness === 'dsh'
        ? await env.agentTools.invokeDshNativeTool(dshCtx, name, args)
        : await mcp!.callTool(name, args)

    return {
      harness,
      nativeId: `${harness}-injected-1`,
      modelId:
        harness === 'dsh'
          ? 'deepseek-flash'
          : harness === 'claude'
            ? 'claude-haiku-4-5-20251001'
            : 'codex-app-server',
      async runPrompt(_prompt: string, requestId: string) {
        if (opts.dropAllCalls) return
        const scopeId = DEFAULT_PERSONAL_SCOPE_ID
        if (requestId === 'live-partial-1') {
          await callTool('conductable_send', {
            requestId: 'req-p1',
            to: 'p_claude',
            scopeId,
            kind: 'direct',
            delivery: 'inbox',
            content: [{ kind: 'text', text: 'live-ring-dsh-to-claude' }],
          })
          return
        }
        if (requestId === 'live-partial-2') {
          const inboxRes = (await callTool('conductable_inbox', { scopeId })) as {
            ok: boolean
            value?: { items: InboxEntryV1[] }
          }
          const latest = inboxRes.value?.items.at(-1)
          if (!latest) return
          await callTool('conductable_reply', {
            requestId: 'req-p2-reply',
            replyTo: latest.message.id,
            delivery: 'inbox',
            content: [{ kind: 'text', text: 'live-ring-claude-reply' }],
          })
          await callTool('conductable_ack', {
            requestId: 'req-p2-ack',
            deliveryId: latest.delivery.id,
          })
          return
        }
        if (requestId === 'live-partial-3' || requestId === 'live-fwd-4') {
          const inboxRes = (await callTool('conductable_inbox', { scopeId })) as {
            ok: boolean
            value?: { items: InboxEntryV1[] }
          }
          const latest = inboxRes.value?.items.at(-1)
          if (latest) {
            await callTool('conductable_ack', {
              requestId: `req-ack-${requestId}`,
              deliveryId: latest.delivery.id,
            })
          }
          return
        }
        if (requestId === 'live-fwd-1') {
          await callTool('conductable_send', {
            requestId: 'req-f1',
            to: 'p_codex',
            scopeId,
            kind: 'direct',
            delivery: 'inbox',
            content: [{ kind: 'text', text: 'live-ring-fwd-1' }],
          })
          return
        }
        if (requestId === 'live-fwd-2' || requestId === 'live-fwd-3') {
          const inboxRes = (await callTool('conductable_inbox', { scopeId })) as {
            ok: boolean
            value?: { items: InboxEntryV1[] }
          }
          const latest = inboxRes.value?.items.at(-1)
          if (latest) {
            await callTool('conductable_ack', {
              requestId: `req-ack-${requestId}`,
              deliveryId: latest.delivery.id,
            })
          }
          await callTool('conductable_send', {
            requestId: `req-send-${requestId}`,
            to: requestId === 'live-fwd-2' ? 'p_claude' : 'p_dsh',
            scopeId,
            kind: 'direct',
            delivery: 'inbox',
            content: [{ kind: 'text', text: requestId }],
          })
        }
      },
      async dispose() {
        if (mcp) await mcp.close()
      },
    }
  }
}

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

  it('rejects empty, structurally empty, and metadata-only DSH .credentials.yaml fixtures while accepting recognized DSH auth', async () => {
    const root = makeTempDir('conductable-empty-dsh-ev-')
    const negativeFixtures = [
      '',
      'deepseek-account: ""\n',
      'deepseek-account: ""\nmetadata:\n  key: display-name\n',
    ]
    for (const content of negativeFixtures) {
      const dshHome = makeTempDir('conductable-empty-dsh-')
      writeFileSync(join(dshHome, '.credentials.yaml'), content, 'utf8')
      const report = await checkRingPreflight({
        CONDUCTABLE_TEST_DSH_HOME: dshHome,
        CONDUCTABLE_TEST_ANTHROPIC_API_KEY: 'sk-ant-placeholder-for-preflight-check',
      })
      const dsh = report.harnesses.find((h) => h.harness === 'dsh')
      expect(dsh?.ready).toBe(false)
      expect(dsh?.reason).toContain('.credentials.yaml')
      expect(report.ready).toBe(false)

      const outcome = evaluateLiveRingPreconditions(report, { rootDir: root })
      expect(outcome.status).toBe('NOT_VERIFIED')
      expect(outcome.evidence.manifest.status).toBe('NOT_VERIFIED')
      expect(outcome.evidence.manifest.credentialsPresent).toBe(false)
    }

    const validDshHome = makeTempDir('conductable-positive-dsh-')
    writeFileSync(
      join(validDshHome, '.credentials.yaml'),
      'deepseek-account:\n  accessToken: tok-valid-fixture\n',
      'utf8',
    )
    const positive = await checkRingPreflight({
      CONDUCTABLE_TEST_DSH_HOME: validDshHome,
      CONDUCTABLE_TEST_ANTHROPIC_API_KEY: 'sk-ant-placeholder-for-preflight-check',
    })
    const dshPositive = positive.harnesses.find((h) => h.harness === 'dsh')
    expect(dshPositive?.ready).toBe(Boolean(dshPositive?.cliVersion))
  })

  it('rejects empty, {"claudeAiOauth":{}}, and metadata-only Claude fixtures while accepting recognized Claude OAuth', async () => {
    const root = makeTempDir('conductable-empty-claude-ev-')
    const dshHome = makeTempDir('conductable-valid-dsh-')
    writeFileSync(join(dshHome, '.credentials.yaml'), 'deepseek-account:\n  accessToken: tok-valid-fixture\n', 'utf8')

    const negativeFixtures = [
      null,
      '{"claudeAiOauth":{}}\n',
      '{"claudeAiOauth":{},"metadata":{"key":"display-name"}}\n',
    ]
    for (const credsJson of negativeFixtures) {
      const claudeHome = makeTempDir('conductable-empty-claude-')
      if (credsJson !== null) {
        writeFileSync(join(claudeHome, '.credentials.json'), credsJson, 'utf8')
      }
      const report = await checkRingPreflight({
        CONDUCTABLE_TEST_DSH_HOME: dshHome,
        CONDUCTABLE_TEST_CLAUDE_HOME: claudeHome,
      })
      const claude = report.harnesses.find((h) => h.harness === 'claude')
      expect(claude?.ready).toBe(false)
      expect(claude?.reason).toContain('no usable auth credentials')
      expect(report.ready).toBe(false)

      const outcome = evaluateLiveRingPreconditions(report, { rootDir: root })
      expect(outcome.status).toBe('NOT_VERIFIED')
      expect(outcome.evidence.manifest.status).toBe('NOT_VERIFIED')
      expect(outcome.evidence.manifest.credentialsPresent).toBe(false)
    }

    const validClaudeHome = makeTempDir('conductable-positive-claude-')
    writeFileSync(
      join(validClaudeHome, '.credentials.json'),
      '{"claudeAiOauth":{"accessToken":"tok-valid-claude-fixture"}}\n',
      'utf8',
    )
    const positive = await checkRingPreflight({
      CONDUCTABLE_TEST_DSH_HOME: dshHome,
      CONDUCTABLE_TEST_CLAUDE_HOME: validClaudeHome,
    })
    const claudePositive = positive.harnesses.find((h) => h.harness === 'claude')
    expect(claudePositive?.ready).toBe(Boolean(claudePositive?.cliVersion))
  })

  it('records BLOCKED (not throw/PASS) when all preconditions are ready before live wiring', () => {
    const root = makeTempDir('conductable-ring-blocked-')
    const readyReport: RingPreflightReport = {
      ready: true,
      dshClaudeReady: true,
      agentToolsAvailable: true,
      harnesses: [
        { harness: 'dsh', ready: true, homeDir: '/tmp/dsh', cliVersion: '0.4.1-alpha.1', reason: null },
        { harness: 'codex', ready: true, homeDir: '/tmp/codex', cliVersion: '0.180.0', reason: null },
        { harness: 'claude', ready: true, homeDir: '/tmp/claude', cliVersion: '2.1.0', reason: null },
      ],
      missingReasons: [],
      versions: { dsh: '0.4.1-alpha.1', codex: '0.180.0', claude: '2.1.0', node: process.version },
    }
    const outcome = evaluateLiveRingPreconditions(readyReport, { rootDir: root })
    expect(outcome.action).toBe('skip')
    expect(outcome.status).toBe('BLOCKED')
    expect(outcome.evidence.manifest.status).toBe('BLOCKED')
    expect(outcome.evidence.manifest.credentialsPresent).toBe(true)
  })

  it('exercises forward and reverse three-harness rings with per-hop replies through real AccessService and agent-tools', async () => {
    const root = makeTempDir('conductable-ring-det-')

    const { summary, secretsToRedact } = await runDeterministicThreeHarnessRing()
    expect(summary.conductorTurns).toBe(0)
    expect(summary.forwardSends).toHaveLength(3)
    expect(summary.forwardReplies).toHaveLength(3)
    expect(summary.reverseSends).toHaveLength(3)
    expect(summary.reverseReplies).toHaveLength(3)

    const allHops = [
      ...summary.forwardSends,
      ...summary.forwardReplies,
      ...summary.reverseSends,
      ...summary.reverseReplies,
    ]
    for (const hop of allHops) {
      expect(hop.observedStates).toEqual(['accepted', 'delivered', 'processed'])
    }
    for (let i = 0; i < 3; i += 1) {
      expect(summary.forwardReplies[i]?.replyTo).toBe(summary.forwardSends[i]?.messageId)
      expect(summary.reverseReplies[i]?.replyTo).toBe(summary.reverseSends[i]?.messageId)
    }

    const written = writeProbeEvidence({
      requirement: 'R03',
      testId: 'MSG-03',
      caseSlug: 'deterministic-agent-tools-ring',
      status: 'PASS',
      mode: 'deterministic',
      command: 'pnpm test:probes tests/probes/ring/three-harness-ring.test.ts',
      versions: { node: process.version },
      models: summary.models,
      expected: {
        forwardSends: 3,
        forwardReplies: 3,
        reverseSends: 3,
        reverseReplies: 3,
        conductorTurns: 0,
      },
      actual: {
        forwardSends: summary.forwardSends.length,
        forwardReplies: summary.forwardReplies.length,
        reverseSends: summary.reverseSends.length,
        reverseReplies: summary.reverseReplies.length,
        conductorTurns: summary.conductorTurns,
      },
      trace: allHops,
      redaction: { secrets: secretsToRedact },
      notes: 'Deterministic real AccessService + agent-tools broker + spawned mcp-stdio-bridge + DSH native tool ring; not a live LLM run.',
      rootDir: root,
    })

    const manifestRaw = readFileSync(written.manifestPath, 'utf8')
    const traceRaw = readFileSync(written.tracePath ?? '', 'utf8')
    for (const secret of secretsToRedact) {
      expect(manifestRaw).not.toContain(secret.value)
      expect(traceRaw).not.toContain(secret.value)
    }
  })

  it('records NOT_VERIFIED (never PASS) when isolated credentials are absent', async () => {
    const root = makeTempDir('conductable-ring-ev-')

    const report = await checkRingPreflight({})
    expect(report.ready).toBe(false)
    expect(report.agentToolsAvailable).toBe(true)
    expect(report.missingReasons.length).toBeGreaterThan(0)

    const outcome = evaluateLiveRingPreconditions(report, { rootDir: root })
    expect(outcome.status).toBe('NOT_VERIFIED')
    expect(outcome.evidence.manifest.status).toBe('NOT_VERIFIED')
    expect(outcome.evidence.manifest.credentialsPresent).toBe(false)
  })

  it('verifies live runner partial NOT_VERIFIED, full 3-harness PASS, and missing-hop FAIL against the real ledger', async () => {
    const root = makeTempDir('conductable-live-runner-ev-')
    const partialReport: RingPreflightReport = {
      ready: false,
      dshClaudeReady: true,
      agentToolsAvailable: true,
      harnesses: [
        { harness: 'dsh', ready: true, homeDir: '/tmp/dsh', cliVersion: '0.4.1-alpha.1', reason: null },
        { harness: 'codex', ready: false, homeDir: null, cliVersion: '0.180.0', reason: 'Codex test-home login pending' },
        { harness: 'claude', ready: true, homeDir: '/tmp/claude', cliVersion: '2.1.0', reason: null },
      ],
      missingReasons: ['codex: Codex test-home login pending'],
      versions: { dsh: '0.4.1-alpha.1', codex: '0.180.0', claude: '2.1.0', node: process.version },
    }
    const partialRes = await runLiveMsg03Ring({
      report: partialReport,
      createSession: createToolBackedLiveSessionFactory(),
      rootDir: root,
    })
    expect(partialRes.status).toBe('NOT_VERIFIED')
    expect(partialRes.executedHarnesses).toEqual(['dsh', 'claude'])
    expect(partialRes.harnessStatus).toEqual({ dsh: 'PASS', codex: 'NOT_VERIFIED', claude: 'PASS' })
    expect(partialRes.verifiedHops).toHaveLength(2)
    expect(partialRes.verifiedHops[1]?.replyTo).toBe(partialRes.verifiedHops[0]?.messageId)
    expect(partialRes.evidence.manifest.status).toBe('NOT_VERIFIED')
    expect(partialRes.evidence.manifest.notes).toContain('Codex test-home login pending')

    const fullReport: RingPreflightReport = {
      ...partialReport,
      ready: true,
      harnesses: [
        { harness: 'dsh', ready: true, homeDir: '/tmp/dsh', cliVersion: '0.4.1-alpha.1', reason: null },
        { harness: 'codex', ready: true, homeDir: '/tmp/codex', cliVersion: '0.180.0', reason: null },
        { harness: 'claude', ready: true, homeDir: '/tmp/claude', cliVersion: '2.1.0', reason: null },
      ],
      missingReasons: [],
    }
    const fullRes = await runLiveMsg03Ring({
      report: fullReport,
      createSession: createToolBackedLiveSessionFactory(),
      rootDir: root,
    })
    expect(fullRes.status).toBe('PASS')
    expect(fullRes.executedHarnesses).toEqual(['dsh', 'codex', 'claude'])
    expect(fullRes.verifiedHops).toHaveLength(3)
    expect(fullRes.evidence.manifest.status).toBe('PASS')
    expect(fullRes.evidence.manifest.credentialsPresent).toBe(true)
    expect(fullRes.models.map((m) => m.provider)).toEqual(['dsh', 'codex', 'claude'])

    // If a live model omits required tool calls, ledger verification MUST record FAIL (never PASS).
    const failedRes = await runLiveMsg03Ring({
      report: fullReport,
      createSession: createToolBackedLiveSessionFactory({ dropAllCalls: true }),
      rootDir: root,
    })
    expect(failedRes.status).toBe('FAIL')
    expect(failedRes.verifiedHops).toHaveLength(0)
    expect(failedRes.evidence.manifest.status).toBe('FAIL')
  })
})

describe('MSG-03 (R03): live three-harness ring (DSH <-> Codex <-> Claude)', () => {
  it('runs live ring for authenticated isolated test homes and records NOT_VERIFIED for any unauthenticated harness', async (ctx) => {
    const report = await checkRingPreflight(process.env)
    const result = await runLiveMsg03Ring({ report })
    if (result.status === 'NOT_VERIFIED') {
      expect(result.evidence.manifest.status).toBe('NOT_VERIFIED')
      ctx.skip()
      return
    }
    expect(result.status).toBe('PASS')
    expect(result.conductorTurns).toBe(0)
    expect(result.harnessStatus).toEqual({ dsh: 'PASS', codex: 'PASS', claude: 'PASS' })
  }, 180_000)
})
