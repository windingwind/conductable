/**
 * MSG-03 (R03): Real three-harness ring probe (DSH <-> Codex <-> Claude via `@conductable/agent-tools`
 * without conductor relay).
 *
 * Enforces R03 isolation and verification rules:
 * - Never reads or copies `~/.dsh`, `~/.codex`, or `~/.claude`.
 * - Rejects empty/unusable credential fixtures and API-key-only Claude configs without an isolated
 *   `CONDUCTABLE_TEST_CLAUDE_HOME`.
 * - Verifies `ToolExecution.agent.id` caller enforcement in DSH native tool handlers (ADR-0006).
 * - Verifies forward and reverse rings, per-hop `replyTo` linkage, and `accepted -> delivered ->
 *   processed` ack transitions against the real `@conductable/messaging` ledger.
 * - Scripted/injected sessions ALWAYS write `mode: 'deterministic'` and `kind: 'scripted'` (never
 *   `mode: 'real'`).
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { InboxEntryV1 } from '../../../packages/api-v1/src/messaging/index.js'
import { DEFAULT_PERSONAL_SCOPE_ID } from '../../../packages/organization/src/index.js'
import {
  HarnessIsolationError,
  writeProbeEvidence,
} from '../support/index.js'
import { buildDshRingDriverPlugin } from './dsh-live-session.js'
import {
  isAllowedRingToolRequest,
  runLiveMsg03Ring,
  type LiveSessionFactory,
} from './live-ring-runner.js'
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

/**
 * Creates an injected session factory that drives real `@conductable/agent-tools` (DSH native +
 * spawned MCP bridges) by parsing the structured tool instructions in `prompt`.
 */
function createToolBackedLiveSessionFactory(opts: {
  readonly dropAllCalls?: boolean
  readonly forwardSendsOnly?: boolean
  readonly substituteRevSend1WithReply?: boolean
} = {}): LiveSessionFactory {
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
      modelId: `scripted-${harness}`,
      async runPrompt(prompt: string, requestId: string) {
        if (opts.dropAllCalls) return
        if (
          opts.forwardSendsOnly &&
          (requestId.includes('reply') || requestId.startsWith('live-rev-'))
        ) {
          return
        }
        const scopeId = DEFAULT_PERSONAL_SCOPE_ID
        if (opts.substituteRevSend1WithReply && requestId === 'live-rev-send-1') {
          const priorFromClaude = env
            .listInboxFor('p_dsh')
            .find((entry) => entry.message.from === 'p_claude')
          if (priorFromClaude) {
            await callTool('conductable_reply', {
              requestId: `req-${requestId}`,
              replyTo: priorFromClaude.message.id,
              delivery: 'inbox',
              content: [{ kind: 'text', text: 'substituted-reply-for-direct-send' }],
            })
            return
          }
        }
        const sendMatch = /conductable_send to="([^"]+)"/.exec(prompt)
        if (sendMatch) {
          await callTool('conductable_send', {
            requestId: `req-${requestId}`,
            to: sendMatch[1],
            scopeId,
            kind: 'direct',
            delivery: 'inbox',
            content: [{ kind: 'text', text: requestId }],
          })
          return
        }
        const replyMatch = /conductable_reply replyTo="([^"]+)"/.exec(prompt)
        if (replyMatch) {
          await callTool('conductable_reply', {
            requestId: `req-${requestId}`,
            replyTo: replyMatch[1],
            delivery: 'inbox',
            content: [{ kind: 'text', text: requestId }],
          })
          return
        }
        const ackMatch = /delivery "([^"]+)" via conductable_ack/.exec(prompt)
        if (ackMatch) {
          const inboxRes = (await callTool('conductable_inbox', { scopeId })) as {
            ok: boolean
            value?: { items: InboxEntryV1[] }
          }
          const target = inboxRes.value?.items.find((i) => i.delivery.id === ackMatch[1])
          if (target) {
            await callTool('conductable_ack', {
              requestId: `req-${requestId}`,
              deliveryId: target.delivery.id,
            })
          }
        }
      },
      async dispose() {
        if (mcp) await mcp.close()
      },
    }
  }
}

describe('MSG-03 (R03): three-harness ring preflight, isolation, and deterministic broker ring', () => {
  it('rejects owner ~/.codex and ~/.claude homes in preflight', async () => {
    const owner = homedir()
    await expect(
      checkRingPreflight({ CONDUCTABLE_TEST_CODEX_HOME: join(owner, '.codex') }),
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
      'version: 1\nrecords:\n  deepseek-not-a-provider/default:\n    kind: custom\n    payload:\n      token: fixture-value\n',
    ]
    for (const content of negativeFixtures) {
      const dshHome = makeTempDir('conductable-empty-dsh-')
      writeFileSync(join(dshHome, '.credentials.yaml'), content, 'utf8')
      const report = await checkRingPreflight({
        CONDUCTABLE_TEST_DSH_HOME: dshHome,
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
    })
    const dshPositive = positive.harnesses.find((h) => h.harness === 'dsh')
    expect(dshPositive?.ready).toBe(Boolean(dshPositive?.cliVersion))

    const v04DshHome = makeTempDir('conductable-positive-dsh-v04-')
    writeFileSync(
      join(v04DshHome, '.credentials.yaml'),
      'version: 1\nrecords:\n  deepseek-account-platform/default:\n    kind: deepseek-account-platform\n    payload:\n      version: 1\n      token: fixture-value\n',
      'utf8',
    )
    const positiveV04 = await checkRingPreflight({
      CONDUCTABLE_TEST_DSH_HOME: v04DshHome,
    })
    const dshPositiveV04 = positiveV04.harnesses.find((h) => h.harness === 'dsh')
    expect(dshPositiveV04?.ready).toBe(Boolean(dshPositiveV04?.cliVersion))
  })

  it('rejects API-key-only Claude config without isolated CONDUCTABLE_TEST_CLAUDE_HOME and empty/metadata-only Claude fixtures', async () => {
    const root = makeTempDir('conductable-empty-claude-ev-')
    const dshHome = makeTempDir('conductable-valid-dsh-')
    writeFileSync(join(dshHome, '.credentials.yaml'), 'deepseek-account:\n  accessToken: tok-valid-fixture\n', 'utf8')

    // API-key-only without isolated CONDUCTABLE_TEST_CLAUDE_HOME must never resolve to ~/.claude.
    const apiKeyOnlyReport = await checkRingPreflight({
      CONDUCTABLE_TEST_DSH_HOME: dshHome,
      CONDUCTABLE_TEST_ANTHROPIC_API_KEY: 'sk-ant-placeholder-for-preflight-check',
    })
    const claudeApiKeyOnly = apiKeyOnlyReport.harnesses.find((h) => h.harness === 'claude')
    expect(claudeApiKeyOnly?.ready).toBe(false)
    expect(claudeApiKeyOnly?.homeDir).toBeNull()
    expect(claudeApiKeyOnly?.reason).toContain('CONDUCTABLE_TEST_CLAUDE_HOME')
    expect(apiKeyOnlyReport.dshClaudeReady).toBe(false)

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

    // Valid isolated Claude home + ambient auth/endpoint override vars MUST be refused as NOT_VERIFIED.
    const ambientBlocked = await checkRingPreflight({
      CONDUCTABLE_TEST_DSH_HOME: dshHome,
      CONDUCTABLE_TEST_CLAUDE_HOME: validClaudeHome,
      ANTHROPIC_API_KEY: 'ambient-sentinel-value',
      ANTHROPIC_AUTH_TOKEN: 'ambient-token-sentinel',
      ANTHROPIC_BASE_URL: 'https://fixture.invalid',
      ANTHROPIC_CUSTOM_HEADERS: 'x-test: 1',
    })
    const claudeAmbient = ambientBlocked.harnesses.find((h) => h.harness === 'claude')
    expect(claudeAmbient?.ready).toBe(false)
    expect(claudeAmbient?.reason).toContain('ANTHROPIC_API_KEY')
    expect(claudeAmbient?.reason).toContain('ANTHROPIC_BASE_URL')
    expect(ambientBlocked.dshClaudeReady).toBe(false)

    // Defense-in-depth: runLiveMsg03Ring also refuses ambient overrides even if given a ready report.
    const runnerAmbientRes = await runLiveMsg03Ring({
      report: positive,
      env: { ANTHROPIC_API_KEY: 'ambient-sentinel-value' },
      rootDir: root,
    })
    expect(runnerAmbientRes.status).toBe('NOT_VERIFIED')
    expect(runnerAmbientRes.evidence.manifest.status).toBe('NOT_VERIFIED')
    expect(runnerAmbientRes.evidence.manifest.credentialsPresent).toBe(false)
  })

  it('refuses missing or mismatched ToolExecution.agent.id in the generated DSH driver plugin handler before forwarding', async () => {
    const dir = makeTempDir('conductable-dsh-plugin-handler-')
    const pluginPath = join(dir, 'driver.mjs')
    writeFileSync(pluginPath, buildDshRingDriverPlugin('0.4.1-alpha.1'), 'utf8')
    const mod = (await import(pathToFileURL(pluginPath).href)) as {
      createRingNativeToolExecute: (
        expectedAgentId: string,
        toolName: string,
        forward: (caller: string, tool: string, args: Record<string, unknown>) => Promise<unknown>,
      ) => (args: Record<string, unknown> | undefined, exec?: { agent?: { id?: string } }) => Promise<unknown>
    }

    const forwarded: Array<{ caller: string; tool: string }> = []
    const execute = mod.createRingNativeToolExecute(
      'dsh-agent-1',
      'conductable_send',
      async (caller, tool) => {
        forwarded.push({ caller, tool })
        return { ok: true }
      },
    )

    await expect(execute({ to: 'p_claude' }, {})).rejects.toThrow('MISSING_AGENT_CALLER')
    await expect(execute({ to: 'p_claude' }, { agent: { id: 'other-agent' } })).rejects.toThrow(
      'CALLER_MISMATCH',
    )
    expect(forwarded).toHaveLength(0)

    await expect(
      execute({ to: 'p_claude' }, { agent: { id: 'dsh-agent-1' } }),
    ).resolves.toEqual({ ok: true })
    expect(forwarded).toEqual([{ caller: 'dsh-agent-1', tool: 'conductable_send' }])
  })

  it('scopes MCP tool auto-approval strictly to the attached serverName and exact conductable tool names', () => {
    expect(
      isAllowedRingToolRequest('codex', 'conductable', {
        serverName: 'conductable',
        toolName: 'conductable_send',
      }),
    ).toBe(true)
    expect(
      isAllowedRingToolRequest('codex', 'conductable', {
        serverName: 'other',
        toolName: 'conductable_send',
      }),
    ).toBe(false)
    expect(
      isAllowedRingToolRequest('codex', 'conductable', {
        toolName: 'conductable_send',
      }),
    ).toBe(false)

    expect(
      isAllowedRingToolRequest('claude', 'conductable', {
        toolName: 'mcp__conductable__conductable_ack',
      }),
    ).toBe(true)
    expect(
      isAllowedRingToolRequest('claude', 'conductable', {
        toolName: 'mcp__other__conductable_ack',
      }),
    ).toBe(false)
    expect(
      isAllowedRingToolRequest('claude', 'conductable', {
        toolName: 'conductable_ack',
      }),
    ).toBe(false)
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

  it('verifies runner partial NOT_VERIFIED, full 12-hop forward+reverse PASS (scripted mode), and forward-only/empty FAIL negative controls', async () => {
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
    expect(partialRes.verifiedHops[0]?.observedStates).toEqual(['accepted', 'delivered', 'processed'])
    expect(partialRes.verifiedHops[1]?.observedStates).toEqual(['accepted', 'delivered', 'processed'])
    expect(partialRes.verifiedHops[1]?.replyTo).toBe(partialRes.verifiedHops[0]?.messageId)
    expect(partialRes.evidence.manifest.status).toBe('NOT_VERIFIED')
    expect(partialRes.evidence.manifest.mode).toBe('deterministic')
    expect(partialRes.models.every((m) => m.kind === 'scripted')).toBe(true)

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
    expect(fullRes.verifiedHops).toHaveLength(12)
    for (const hop of fullRes.verifiedHops) {
      expect(hop.observedStates).toEqual(['accepted', 'delivered', 'processed'])
    }
    const replies = fullRes.verifiedHops.filter((h) => h.kind === 'reply')
    expect(replies).toHaveLength(6)
    expect(replies.every((r) => Boolean(r.replyTo))).toBe(true)
    // Injected/scripted sessions MUST NEVER write mode='real' or kind='real'.
    expect(fullRes.evidence.manifest.mode).toBe('deterministic')
    expect(fullRes.evidence.manifest.credentialsPresent).toBeNull()
    expect(fullRes.models.every((m) => m.kind === 'scripted')).toBe(true)

    // Negative control 1: forward-only 3 sends without linked replies or reverse ring -> FAIL.
    const forwardOnlyRes = await runLiveMsg03Ring({
      report: fullReport,
      createSession: createToolBackedLiveSessionFactory({ forwardSendsOnly: true }),
      rootDir: root,
    })
    expect(forwardOnlyRes.status).toBe('FAIL')
    expect(forwardOnlyRes.verifiedHops).toHaveLength(3)
    expect(forwardOnlyRes.evidence.manifest.status).toBe('FAIL')

    // Negative control 2: substituting a direct send (live-rev-send-1) with a conductable_reply -> FAIL.
    const replyForSendRes = await runLiveMsg03Ring({
      report: fullReport,
      createSession: createToolBackedLiveSessionFactory({ substituteRevSend1WithReply: true }),
      rootDir: root,
    })
    expect(replyForSendRes.status).toBe('FAIL')
    expect(replyForSendRes.verifiedHops.length).toBeLessThan(12)
    expect(replyForSendRes.evidence.manifest.status).toBe('FAIL')

    // Negative control 3: zero tool calls -> FAIL.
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
    expect(result.verifiedHops).toHaveLength(12)
    expect(result.harnessStatus).toEqual({ dsh: 'PASS', codex: 'PASS', claude: 'PASS' })
  }, 420_000)
})
