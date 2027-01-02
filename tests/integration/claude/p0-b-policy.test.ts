/**
 * Deterministic offline tests for P0-B approval policies, digest binding, replay rejection,
 * CLI argument validation, and sentinel-secret redaction.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { asRequestId } from '../../../packages/api-v1/src/common/index.js'
import type { RuntimeEventV1 } from '../../../packages/api-v1/src/session/index.js'
import {
  ClaudeRuntimeProvider,
  ClaudeSdkTransport,
  createClaudeProvider,
  resolveClaudeConfig,
} from '../../../packages/provider-claude/src/index.js'
import {
  ProbeArgumentError,
  ProbeRuntimeError,
  assertAllChecksPassed,
  canonicalActionDigest,
  createDeferredApprovalGate,
  createInitialDeferHookPolicy,
  createScopedApprovalPolicy,
  isPathInsideWorkspace,
  parseScenarioArg,
} from './p0-b-policy.mjs'
import { buildSubprocessEnv } from '../../../packages/provider-claude/src/infra/sdk-transport.js'
import {
  TMP_ROOT,
  applyIsolatedClaudeProcessEnv,
  assertNotDesignatedClaudeTestHome,
  cloneClaudeAuthToDisposableConfigDir,
  createEphemeralClaudeConfigDir,
  hasClaudeConfigAuth,
  loadPinnedSdk,
  prepareDisposableProbeEnv,
  prepareProbeEnv,
  redactValue,
  summarizeMessage,
  withIsolatedP0bEnv,
} from './p0-b-support.mjs'
import { createRealClaudeLiveSession } from '../../probes/ring/live-ring-runner.js'
import { checkRingPreflight } from '../../probes/ring/ring-preflight.js'
import { preflightThreeHomesIsolated } from '../../probes/scenarios/e01-e02-live-helpers.js'
import { createClaudeE02Session } from '../../probes/scenarios/e02-live-runner.js'
import { createClaudeE03Session } from '../../probes/scenarios/e03-live-runner.js'
import { createResolvedToolAttachment } from '../../../packages/api-v1/src/session/index.js'
import { decideProv03Approval, evaluateInterruptEvidence } from './prov-03-smoke.mjs'
import {
  resolveClaudeProbeAuth,
  writeClaudeMissingCredentialsEvidence,
} from '../../probes/claude/evidence.js'

async function runAdapterInterruptCase(mode: 'aborted_streaming' | 'max_tokens' | 'pipe_error') {
  let releaseTurn: (() => void) | null = null
  const fakeQueryFn = ((input: { readonly options?: { readonly sessionId?: string } }) => {
    const sid = input.options?.sessionId ?? '11111111-1111-4111-8111-111111111111'
    const gen = (async function* () {
      yield { type: 'system', subtype: 'init', session_id: sid, model: 'test', claude_code_version: '2.1.358' }
      await new Promise<void>((r) => {
        releaseTurn = r
      })
      if (mode === 'pipe_error') throw new Error('EPIPE: broken pipe')
      if (mode === 'max_tokens') {
        yield { type: 'result', subtype: 'success', is_error: false, stop_reason: 'max_tokens', terminal_reason: 'completed' }
        return
      }
      yield {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        stop_reason: null,
        terminal_reason: 'aborted_streaming',
      }
      throw new Error('Claude Code returned an error result: [ede_diagnostic]')
    })()
    return Object.assign(gen, {
      interrupt: async () => {
        releaseTurn?.()
      },
      close: () => {
        releaseTurn?.()
      },
    })
  }) as unknown as ConstructorParameters<typeof ClaudeSdkTransport>[2]

  const transport = new ClaudeSdkTransport(resolveClaudeConfig({ configDir: '/tmp/unused-m16-case' }), undefined, fakeQueryFn)
  const provider = new ClaudeRuntimeProvider(transport)
  const events: RuntimeEventV1[] = []
  provider.subscribe((e) => events.push(e))

  const createReceipt = await provider.create({
    requestId: asRequestId(`m16-create-${mode}`),
    workspace: { rootPath: '/tmp/ws' },
    initialPrompt: 'work',
  })
  const ref = createReceipt.data?.sessionRef
  const liveExecutionId = createReceipt.data?.execution?.nativeExecutionId
  if (!ref || !liveExecutionId) throw new Error('expected live create')

  const intReceipt = await provider.execute(ref, {
    kind: 'interrupt',
    requestId: asRequestId(`m16-int-${mode}`),
  })
  for (let i = 0; i < 40; i += 1) {
    if ((await provider.snapshot(ref)).activity === 'idle') break
    await new Promise((r) => setTimeout(r, 5))
  }
  const turnDone = events.find((e) => e.kind === 'turn.completed')
  const settled = events.find((e) => e.kind === 'command.settled' && e.requestId === `m16-create-${mode}`)
  provider.dispose()
  return {
    evidencePass: evaluateInterruptEvidence({
      sendAccepted: createReceipt.status === 'accepted',
      liveExecutionId,
      interruptReceiptStatus: intReceipt.status,
      turnCompletedExecutionId: turnDone?.kind === 'turn.completed' ? turnDone.execution.nativeExecutionId : null,
      turnCompletedOutcome: turnDone?.kind === 'turn.completed' ? turnDone.outcome : null,
    }),
    turnOutcome: turnDone?.kind === 'turn.completed' ? turnDone.outcome : null,
    settledOutcome: settled?.kind === 'command.settled' ? settled.outcome : null,
  }
}

describe('P0-B scoped approval policy', () => {
  const ws = '/tmp/conductable-p0b-ws'
  const policy = createScopedApprovalPolicy({
    workspaceRoot: ws,
    allowedWritePath: 'approved.txt',
    expectedWriteContent: 'ALLOW_OK',
    allowedMcpTool: 'mcp__conductable__conductable_ping',
    allowedMcpServer: 'conductable',
  })

  it('allows only exact in-workspace Write with expected content and trusted SDK MCP tool', () => {
    expect(
      policy('Write', { file_path: `${ws}/approved.txt`, content: 'ALLOW_OK' }, {}),
    ).toEqual({ behavior: 'allow' })
    expect(
      policy(
        'mcp__conductable__conductable_ping',
        { note: 'hi' },
        { mcpServer: { name: 'conductable', source: 'sdk' } },
      ),
    ).toEqual({ behavior: 'allow' })
  })

  it('denies outside-workspace paths, wrong content, untrusted MCP sources, and unrelated tools', () => {
    expect(isPathInsideWorkspace(ws, `${ws}/../approved.txt`)).toBe(false)
    expect(policy('Write', { file_path: '/etc/approved.txt', content: 'ALLOW_OK' }, {}).behavior).toBe('deny')
    expect(policy('Write', { file_path: `${ws}/../approved.txt`, content: 'ALLOW_OK' }, {}).behavior).toBe('deny')
    expect(policy('Write', { file_path: `${ws}/approved.txt`, content: 'TAMPERED' }, {}).behavior).toBe('deny')
    expect(policy('Bash', { command: 'rm -rf /' }, {}).behavior).toBe('deny')
    expect(
      policy(
        'mcp__conductable__conductable_ping',
        { note: 'spoof' },
        { mcpServer: { name: 'conductable', source: 'project' } },
      ).behavior,
    ).toBe('deny')
  })
})

describe('P0-B deferred approval gate', () => {
  const originalInput = { file_path: '/tmp/ws/deferred.txt', content: 'DEFERRED_OK' }
  const digest = canonicalActionDigest('Write', originalInput)

  it('approves exact (session, toolUseId, toolName, digest) once and rejects replay', () => {
    const gate = createDeferredApprovalGate({
      sessionId: 'sess-1',
      toolUseId: 'toolu-1',
      toolName: 'Write',
      actionDigest: digest,
    })

    expect(gate.evaluatePreToolUse('sess-1', 'toolu-1', 'Write', originalInput)).toEqual({
      allowed: true,
      reason: 'matched',
    })
    expect(gate.evaluateCanUseTool('sess-1', 'toolu-1', 'Write', originalInput)).toEqual({
      allowed: true,
      reason: 'matched',
    })
    expect(gate.evaluatePreToolUse('sess-1', 'toolu-1', 'Write', originalInput)).toEqual({
      allowed: false,
      reason: 'replay_rejected',
    })
    expect(gate.evaluateCanUseTool('sess-1', 'toolu-1', 'Write', originalInput)).toEqual({
      allowed: false,
      reason: 'unapproved_tool_call',
    })
  })

  it('denies wrong session, changed input, and unrelated tools in both callbacks', () => {
    const gate = createDeferredApprovalGate({
      sessionId: 'sess-1',
      toolUseId: 'toolu-1',
      toolName: 'Write',
      actionDigest: digest,
    })

    expect(gate.evaluatePreToolUse('sess-other', 'toolu-1', 'Write', originalInput).reason).toBe('session_mismatch')
    expect(
      gate.evaluatePreToolUse('sess-1', 'toolu-1', 'Write', { ...originalInput, content: 'CHANGED' }).reason,
    ).toBe('input_digest_mismatch')
    expect(gate.evaluatePreToolUse('sess-1', 'toolu-1', 'Bash', originalInput).reason).toBe('tool_name_mismatch')
    expect(gate.evaluateCanUseTool('sess-1', 'toolu-unrelated', 'Bash', { command: 'ls' }).reason).toBe(
      'unapproved_tool_call',
    )
  })

  it('computes the trusted fixture digest independently and denies unrelated path/content in both hooks and resume gate', () => {
    const ws = '/tmp/conductable-p0b3-ws'
    const initialPolicy = createInitialDeferHookPolicy({
      workspaceRoot: ws,
      targetPath: 'deferred.txt',
      expectedContent: 'DEFERRED_OK',
    })
    const unrelatedWrite = { file_path: '/outside/unrelated.txt', content: 'wrong' }

    expect(initialPolicy.evaluate('Write', unrelatedWrite)).toEqual({ decision: 'deny', reason: 'path_mismatch' })
    expect(initialPolicy.evaluate('Write', { file_path: `${ws}/deferred.txt`, content: 'wrong' })).toEqual({
      decision: 'deny',
      reason: 'content_mismatch',
    })
    expect(initialPolicy.evaluate('Bash', { command: 'echo hi' })).toEqual({
      decision: 'deny',
      reason: 'unrelated_tool',
    })
    expect(initialPolicy.evaluate('Write', { file_path: `${ws}/deferred.txt`, content: 'DEFERRED_OK' })).toEqual({
      decision: 'defer',
      reason: 'matched_fixture_write',
    })

    const resumeGate = createDeferredApprovalGate({
      sessionId: 'sess-1',
      toolUseId: 'toolu-1',
      toolName: 'Write',
      actionDigest: initialPolicy.expectedDigest,
    })
    expect(resumeGate.evaluatePreToolUse('sess-1', 'toolu-1', 'Write', unrelatedWrite).allowed).toBe(false)
    expect(resumeGate.evaluateCanUseTool('sess-1', 'toolu-1', 'Write', unrelatedWrite).allowed).toBe(false)
  })
})

describe('P0-B CLI validation and trace redaction', () => {
  it('throws typed ProbeArgumentError for unknown scenarios and ProbeRuntimeError for false checks', () => {
    expect(parseScenarioArg('all')).toBe('all')
    expect(() => parseScenarioArg('99')).toThrow(ProbeArgumentError)
    expect(() => assertAllChecksPassed('P0-B.1', { ok: true, bad: false })).toThrow(ProbeRuntimeError)
    expect(() => assertAllChecksPassed('P0-B.1', {})).toThrow(ProbeRuntimeError)
  })

  it('redacts Bearer tokens, API keys, emails, and strips raw tool inputs from trace summaries', () => {
    const sentinelBearer = 'SENTINEL_BEARER_TOKEN_XYZ123'
    const sentinelKey = 'sk-ant-SENTINEL_KEY_98765'
    const redacted = redactValue({
      stderr: `Authorization: Bearer ${sentinelBearer} key=${sentinelKey} user@example.com`,
      apiKeySource: 'apiKeyHelper',
    })
    const serialized = JSON.stringify(redacted)
    expect(serialized).not.toContain(sentinelBearer)
    expect(serialized).not.toContain(sentinelKey)
    expect(serialized).not.toContain('user@example.com')
    expect(serialized).toContain('apiKeyHelper')

    const summary = summarizeMessage({
      type: 'assistant',
      session_id: 's1',
      uuid: 'u1',
      message: {
        content: [{ type: 'tool_use', id: 't1', name: 'Write', input: { secret: sentinelBearer } }],
      },
    })
    expect(JSON.stringify(summary)).not.toContain(sentinelBearer)
  })
})

describe('PROV-03 smoke approval resolver (Blocker 1 regression)', () => {
  it('approves only exact expected Write digest and counts denial only for intended denied Write', () => {
    const allowDigest = canonicalActionDigest('Write', { file_path: '/tmp/ws/smoke-approved.txt', content: 'SMOKE_OK' })
    const denyDigest = canonicalActionDigest('Write', { file_path: '/tmp/ws/smoke-denied.txt', content: 'SHOULD_BE_DENIED' })
    const outsideDigest = canonicalActionDigest('Write', { file_path: '/etc/outside.txt', content: 'SMOKE_OK' })
    const spec = { expectedAllowDigest: allowDigest, expectedDenyDigest: denyDigest }

    // Outside-workspace Write as the VERY FIRST Write must be denied and NOT counted as expected deny.
    expect(
      decideProv03Approval({ actionDigest: outsideDigest, detail: { toolName: 'Write' } }, spec),
    ).toEqual({ action: 'deny', kind: 'unexpected_denied' })

    expect(
      decideProv03Approval({ actionDigest: allowDigest, detail: { toolName: 'Write' } }, spec),
    ).toEqual({ action: 'approve', kind: 'write_allow' })

    expect(
      decideProv03Approval({ actionDigest: denyDigest, detail: { toolName: 'Write' } }, spec),
    ).toEqual({ action: 'deny', kind: 'write_deny_expected' })

    expect(
      decideProv03Approval(
        {
          actionDigest: 'any',
          detail: { toolName: 'mcp__conductable__conductable_ping', mcpServer: { name: 'conductable', source: 'sdk' } },
        },
        spec,
      ),
    ).toEqual({ action: 'approve', kind: 'mcp_allow' })
  })

  it('M16: rejects natural completion before interrupt and requires interrupted outcome for the exact live execution', () => {
    expect(
      evaluateInterruptEvidence({
        sendAccepted: true,
        liveExecutionId: 'sess:turn-3',
        interruptReceiptStatus: 'accepted',
        turnCompletedExecutionId: 'sess:turn-3',
        turnCompletedOutcome: 'completed',
      }),
    ).toBe(false)

    expect(
      evaluateInterruptEvidence({
        sendAccepted: true,
        liveExecutionId: 'sess:turn-3',
        interruptReceiptStatus: 'rejected',
        turnCompletedExecutionId: 'sess:turn-3',
        turnCompletedOutcome: 'interrupted',
      }),
    ).toBe(false)

    expect(
      evaluateInterruptEvidence({
        sendAccepted: true,
        liveExecutionId: 'sess:turn-3',
        interruptReceiptStatus: 'accepted',
        turnCompletedExecutionId: 'sess:turn-2',
        turnCompletedOutcome: 'interrupted',
      }),
    ).toBe(false)

    expect(
      evaluateInterruptEvidence({
        sendAccepted: true,
        liveExecutionId: 'sess:turn-3',
        interruptReceiptStatus: 'accepted',
        turnCompletedExecutionId: 'sess:turn-3',
        turnCompletedOutcome: 'interrupted',
      }),
    ).toBe(true)
  })

  it('M16 adapter path: preserves SDK cancellation, keeps max_tokens natural, and reports pipe errors as uncertain', async () => {
    const cancelled = await runAdapterInterruptCase('aborted_streaming')
    expect(cancelled).toEqual({ evidencePass: true, turnOutcome: 'interrupted', settledOutcome: 'completed' })

    const maxTokens = await runAdapterInterruptCase('max_tokens')
    expect(maxTokens).toEqual({ evidencePass: false, turnOutcome: 'completed', settledOutcome: 'completed' })

    const pipeError = await runAdapterInterruptCase('pipe_error')
    expect(pipeError).toEqual({ evidencePass: false, turnOutcome: 'failed', settledOutcome: 'in-doubt' })
  })

  it('credential isolation: empty HOME plus no explicit env yields NOT_VERIFIED and derives no CLAUDE_CONFIG_DIR', async () => {
    const emptyHome = mkdtempSync(join(tmpdir(), 'claude-empty-home-'))
    const authDir = mkdtempSync(join(tmpdir(), 'claude-explicit-home-'))
    const tmpEvidenceRoot = mkdtempSync(join(tmpdir(), 'claude-not-verified-'))
    const saved = {
      HOME: process.env['HOME'],
      ANTHROPIC_API_KEY: process.env['ANTHROPIC_API_KEY'],
      CLAUDE_CONFIG_DIR: process.env['CLAUDE_CONFIG_DIR'],
      CONDUCTABLE_TEST_CLAUDE_HOME: process.env['CONDUCTABLE_TEST_CLAUDE_HOME'],
    }
    try {
      // 1. resolveClaudeProbeAuth never derives a path under HOME.
      expect(resolveClaudeProbeAuth({ HOME: emptyHome })).toEqual({
        hasCredentials: false,
        configDir: null,
        authMode: 'none',
      })
      expect(resolveClaudeProbeAuth({ HOME: '' })).toEqual({
        hasCredentials: false,
        configDir: null,
        authMode: 'none',
      })

      // 2. Missing credentials evidence records NOT_VERIFIED.
      const written = writeClaudeMissingCredentialsEvidence('empty-home-guard', tmpEvidenceRoot)
      const manifest = JSON.parse(readFileSync(written.manifestPath, 'utf8')) as { status?: string }
      expect(manifest.status).toBe('NOT_VERIFIED')

      // 3. prepareProbeEnv fails closed when CONDUCTABLE_TEST_CLAUDE_HOME is absent.
      expect(() => prepareProbeEnv({ HOME: emptyHome })).toThrow(/CONDUCTABLE_TEST_CLAUDE_HOME/)

      // 4. tests/smoke/claude.mjs returns NOT_VERIFIED and leaves CLAUDE_CONFIG_DIR unset when no env is set,
      //    and rejects empty dirs or empty "{}" .credentials.json for CONDUCTABLE_TEST_CLAUDE_HOME.
      process.env['HOME'] = emptyHome
      delete process.env['ANTHROPIC_API_KEY']
      delete process.env['CLAUDE_CONFIG_DIR']
      delete process.env['CONDUCTABLE_TEST_CLAUDE_HOME']
      const smokeDriver = (await import('../../smoke/claude.mjs')) as {
        run: () => Promise<{ status: string; actual?: string; notes?: string }>
      }
      const smokeRes = await smokeDriver.run()
      expect(smokeRes.status).toBe('NOT_VERIFIED')
      expect(smokeRes.actual).toContain('CONDUCTABLE_TEST_CLAUDE_HOME')
      expect(process.env['CLAUDE_CONFIG_DIR']).toBeUndefined()

      for (const envVar of ['CLAUDE_CONFIG_DIR', 'CONDUCTABLE_TEST_CLAUDE_HOME'] as const) {
        const emptyCfg = mkdtempSync(join(tmpdir(), `claude-smoke-empty-${envVar}-`))
        try {
          process.env[envVar] = emptyCfg
          expect((await smokeDriver.run()).status).toBe('NOT_VERIFIED')
          writeFileSync(join(emptyCfg, '.credentials.json'), '{}\n', 'utf8')
          expect((await smokeDriver.run()).status).toBe('NOT_VERIFIED')
        } finally {
          delete process.env[envVar]
          rmSync(emptyCfg, { recursive: true, force: true })
        }
      }

      // 5. Ambient-only CLAUDE_CONFIG_DIR / ANTHROPIC_API_KEY gives NOT_VERIFIED;
      //    ambient + designated CONDUCTABLE_TEST_CLAUDE_HOME selects designated and strips ambient values from child env.
      const ambientDir = mkdtempSync(join(tmpdir(), 'claude-ambient-dir-'))
      try {
        writeFileSync(join(authDir, 'settings.json'), JSON.stringify({ apiKeyHelper: '/bin/true' }), 'utf8')
        writeFileSync(join(ambientDir, 'settings.json'), JSON.stringify({ apiKeyHelper: '/bin/true' }), 'utf8')

        // Ambient-only -> NOT_VERIFIED / throws.
        expect(
          resolveClaudeProbeAuth({
            HOME: emptyHome,
            CLAUDE_CONFIG_DIR: ambientDir,
            ANTHROPIC_API_KEY: 'synthetic-ambient-key-for-test',
          }),
        ).toEqual({ hasCredentials: false, configDir: null, authMode: 'none' })
        expect(() =>
          prepareProbeEnv({
            HOME: emptyHome,
            CLAUDE_CONFIG_DIR: ambientDir,
            ANTHROPIC_API_KEY: 'synthetic-ambient-key-for-test',
          }),
        ).toThrow(/CONDUCTABLE_TEST_CLAUDE_HOME/)

        process.env['CLAUDE_CONFIG_DIR'] = ambientDir
        process.env['ANTHROPIC_API_KEY'] = 'synthetic-ambient-key-for-test'
        const ambientOnlySmoke = await smokeDriver.run()
        expect(ambientOnlySmoke.status).toBe('NOT_VERIFIED')
        expect(ambientOnlySmoke.actual).toContain('CONDUCTABLE_TEST_CLAUDE_HOME')
        delete process.env['CLAUDE_CONFIG_DIR']
        delete process.env['ANTHROPIC_API_KEY']

        // Ambient + designated -> selects designated and child env + provider buildSubprocessEnv have NO ambient ANTHROPIC_* values.
        const ambientInput = {
          HOME: emptyHome,
          CLAUDE_CONFIG_DIR: ambientDir,
          ANTHROPIC_API_KEY: 'synthetic-ambient-key-for-test',
          ANTHROPIC_AUTH_TOKEN: 'synthetic-ambient-token-for-test',
          ANTHROPIC_BASE_URL: 'https://ambient.example.test',
          ANTHROPIC_CUSTOM_HEADERS: 'X-Ambient: 1',
          CONDUCTABLE_TEST_CLAUDE_HOME: authDir,
        }
        expect(resolveClaudeProbeAuth(ambientInput)).toEqual({
          hasCredentials: true,
          configDir: authDir,
          authMode: 'config-dir',
        })
        const prepared = prepareDisposableProbeEnv(ambientInput)
        try {
          expect(prepared.configDir).not.toBe(authDir)
          expect(prepared.env['CLAUDE_CONFIG_DIR']).toBe(prepared.configDir)
          expect(statSync(prepared.configDir).mode & 0o777).toBe(0o700)
          expect(statSync(join(prepared.configDir, 'settings.json')).mode & 0o777).toBe(0o600)
          expect(() => assertNotDesignatedClaudeTestHome(prepared.configDir, ambientInput)).not.toThrow()
          expect(prepared.env['ANTHROPIC_API_KEY']).toBeUndefined()
          expect(prepared.env['ANTHROPIC_AUTH_TOKEN']).toBeUndefined()
          expect(prepared.env['ANTHROPIC_BASE_URL']).toBeUndefined()
          expect(prepared.env['ANTHROPIC_CUSTOM_HEADERS']).toBeUndefined()

          // Passing the designated test home directly (or via symlink) MUST fail closed.
          expect(() => applyIsolatedClaudeProcessEnv(authDir, ambientInput)).toThrow(/CONDUCTABLE_TEST_CLAUDE_HOME/)
          const linkPath = join(emptyHome, 'claude-home-link')
          symlinkSync(authDir, linkPath)
          expect(() => assertNotDesignatedClaudeTestHome(linkPath, ambientInput)).toThrow(/CONDUCTABLE_TEST_CLAUDE_HOME/)

          // Scoped process.env isolation ensures provider's buildSubprocessEnv(disposableDir) sees ZERO ambient ANTHROPIC_* keys.
          const prevAnthropic = {
            ANTHROPIC_API_KEY: process.env['ANTHROPIC_API_KEY'],
            ANTHROPIC_AUTH_TOKEN: process.env['ANTHROPIC_AUTH_TOKEN'],
            ANTHROPIC_BASE_URL: process.env['ANTHROPIC_BASE_URL'],
            ANTHROPIC_CUSTOM_HEADERS: process.env['ANTHROPIC_CUSTOM_HEADERS'],
          }
          process.env['ANTHROPIC_API_KEY'] = 'synthetic-ambient-key-for-test'
          process.env['ANTHROPIC_AUTH_TOKEN'] = 'synthetic-ambient-token-for-test'
          process.env['ANTHROPIC_BASE_URL'] = 'https://ambient.example.test'
          process.env['ANTHROPIC_CUSTOM_HEADERS'] = 'X-Ambient: 1'
          const restoreIsolated = applyIsolatedClaudeProcessEnv(prepared.configDir, ambientInput)
          try {
            const providerEnv = buildSubprocessEnv(prepared.configDir)
            expect(providerEnv['CLAUDE_CONFIG_DIR']).toBe(prepared.configDir)
            expect(providerEnv['CLAUDE_CONFIG_DIR']).not.toBe(authDir)
            expect(providerEnv['ANTHROPIC_API_KEY']).toBeUndefined()
            expect(providerEnv['ANTHROPIC_AUTH_TOKEN']).toBeUndefined()
            expect(providerEnv['ANTHROPIC_BASE_URL']).toBeUndefined()
            expect(providerEnv['ANTHROPIC_CUSTOM_HEADERS']).toBeUndefined()
          } finally {
            restoreIsolated()
            for (const [k, v] of Object.entries(prevAnthropic)) {
              if (v === undefined) delete process.env[k]
              else process.env[k] = v
            }
          }
        } finally {
          prepared.dispose()
        }
        expect(existsSync(prepared.configDir)).toBe(false)
      } finally {
        rmSync(ambientDir, { recursive: true, force: true })
      }

      // 6. Offline reservation test: isolated mode-0700 ephemeral config dir outside HOME supports prompt-less create().
      const ephemeralParent = mkdtempSync(join(tmpdir(), 'claude-ephemeral-parent-'))
      const wsDir = mkdtempSync(join(tmpdir(), 'claude-apikey-ws-'))
      try {
        const allocatedDir = createEphemeralClaudeConfigDir(ephemeralParent)
        expect(allocatedDir.startsWith(emptyHome)).toBe(false)
        const provider = createClaudeProvider({
          configDir: allocatedDir,
          defaultWorkspace: { rootPath: wsDir },
        })
        try {
          const receipt = await provider.create({
            requestId: asRequestId('offline-ephemeral-empty-create'),
            workspace: { rootPath: wsDir },
          })
          expect(receipt.status).toBe('accepted')
          expect(receipt.data?.nativeState).toBe('reserved')
        } finally {
          provider.dispose()
        }
      } finally {
        rmSync(ephemeralParent, { recursive: true, force: true })
        rmSync(wsDir, { recursive: true, force: true })
      }
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      rmSync(emptyHome, { recursive: true, force: true })
      rmSync(authDir, { recursive: true, force: true })
      rmSync(tmpEvidenceRoot, { recursive: true, force: true })
    }
  })

  it('P0-B parent-side SDK history read uses designated CONDUCTABLE_TEST_CLAUDE_HOME over ambient CLAUDE_CONFIG_DIR', async () => {
    const ambientDir = mkdtempSync(join(tmpdir(), 'claude-p0b-ambient-'))
    const designatedDir = mkdtempSync(join(tmpdir(), 'claude-p0b-designated-'))
    const wsDir = mkdtempSync(join(tmpdir(), 'claude-p0b-ws-'))
    const saved = {
      CLAUDE_CONFIG_DIR: process.env['CLAUDE_CONFIG_DIR'],
      CONDUCTABLE_TEST_CLAUDE_HOME: process.env['CONDUCTABLE_TEST_CLAUDE_HOME'],
      ANTHROPIC_API_KEY: process.env['ANTHROPIC_API_KEY'],
    }
    try {
      const canonicalWs = realpathSync(wsDir)
      const encodedProjectDir = canonicalWs.replace(/[^A-Za-z0-9]/g, '-')
      const sessionId = '33333333-3333-4333-8333-333333333333'

      const writeFixtureTranscript = (rootDir: string, marker: string): void => {
        writeFileSync(join(rootDir, 'settings.json'), JSON.stringify({ apiKeyHelper: '/bin/true' }), 'utf8')
        const projectDir = join(rootDir, 'projects', encodedProjectDir)
        mkdirSync(projectDir, { recursive: true })
        const entry = {
          type: 'assistant',
          uuid: '44444444-4444-4444-8444-444444444444',
          parentUuid: null,
          sessionId,
          cwd: canonicalWs,
          message: { role: 'assistant', content: [{ type: 'text', text: marker }] },
        }
        writeFileSync(join(projectDir, `${sessionId}.jsonl`), `${JSON.stringify(entry)}\n`, 'utf8')
      }

      writeFixtureTranscript(ambientDir, 'AMBIENT_TRANSCRIPT_MARKER')
      writeFileSync(join(designatedDir, 'settings.json'), JSON.stringify({ apiKeyHelper: '/bin/true' }), 'utf8')

      process.env['CLAUDE_CONFIG_DIR'] = ambientDir
      process.env['CONDUCTABLE_TEST_CLAUDE_HOME'] = designatedDir
      process.env['ANTHROPIC_API_KEY'] = 'synthetic-ambient-key-for-test'

      let disposableDirUsed = ''
      const messages = await withIsolatedP0bEnv(async (env) => {
        disposableDirUsed = String(env['CLAUDE_CONFIG_DIR'] ?? '')
        expect(disposableDirUsed).not.toBe(designatedDir)
        expect(disposableDirUsed).not.toBe(ambientDir)
        writeFixtureTranscript(disposableDirUsed, 'DISPOSABLE_TRANSCRIPT_MARKER')
        const { sdk } = await loadPinnedSdk()
        return sdk.getSessionMessages(sessionId, { dir: canonicalWs })
      })

      const serialized = JSON.stringify(messages)
      expect(serialized).toContain('DISPOSABLE_TRANSCRIPT_MARKER')
      expect(serialized).not.toContain('AMBIENT_TRANSCRIPT_MARKER')
      // Designated test home was never written to and disposable dir was deleted on exit.
      expect(existsSync(join(designatedDir, 'projects'))).toBe(false)
      expect(existsSync(disposableDirUsed)).toBe(false)
      // Parent env is restored after withIsolatedP0bEnv exits.
      expect(process.env['CLAUDE_CONFIG_DIR']).toBe(ambientDir)
      expect(process.env['ANTHROPIC_API_KEY']).toBe('synthetic-ambient-key-for-test')
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      rmSync(ambientDir, { recursive: true, force: true })
      rmSync(designatedDir, { recursive: true, force: true })
      rmSync(wsDir, { recursive: true, force: true })
    }
  })

  it('rejects ..scratch containment bypass, symlink-only auth, and nested destination before mkdir; isolates MSG-03 ring factory', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'claude-guard-strict-'))
    const symlinkOnlyHome = mkdtempSync(join(tmpdir(), 'claude-symlink-only-'))
    const helperTarget = join(fakeHome, 'real-settings.json')
    try {
      writeFileSync(helperTarget, JSON.stringify({ apiKeyHelper: '/bin/true' }), 'utf8')
      writeFileSync(join(fakeHome, 'settings.json'), JSON.stringify({ apiKeyHelper: '/bin/true' }), 'utf8')

      // 1. '..scratch' inside test home MUST be rejected (not mistaken for '../').
      const env = { CONDUCTABLE_TEST_CLAUDE_HOME: fakeHome }
      expect(() => assertNotDesignatedClaudeTestHome(join(fakeHome, '..scratch'), env)).toThrow(
        /CONDUCTABLE_TEST_CLAUDE_HOME/,
      )

      // 2. Destination nested inside source MUST fail BEFORE mkdir/copy (zero files created under source).
      const beforeEntries = readdirSync(fakeHome).toSorted()
      expect(() =>
        cloneClaudeAuthToDisposableConfigDir(fakeHome, join(fakeHome, 'nested-dest'), env),
      ).toThrow(/CONDUCTABLE_TEST_CLAUDE_HOME|inside source/)
      expect(readdirSync(fakeHome).toSorted()).toEqual(beforeEntries)

      // 3. Symlink-only settings.json MUST NOT authenticate preflight (returns false / NOT_VERIFIED).
      symlinkSync(helperTarget, join(symlinkOnlyHome, 'settings.json'))
      expect(hasClaudeConfigAuth(symlinkOnlyHome)).toBe(false)
      expect(resolveClaudeProbeAuth({ CONDUCTABLE_TEST_CLAUDE_HOME: symlinkOnlyHome })).toEqual({
        hasCredentials: false,
        configDir: null,
        authMode: 'none',
      })

      // 4. MSG-03 createRealClaudeLiveSession clones auth into a disposable dir and never writes into homeDir.
      const ringBefore = readdirSync(fakeHome).toSorted()
      const attachment = createResolvedToolAttachment(
        {
          participantId: 'p_ring_guard' as never,
          bindingId: 'b_ring_guard' as never,
          epoch: 1,
          toolsetRef: 'ts_ring_guard' as never,
          capabilityProfileRef: 'cp_ring_guard' as never,
        },
        {
          kind: 'mcp-stdio',
          serverName: 'conductable',
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
          env: {},
        },
      )
      const session = await createRealClaudeLiveSession({ homeDir: fakeHome, attachment })
      try {
        expect(readdirSync(fakeHome).toSorted()).toEqual(ringBefore)
        expect(existsSync(join(fakeHome, 'conductable-pending-sessions.json'))).toBe(false)
      } finally {
        await session.dispose()
      }
      expect(readdirSync(fakeHome).toSorted()).toEqual(ringBefore)

      // 5. Startup ENOENT (nonexistent TMPDIR) restores CLAUDE_CONFIG_DIR and removes the cloned dir.
      const disposableRoot = join(TMP_ROOT, 'disposable-config')
      const beforeCloneCount = existsSync(disposableRoot) ? readdirSync(disposableRoot).length : 0
      const savedTmpDir = process.env['TMPDIR']
      const savedCfgDir = process.env['CLAUDE_CONFIG_DIR']
      process.env['CLAUDE_CONFIG_DIR'] = '/sentinel/prior-claude-dir'
      process.env['TMPDIR'] = join(fakeHome, 'nonexistent-tmpdir-for-enoent')
      try {
        await expect(createRealClaudeLiveSession({ homeDir: fakeHome, attachment })).rejects.toThrow(/ENOENT/)
        expect(process.env['CLAUDE_CONFIG_DIR']).toBe('/sentinel/prior-claude-dir')
        const afterCloneCount = existsSync(disposableRoot) ? readdirSync(disposableRoot).length : 0
        expect(afterCloneCount).toBe(beforeCloneCount)
      } finally {
        if (savedTmpDir === undefined) delete process.env['TMPDIR']
        else process.env['TMPDIR'] = savedTmpDir
        if (savedCfgDir === undefined) delete process.env['CLAUDE_CONFIG_DIR']
        else process.env['CLAUDE_CONFIG_DIR'] = savedCfgDir
      }

      // 6. ring-preflight agrees with cloneClaudeAuthToDisposableConfigDir: rejects symlink-only .credentials.json and auth.json-only.
      const symlinkCredHome = mkdtempSync(join(tmpdir(), 'claude-ring-symlink-cred-'))
      const authJsonOnlyHome = mkdtempSync(join(tmpdir(), 'claude-ring-authjson-'))
      const regularCredHome = mkdtempSync(join(tmpdir(), 'claude-ring-regular-cred-'))
      const credTarget = join(fakeHome, 'cred-target.json')
      try {
        writeFileSync(credTarget, JSON.stringify({ accessToken: 'tok-regular' }), 'utf8')
        symlinkSync(credTarget, join(symlinkCredHome, '.credentials.json'))
        writeFileSync(join(authJsonOnlyHome, 'auth.json'), JSON.stringify({ accessToken: 'tok-authjson' }), 'utf8')
        writeFileSync(join(regularCredHome, '.credentials.json'), JSON.stringify({ accessToken: 'tok-regular' }), 'utf8')

        const symlinkReport = await checkRingPreflight({ CONDUCTABLE_TEST_CLAUDE_HOME: symlinkCredHome })
        expect(symlinkReport.harnesses.find((h) => h.harness === 'claude')?.ready).toBe(false)

        const authJsonReport = await checkRingPreflight({ CONDUCTABLE_TEST_CLAUDE_HOME: authJsonOnlyHome })
        expect(authJsonReport.harnesses.find((h) => h.harness === 'claude')?.ready).toBe(false)

        const regularReport = await checkRingPreflight({ CONDUCTABLE_TEST_CLAUDE_HOME: regularCredHome })
        expect(regularReport.harnesses.find((h) => h.harness === 'claude')?.ready).toBe(true)
      } finally {
        rmSync(symlinkCredHome, { recursive: true, force: true })
        rmSync(authJsonOnlyHome, { recursive: true, force: true })
        rmSync(regularCredHome, { recursive: true, force: true })
      }
      // 7. E01/E02 live runners & preflight never point CLAUDE_CONFIG_DIR at CONDUCTABLE_TEST_CLAUDE_HOME
      //    and clone auth into a disposable 0700 dir deleted on dispose/failure.
      const e02Ws = mkdtempSync(join(tmpdir(), 'claude-e02-guard-ws-'))
      const stubBin = mkdtempSync(join(tmpdir(), 'claude-e01-e02-stub-bin-'))
      const dshStubHome = mkdtempSync(join(tmpdir(), 'claude-e01-e02-dsh-'))
      const codexStubHome = mkdtempSync(join(tmpdir(), 'claude-e01-e02-codex-'))
      const claudeCfgLog = join(stubBin, 'claude-cfg.log')
      try {
        // 7a. E02 createClaudeE02Session clones into disposable 0700 dir, never writes to fakeHome, and cleans up.
        const beforeE02Entries = readdirSync(fakeHome).toSorted()
        const beforeE02Clones = existsSync(disposableRoot) ? readdirSync(disposableRoot).length : 0
        const e02Session = await createClaudeE02Session({
          homeDir: fakeHome,
          workspace: e02Ws,
          attachment,
          sourceEnv: env,
        })
        try {
          expect(readdirSync(fakeHome).toSorted()).toEqual(beforeE02Entries)
          expect(existsSync(join(fakeHome, 'conductable-pending-sessions.json'))).toBe(false)
        } finally {
          await e02Session.dispose()
        }
        expect(readdirSync(fakeHome).toSorted()).toEqual(beforeE02Entries)
        expect(existsSync(disposableRoot) ? readdirSync(disposableRoot).length : 0).toBe(beforeE02Clones)

        // 7a-ii. E02 createClaudeE02Session rejects symlink-only/unauthenticated home without modifying
        //        CLAUDE_CONFIG_DIR, creating disposable dirs, or writing to the home.
        const savedE02Cfg = process.env['CLAUDE_CONFIG_DIR']
        process.env['CLAUDE_CONFIG_DIR'] = '/sentinel/prior-e02-claude-dir'
        try {
          await expect(
            createClaudeE02Session({
              homeDir: symlinkOnlyHome,
              workspace: e02Ws,
              attachment,
              sourceEnv: { CONDUCTABLE_TEST_CLAUDE_HOME: symlinkOnlyHome },
            }),
          ).rejects.toThrow()
          expect(process.env['CLAUDE_CONFIG_DIR']).toBe('/sentinel/prior-e02-claude-dir')
          expect(existsSync(disposableRoot) ? readdirSync(disposableRoot).length : 0).toBe(beforeE02Clones)
          expect(readdirSync(fakeHome).toSorted()).toEqual(beforeE02Entries)
        } finally {
          if (savedE02Cfg === undefined) delete process.env['CLAUDE_CONFIG_DIR']
          else process.env['CLAUDE_CONFIG_DIR'] = savedE02Cfg
        }

        // 7a-iii. E03 createClaudeE03Session clones into disposable 0700 dir, never writes to fakeHome,
        //         cleans up on dispose, and rejects symlink-only home without mutating CLAUDE_CONFIG_DIR.
        const e03Session = await createClaudeE03Session({
          homeDir: fakeHome,
          workspace: e02Ws,
          sourceEnv: env,
        })
        try {
          expect(e03Session.configDir).not.toBe(fakeHome)
          expect(() => assertNotDesignatedClaudeTestHome(e03Session.configDir, env)).not.toThrow()
          expect(readdirSync(fakeHome).toSorted()).toEqual(beforeE02Entries)
          expect(existsSync(join(fakeHome, 'conductable-pending-sessions.json'))).toBe(false)
        } finally {
          await e03Session.dispose()
        }
        expect(readdirSync(fakeHome).toSorted()).toEqual(beforeE02Entries)
        expect(existsSync(disposableRoot) ? readdirSync(disposableRoot).length : 0).toBe(beforeE02Clones)

        const savedE03Cfg = process.env['CLAUDE_CONFIG_DIR']
        process.env['CLAUDE_CONFIG_DIR'] = '/sentinel/prior-e03-claude-dir'
        try {
          await expect(
            createClaudeE03Session({
              homeDir: symlinkOnlyHome,
              workspace: e02Ws,
              sourceEnv: { CONDUCTABLE_TEST_CLAUDE_HOME: symlinkOnlyHome },
            }),
          ).rejects.toThrow()
          expect(process.env['CLAUDE_CONFIG_DIR']).toBe('/sentinel/prior-e03-claude-dir')
          expect(existsSync(disposableRoot) ? readdirSync(disposableRoot).length : 0).toBe(beforeE02Clones)
          expect(readdirSync(fakeHome).toSorted()).toEqual(beforeE02Entries)
        } finally {
          if (savedE03Cfg === undefined) delete process.env['CLAUDE_CONFIG_DIR']
          else process.env['CLAUDE_CONFIG_DIR'] = savedE03Cfg
        }

        // 7b. preflightThreeHomesIsolated runs claude --version in an ephemeral dir (never fakeHome)
        //     and rejects symlink-only Claude auth.
        const dshBin = join(stubBin, 'dsh')
        writeFileSync(dshBin, '#!/bin/sh\necho "0.4.1-stub"\n', 'utf8')
        chmodSync(dshBin, 0o755)
        const codexBin = join(stubBin, 'codex')
        writeFileSync(codexBin, '#!/bin/sh\nif [ "$1" = "login" ]; then echo "Logged in"; exit 0; fi\necho "codex 0.1.0"\n', 'utf8')
        chmodSync(codexBin, 0o755)
        const claudeBin = join(stubBin, 'claude')
        writeFileSync(claudeBin, `#!/bin/sh\necho "$CLAUDE_CONFIG_DIR" >> "${claudeCfgLog}"\necho "2.1.0 (Claude Code)"\n`, 'utf8')
        chmodSync(claudeBin, 0o755)
        writeFileSync(join(dshStubHome, '.credentials.yaml'), 'deepseek-account:\n  accessToken: tok\n', 'utf8')

        const preOkEnv = {
          PATH: `${stubBin}:/usr/bin:/bin`,
          DSH_CLI: dshBin,
          CONDUCTABLE_TEST_DSH_HOME: dshStubHome,
          CONDUCTABLE_TEST_CODEX_HOME: codexStubHome,
          CONDUCTABLE_TEST_CLAUDE_HOME: fakeHome,
        }
        const preOk = preflightThreeHomesIsolated(preOkEnv)
        expect(preOk.ok).toBe(true)
        const observedClaudeDirs = readFileSync(claudeCfgLog, 'utf8').trim().split(/\r?\n/).filter(Boolean)
        expect(observedClaudeDirs.length).toBeGreaterThan(0)
        for (const dir of observedClaudeDirs) {
          expect(() => assertNotDesignatedClaudeTestHome(dir, preOkEnv)).not.toThrow()
        }
        expect(readdirSync(fakeHome).toSorted()).toEqual(beforeE02Entries)

        // 7b-ii. Overlapping ephemeral parent (CONDUCTABLE_TEST_CLAUDE_HOME === TMP_ROOT/ephemeral-config)
        //        must fail preflight BEFORE mkdir or claude CLI launch, with zero mutations to the home.
        const overlapHome = join(TMP_ROOT, 'ephemeral-config')
        const overlapExisted = existsSync(overlapHome)
        mkdirSync(overlapHome, { recursive: true })
        const overlapSettings = join(overlapHome, 'settings.json')
        const overlapSettingsExisted = existsSync(overlapSettings)
        const overlapSettingsPrev = overlapSettingsExisted ? readFileSync(overlapSettings, 'utf8') : null
        try {
          writeFileSync(overlapSettings, JSON.stringify({ apiKeyHelper: '/bin/true' }), 'utf8')
          const beforeOverlapEntries = readdirSync(overlapHome).toSorted()
          writeFileSync(claudeCfgLog, '', 'utf8')
          const preOverlap = preflightThreeHomesIsolated({
            PATH: `${stubBin}:/usr/bin:/bin`,
            DSH_CLI: dshBin,
            CONDUCTABLE_TEST_DSH_HOME: dshStubHome,
            CONDUCTABLE_TEST_CODEX_HOME: codexStubHome,
            CONDUCTABLE_TEST_CLAUDE_HOME: overlapHome,
          })
          expect(preOverlap.ok).toBe(false)
          expect(readFileSync(claudeCfgLog, 'utf8').trim()).toBe('')
          expect(readdirSync(overlapHome).toSorted()).toEqual(beforeOverlapEntries)
        } finally {
          if (overlapSettingsPrev !== null) writeFileSync(overlapSettings, overlapSettingsPrev, 'utf8')
          else rmSync(overlapSettings, { force: true })
          if (!overlapExisted) rmSync(overlapHome, { recursive: true, force: true })
        }

        const preSymlink = preflightThreeHomesIsolated({
          PATH: `${stubBin}:/usr/bin:/bin`,
          DSH_CLI: dshBin,
          CONDUCTABLE_TEST_DSH_HOME: dshStubHome,
          CONDUCTABLE_TEST_CODEX_HOME: codexStubHome,
          CONDUCTABLE_TEST_CLAUDE_HOME: symlinkOnlyHome,
        })
        expect(preSymlink.ok).toBe(false)

        // 7c. Static guard: E01, E02, and E03 live runners must use cloneClaudeAuthToDisposableConfigDir
        //     and must never pass preflight.claudeHome / params.homeDir / claudeRes.homeDir as configDir or CLAUDE_CONFIG_DIR.
        const scenarioDir = resolve(import.meta.dirname, '../../probes/scenarios')
        const e01Src = readFileSync(join(scenarioDir, 'e01-live-runner.ts'), 'utf8')
        const e02Src = readFileSync(join(scenarioDir, 'e02-live-runner.ts'), 'utf8')
        const e03Src = readFileSync(join(scenarioDir, 'e03-live-runner.ts'), 'utf8')
        const helpersSrc = readFileSync(join(scenarioDir, 'e01-e02-live-helpers.ts'), 'utf8')
        expect(e01Src).toContain('cloneClaudeAuthToDisposableConfigDir')
        expect(e01Src).toContain('assertNotDesignatedClaudeTestHome')
        expect(e01Src).not.toMatch(/configDir:\s*preflight\.claudeHome/)
        expect(e02Src).toContain('cloneClaudeAuthToDisposableConfigDir')
        expect(e02Src).toContain('assertNotDesignatedClaudeTestHome')
        expect(e02Src).not.toMatch(/configDir:\s*params\.homeDir/)
        expect(e03Src).toContain('cloneClaudeAuthToDisposableConfigDir')
        expect(e03Src).toContain('assertNotDesignatedClaudeTestHome')
        expect(e03Src).not.toMatch(/configDir:\s*(params\.homeDir|preflight\.claudeHome)/)
        expect(helpersSrc).not.toMatch(/CLAUDE_CONFIG_DIR:\s*claudeRes\.homeDir/)
      } finally {
        rmSync(e02Ws, { recursive: true, force: true })
        rmSync(stubBin, { recursive: true, force: true })
        rmSync(dshStubHome, { recursive: true, force: true })
        rmSync(codexStubHome, { recursive: true, force: true })
      }
    } finally {
      rmSync(fakeHome, { recursive: true, force: true })
      rmSync(symlinkOnlyHome, { recursive: true, force: true })
    }
  })
})
