/**
 * Offline & live-gated tests for the `mode=real` variant of composed E04
 * (`e04-composed-real.ts`, `R05 E04`, D309, #215).
 *
 * Offline controls verify every failure & wiring seam without invoking live models:
 * 1. Fail-closed `NOT_VERIFIED` preflight with empty env & ambient Claude override refusal.
 * 2. Disposable Codex clone (`0700`/`0600`, equal-or-inside refusal, symlink refusal, cleanup).
 * 3. Mid-setup throw cleanup: disposable Codex & Claude clones deleted and `CLAUDE_CONFIG_DIR` restored.
 * 4. Generated DSH live approval plugin verified offline against real `createDshRuntimeProvider`
 *    (`provider.create()`, `content`, rejected `/resolve` -> 409, settled completed -> 200).
 * 5. Claude `providerInstanceId: CLAUDE_PID` bridge wiring (matching opens Decision, foreign ignored).
 * 6. `resolveWithCorrelatedSettlement` + `assertStrictBridgeApplied` controls (rejected, in-doubt,
 *    disconnect/timeout, and correlated completed).
 * 7. `driveNestedConductorEscalation` controls (disabled conductor fails; wrong human address fails).
 * 8. Live-gated `runRealComposedE04({ env: process.env })` (fails closed `NOT_VERIFIED` without D309 homes).
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  asRequestId,
  conductableError,
  nowIsoTimestamp,
  ok,
} from '../../../packages/api-v1/src/common/index.js'
import type { DecisionId } from '../../../packages/api-v1/src/coordination/index.js'
import type { ParticipantId, ScopeId } from '../../../packages/api-v1/src/organization/index.js'
import {
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
  type RuntimeEventV1,
  type RuntimeProviderV1,
} from '../../../packages/api-v1/src/session/index.js'

type ProviderExecuteReceipt = Awaited<ReturnType<RuntimeProviderV1['execute']>>
import { createClaudeDecisionBridge } from '../../../packages/provider-claude/src/index.js'
import { CLAUDE_PID, runRealComposedE04 } from './e04-composed-real.js'
import {
  assertStrictBridgeApplied,
  createCorrelatedSendSettlementWaiter,
  createFakeChannelTransport,
  driveNestedConductorEscalation,
  extractCodexModelFromTraces,
  parseHumanChannelDelivery,
  resolveWithCorrelatedSettlement,
  wrapClaudeTransportForModelObservation,
} from './e04-composed-real-escalation.js'
import {
  cloneCodexAuthToDisposableDir,
  preflightE04RealHomes,
  writeDshLiveApprovalPlugin,
} from './e04-composed-real-support.js'

const ROOT = resolve(import.meta.dirname, '../../..')
const TMP_ROOT = join(ROOT, 'artifacts', 'tmp')

describe('Real-mode composed E04 (Codex + DSH + Claude, D309 disposable homes, R05 E04)', () => {
  const scratchDirs: string[] = []

  afterEach(() => {
    while (scratchDirs.length > 0) {
      const dir = scratchDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fails closed NOT_VERIFIED with zero subprocesses when D309 test homes are absent or ambient overrides exist', async () => {
    mkdirSync(TMP_ROOT, { recursive: true })
    const evidenceRoot = mkdtempSync(join(TMP_ROOT, 'e04-real-ev-'))
    scratchDirs.push(evidenceRoot)

    const result = await runRealComposedE04({ env: {}, evidenceRoot })
    expect(result.status).toBe('NOT_VERIFIED')
    expect(result.releaseGateEligible).toBe(false)
    expect(result.manifest.mode).toBe('real')
    expect(result.manifest.credentialsPresent).toBe(false)
    expect(result.manifest.models).toEqual([])
    expect(existsSync(result.written.manifestPath)).toBe(true)
    expect(result.written.logPath && existsSync(result.written.logPath)).toBe(true)
    expect(result.written.tracePath && existsSync(result.written.tracePath)).toBe(true)

    const evidenceIndexPath = resolve(ROOT, 'tools/evidence-index/index.mjs')
    const evidenceIndex = (await import(evidenceIndexPath)) as {
      parseAndValidateManifest(
        rawJson: string,
        meta: { readonly testId: string; readonly runId: string; readonly relPath: string },
      ): { readonly violations: readonly string[] }
    }
    const runId = basename(dirname(result.written.manifestPath))
    const checked = evidenceIndex.parseAndValidateManifest(readFileSync(result.written.manifestPath, 'utf8'), {
      testId: 'E04',
      runId,
      relPath: `artifacts/evidence/E04/${runId}/manifest.json`,
    })
    expect(checked.violations).toEqual([])

    const pre = preflightE04RealHomes({ ANTHROPIC_API_KEY: 'ambient-override-forbidden' })
    expect(pre.ok).toBe(false)
    if (!pre.ok) expect(pre.reasons.some((r) => r.includes('ANTHROPIC_API_KEY'))).toBe(true)

    // Empty Codex home with valid DSH + Claude homes must fail BEFORE invoking any CLI (versions.dsh === null).
    const emptyCodexParent = mkdtempSync(join(TMP_ROOT, 'e04-empty-codex-'))
    scratchDirs.push(emptyCodexParent)
    const dshDir = join(emptyCodexParent, 'dsh')
    const codexDir = join(emptyCodexParent, 'codex-empty')
    const claudeDir = join(emptyCodexParent, 'claude')
    mkdirSync(dshDir, { recursive: true })
    mkdirSync(codexDir, { recursive: true })
    mkdirSync(claudeDir, { recursive: true })
    writeFileSync(join(dshDir, '.credentials.yaml'), 'deepseek:\n  token: synthetic\n', 'utf8')
    writeFileSync(join(claudeDir, 'settings.json'), '{"apiKeyHelper":"echo synthetic"}\n', 'utf8')
    const preEmptyCodex = preflightE04RealHomes({
      CONDUCTABLE_TEST_DSH_HOME: dshDir,
      CONDUCTABLE_TEST_CODEX_HOME: codexDir,
      CONDUCTABLE_TEST_CLAUDE_HOME: claudeDir,
    })
    expect(preEmptyCodex.ok).toBe(false)
    expect(preEmptyCodex.versions['dsh']).toBeNull()
  })

  it('clones Codex auth into 0700/0600 disposable dir, rejects equal-or-inside and symlinks, and cleans up on throw', async () => {
    mkdirSync(TMP_ROOT, { recursive: true })
    const parent = mkdtempSync(join(TMP_ROOT, 'e04-codex-clone-test-'))
    scratchDirs.push(parent)
    const src = join(parent, 'source-codex')
    mkdirSync(src, { recursive: true })
    writeFileSync(join(src, 'auth.json'), '{"tokens":{}}\n', 'utf8')
    writeFileSync(join(src, 'config.toml'), 'model = "gpt-5.4"\n', 'utf8')

    // Equal-or-inside parent directory refused.
    expect(() => cloneCodexAuthToDisposableDir(src, src, {})).toThrow(/equal or be inside/i)
    const insideDir = join(src, 'nested')
    mkdirSync(insideDir, { recursive: true })
    expect(() => cloneCodexAuthToDisposableDir(src, insideDir, {})).toThrow(/equal or be inside/i)

    const cloned = cloneCodexAuthToDisposableDir(src, parent, {})
    try {
      expect(resolve(cloned.homeDir)).not.toBe(resolve(src))
      expect(cloned.env['CODEX_HOME']).toBe(cloned.homeDir)
      expect(statSync(cloned.homeDir).mode & 0o777).toBe(0o700)
      expect(statSync(join(cloned.homeDir, 'auth.json')).mode & 0o777).toBe(0o600)
      expect(statSync(join(cloned.homeDir, 'config.toml')).mode & 0o777).toBe(0o600)
    } finally {
      cloned.dispose()
    }
    expect(existsSync(cloned.homeDir)).toBe(false)

    // Symlink auth file must be rejected fail-closed.
    const symSrc = join(parent, 'symlink-codex')
    mkdirSync(symSrc, { recursive: true })
    const outside = join(parent, 'outside.json')
    writeFileSync(outside, '{}', 'utf8')
    symlinkSync(outside, join(symSrc, 'auth.json'))
    expect(() => cloneCodexAuthToDisposableDir(symSrc, parent, {})).toThrow(/symlink/i)

    // Mid-setup throw cleanup: both disposable clones deleted & CLAUDE_CONFIG_DIR restored.
    const fakeClaudeSrc = join(parent, 'source-claude')
    mkdirSync(fakeClaudeSrc, { recursive: true })
    writeFileSync(join(fakeClaudeSrc, 'settings.json'), '{"apiKeyHelper":"echo synthetic"}\n', 'utf8')
    const fakeDshSrc = join(parent, 'source-dsh')
    mkdirSync(fakeDshSrc, { recursive: true })
    writeFileSync(join(fakeDshSrc, '.credentials.yaml'), 'deepseek:\n  token: t\n', 'utf8')

    const prevClaudeDir = process.env['CLAUDE_CONFIG_DIR']
    let observedCodexClone = ''
    let observedClaudeClone = ''
    await expect(
      runRealComposedE04({
        env: {},
        preflightOverride: {
          ok: true,
          dshHome: fakeDshSrc,
          codexHome: src,
          claudeHome: fakeClaudeSrc,
          dshCliPath: undefined,
          versions: { dsh: '0.4.1-alpha.1', codex: '0.180.0', claude: '2.1.114' },
        },
        onAfterClones: ({ codexCloneDir, claudeCloneDir }) => {
          observedCodexClone = codexCloneDir
          observedClaudeClone = claudeCloneDir
          throw new Error('injected mid-setup failure')
        },
      }),
    ).rejects.toThrow('injected mid-setup failure')
    expect(observedCodexClone).not.toBe('')
    expect(observedClaudeClone).not.toBe('')
    expect(existsSync(observedCodexClone)).toBe(false)
    expect(existsSync(observedClaudeClone)).toBe(false)
    expect(process.env['CLAUDE_CONFIG_DIR']).toBe(prevClaudeDir)
  })

  it('generated DSH driver selects deepseek-account model, uses tools/pre-execute ask gate, and fails closed before any live turn when no DSH model is available', async () => {
    mkdirSync(TMP_ROOT, { recursive: true })
    const dir = mkdtempSync(join(TMP_ROOT, 'e04-dsh-plugin-test-'))
    scratchDirs.push(dir)
    const pluginPath = join(dir, 'driver.mjs')
    const readyFile = join(dir, 'ready.json')
    writeDshLiveApprovalPlugin(pluginPath)

    const mod = (await import(pathToFileURL(pluginPath).href)) as {
      apply(ctx: unknown): void
    }
    const prevReady = process.env['E04_DSH_READY_FILE']
    const prevTok = process.env['E04_DSH_TOKEN']
    const prevUrl = process.env['E04_DSH_CALLBACK_URL']
    const prevAttempts = process.env['E04_DSH_MODEL_POLL_ATTEMPTS']
    const prevInterval = process.env['E04_DSH_MODEL_POLL_INTERVAL_MS']
    process.env['E04_DSH_READY_FILE'] = readyFile
    process.env['E04_DSH_TOKEN'] = 'test-tok'
    process.env['E04_DSH_CALLBACK_URL'] = 'http://127.0.0.1:1/noop'
    process.env['E04_DSH_MODEL_POLL_ATTEMPTS'] = '2'
    process.env['E04_DSH_MODEL_POLL_INTERVAL_MS'] = '1'

    let disposer: (() => void) | undefined
    const disposeCurrent = () => {
      const fn = disposer
      disposer = undefined
      fn?.()
    }
    const followups: string[] = []
    const createCalls: Array<Record<string, unknown>> = []
    let registeredTool: {
      name: string
      output?: { schema?: unknown; render?: unknown }
      execute(args: Record<string, unknown>, exec: Record<string, unknown>): Promise<Record<string, unknown>>
    } | null = null
    let preExecuteHandler: ((exec: { name?: string }, next: () => unknown) => unknown) | undefined
    try {
      const liveAgent = {
        id: 'dsh-native-1',
        sessionId: 'dsh-native-1',
        agentId: 'default',
        model: 'deepseek-flash',
        status: 'idle',
        session: { id: 'dsh-native-1', events: [] },
        followup: async (text: string) => {
          followups.push(text)
        },
        whenIdle: async () => undefined,
        on: () => () => undefined,
        onEvent: () => () => undefined,
        subscribe: () => () => undefined,
        messages: [],
        dispose: () => undefined,
      }
      const fakeCtx = {
        tools: {
          register: (def: {
            name: string
            output?: { schema?: unknown; render?: unknown }
            execute(args: Record<string, unknown>, exec: Record<string, unknown>): Promise<Record<string, unknown>>
          }) => {
            // Mirror pinned DSH 0.4.1-alpha.1 assertToolDefinition: output.schema and output.render are mandatory.
            if (!def.output || typeof def.output.schema !== 'object' || typeof def.output.render !== 'function') {
              throw new TypeError(`Tool "${def.name}" requires output.schema and output.render`)
            }
            registeredTool = def
            return () => undefined
          },
        },
        agents: {
          create: async (opts: Record<string, unknown>) => {
            createCalls.push(opts)
            return { agent: liveAgent, dispose: () => undefined }
          },
          resume: async () => ({ agent: liveAgent, dispose: () => undefined }),
          get: (id: string) => (id === 'dsh-native-1' ? liveAgent : undefined),
          list: () => [liveAgent],
          on: () => () => undefined,
        },
        llm: {
          listModels: async (provider: string) =>
            provider === 'deepseek-account'
              ? [{ id: 'deepseek-reasoner' }, { id: 'deepseek-flash' }]
              : [],
        },
        approval: {
          request: async () => 'deny',
        },
        sessionPersistence: {
          list: async () => [],
          load: async () => undefined,
          stat: async () => undefined,
        },
        sessions: {
          get: () => undefined,
          list: () => [],
          on: () => () => undefined,
        },
        parallel: async () => [],
        on: (ev: string, fn: (...args: unknown[]) => unknown) => {
          if (ev === 'dispose') disposer = fn as () => void
          if (ev === 'tools/pre-execute') {
            preExecuteHandler = fn as (exec: { name?: string }, next: () => unknown) => unknown
          }
          return () => undefined
        },
      }
      mod.apply(fakeCtx)
      const deadline = Date.now() + 5_000
      while (!existsSync(readyFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25))
      }
      const ready = JSON.parse(readFileSync(readyFile, 'utf8')) as {
        ok: boolean
        port: number
        sessionRef?: { nativeId: string }
        observedModelId?: string | null
        configuredModelId?: string | null
        requestModelHeader?: string | null
        error?: string
      }
      expect(ready.ok, `DSH driver boot error: ${ready.error ?? ''}`).toBe(true)
      expect(ready.sessionRef?.nativeId).toBe('dsh-native-1')
      // Before any assistant/message reply exists, observedModelId MUST be null even when the agent has a configured model.
      expect(ready.observedModelId).toBeNull()
      expect(ready.configuredModelId).toBe('deepseek-flash')
      expect(ready.requestModelHeader).toBeNull()
      expect(registeredTool).not.toBeNull()
      // Verify defaultLlmProvider and defaultLlmModel were forwarded to DSH agents.create.
      expect(createCalls.length).toBe(1)
      expect((createCalls[0]?.['agentOptions'] as Record<string, unknown> | undefined)?.['provider']).toBe(
        'deepseek-account',
      )
      expect((createCalls[0]?.['agentOptions'] as Record<string, unknown> | undefined)?.['model']).toBe(
        'deepseek-flash',
      )
      // Verify tools/pre-execute asks for e04_real_approval_tool and delegates other tools.
      expect(preExecuteHandler).toBeDefined()
      expect(preExecuteHandler!({ name: 'e04_real_approval_tool' }, () => ({ kind: 'allow' }))).toMatchObject({
        kind: 'ask',
      })
      expect(preExecuteHandler!({ name: 'other_tool' }, () => ({ kind: 'allow' }))).toEqual({ kind: 'allow' })

      // /send with `content` succeeds; /resolve with unknown nativeRequestId returns HTTP 409 (rejected).
      const sendRes = await fetch(`http://127.0.0.1:${ready.port}/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer test-tok' },
        body: JSON.stringify({ requestId: 'req-send-1', content: 'hello-dsh' }),
      })
      expect(sendRes.status).toBe(200)
      const resolveRes = await fetch(`http://127.0.0.1:${ready.port}/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer test-tok' },
        body: JSON.stringify({
          requestId: 'req-res-unknown',
          nativeRequestId: 'nr-does-not-exist',
          actionDigest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
          generation: 1,
          decision: { action: 'approve' },
        }),
      })
      expect(resolveRes.status).toBe(409)

      // Tool execution counter increments only when execute() runs after approval.
      const snapBefore = (await (
        await fetch(`http://127.0.0.1:${ready.port}/snapshot`, {
          headers: { authorization: 'Bearer test-tok' },
        })
      ).json()) as { executed: number; observedModelId: string | null; configuredModelId: string | null }
      expect(snapBefore.executed).toBe(0)
      expect(snapBefore.observedModelId).toBeNull()
      expect(snapBefore.configuredModelId).toBe('deepseek-flash')
      expect(await registeredTool!.execute({ marker: 'm1' }, {})).toEqual({
        outcome: 'executed',
        marker: 'm1',
      })
      const snapAfter = (await (
        await fetch(`http://127.0.0.1:${ready.port}/snapshot`, {
          headers: { authorization: 'Bearer test-tok' },
        })
      ).json()) as { executed: number }
      expect(snapAfter.executed).toBe(1)

      // Missing-model observation control: when the live agent does not expose a model on
      // model/options/session, BOTH ready.observedModelId and /snapshot observedModelId MUST be
      // null (never substituted with selectedModelId).
      disposeCurrent()
      const missingObsReadyFile = join(dir, 'ready-missing-obs.json')
      process.env['E04_DSH_READY_FILE'] = missingObsReadyFile
      const agentWithoutModel = {
        ...liveAgent,
        model: undefined,
      }
      const missingObsCtx = {
        ...fakeCtx,
        agents: {
          ...fakeCtx.agents,
          create: async () => ({ agent: agentWithoutModel, dispose: () => undefined }),
          get: (id: string) => (id === 'dsh-native-1' ? agentWithoutModel : undefined),
          list: () => [agentWithoutModel],
        },
        on: (ev: string, fn: (...args: unknown[]) => unknown) => {
          if (ev === 'dispose') disposer = fn as () => void
          return () => undefined
        },
      }
      mod.apply(missingObsCtx)
      const missingObsDeadline = Date.now() + 5_000
      while (!existsSync(missingObsReadyFile) && Date.now() < missingObsDeadline) {
        await new Promise((r) => setTimeout(r, 25))
      }
      const missingObsReady = JSON.parse(readFileSync(missingObsReadyFile, 'utf8')) as {
        ok: boolean
        port: number
        observedModelId: string | null
        requestedModelId?: string | null
      }
      expect(missingObsReady.ok).toBe(true)
      expect(missingObsReady.observedModelId).toBeNull()
      expect(missingObsReady.requestedModelId).toBe('deepseek-flash')
      const missingObsSnap = (await (
        await fetch(`http://127.0.0.1:${missingObsReady.port}/snapshot`, {
          headers: { authorization: 'Bearer test-tok' },
        })
      ).json()) as { observedModelId: string | null; requestedModelId?: string | null }
      expect(missingObsSnap.observedModelId).toBeNull()
      expect(missingObsSnap.requestedModelId).toBe('deepseek-flash')

      // Strict assistant-reply observation control:
      // 1) Configured AgentModel.current() alone -> observedModelId is null, configuredModelId is set.
      // 2) Outgoing request/header + blank assistant source.model -> observedModelId stays null,
      //    requestModelHeader carries the outgoing header value separately.
      // 3) Only an assistant/message with a non-empty data.message.source.model populates observedModelId.
      disposeCurrent()
      const agentModelReadyFile = join(dir, 'ready-agent-model.json')
      process.env['E04_DSH_READY_FILE'] = agentModelReadyFile
      const sessionEvents: Array<Record<string, unknown>> = []
      const agentWithModelObject = {
        ...liveAgent,
        model: {
          current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }),
        },
        session: {
          id: 'dsh-native-1',
          snapshotEvents: () => [...sessionEvents],
        },
      }
      const agentModelCtx = {
        ...fakeCtx,
        agents: {
          ...fakeCtx.agents,
          create: async () => ({ agent: agentWithModelObject, dispose: () => undefined }),
          get: (id: string) => (id === 'dsh-native-1' ? agentWithModelObject : undefined),
          list: () => [agentWithModelObject],
        },
        on: (ev: string, fn: (...args: unknown[]) => unknown) => {
          if (ev === 'dispose') disposer = fn as () => void
          return () => undefined
        },
      }
      mod.apply(agentModelCtx)
      const agentModelDeadline = Date.now() + 5_000
      while (!existsSync(agentModelReadyFile) && Date.now() < agentModelDeadline) {
        await new Promise((r) => setTimeout(r, 25))
      }
      const agentModelReady = JSON.parse(readFileSync(agentModelReadyFile, 'utf8')) as {
        ok: boolean
        port: number
        observedModelId: string | null
        configuredModelId: string | null
        requestModelHeader: string | null
      }
      expect(agentModelReady.ok).toBe(true)
      expect(agentModelReady.observedModelId).toBeNull()
      expect(agentModelReady.configuredModelId).toBe('deepseek-flash')
      expect(agentModelReady.requestModelHeader).toBeNull()

      // Outgoing request/header + blank assistant source.model MUST NOT populate observedModelId.
      sessionEvents.push(
        { type: 'request/header', data: { header: { provider: 'deepseek-account', model: 'deepseek-header-v1' } } },
        { type: 'assistant/message', data: { message: { source: { provider: 'deepseek-account', model: '   ' } } } },
      )
      const headerOnlySnap = (await (
        await fetch(`http://127.0.0.1:${agentModelReady.port}/snapshot`, {
          headers: { authorization: 'Bearer test-tok' },
        })
      ).json()) as {
        observedModelId: string | null
        requestModelHeader: string | null
        configuredModelId: string | null
      }
      expect(headerOnlySnap.observedModelId).toBeNull()
      expect(headerOnlySnap.requestModelHeader).toBe('deepseek-header-v1')
      expect(headerOnlySnap.configuredModelId).toBe('deepseek-flash')

      // Only an assistant/message carrying a non-empty source.model counts as observed.
      sessionEvents.push({
        type: 'assistant/message',
        data: { message: { source: { provider: 'deepseek-account', model: 'deepseek-observed-turn' } } },
      })
      const agentModelSnap = (await (
        await fetch(`http://127.0.0.1:${agentModelReady.port}/snapshot`, {
          headers: { authorization: 'Bearer test-tok' },
        })
      ).json()) as {
        observedModelId: string | null
        requestModelHeader: string | null
        configuredModelId: string | null
      }
      expect(agentModelSnap.observedModelId).toBe('deepseek-observed-turn')
      expect(agentModelSnap.requestModelHeader).toBe('deepseek-header-v1')
      expect(agentModelSnap.configuredModelId).toBe('deepseek-flash')

      // Offline preflight fail-closed control: when no DSH model is available for deepseek-account,
      // the driver MUST fail before calling agents.create() or running any live turn.
      disposeCurrent()
      const noModelReadyFile = join(dir, 'ready-no-model.json')
      process.env['E04_DSH_READY_FILE'] = noModelReadyFile
      let noModelCreateCalls = 0
      const noModelCtx = {
        ...fakeCtx,
        agents: {
          ...fakeCtx.agents,
          create: async () => {
            noModelCreateCalls += 1
            return { agent: liveAgent, dispose: () => undefined }
          },
        },
        llm: { listModels: async () => [] },
        on: (ev: string, fn: (...args: unknown[]) => unknown) => {
          if (ev === 'dispose') disposer = fn as () => void
          return () => undefined
        },
      }
      mod.apply(noModelCtx)
      const noModelDeadline = Date.now() + 5_000
      while (!existsSync(noModelReadyFile) && Date.now() < noModelDeadline) {
        await new Promise((r) => setTimeout(r, 25))
      }
      const noModelReady = JSON.parse(readFileSync(noModelReadyFile, 'utf8')) as {
        ok: boolean
        error?: string
      }
      expect(noModelReady.ok).toBe(false)
      expect(noModelReady.error).toMatch(/No real DSH model available/i)
      expect(noModelCreateCalls).toBe(0)
    } finally {
      disposeCurrent()
      if (prevReady === undefined) delete process.env['E04_DSH_READY_FILE']
      else process.env['E04_DSH_READY_FILE'] = prevReady
      if (prevTok === undefined) delete process.env['E04_DSH_TOKEN']
      else process.env['E04_DSH_TOKEN'] = prevTok
      if (prevUrl === undefined) delete process.env['E04_DSH_CALLBACK_URL']
      else process.env['E04_DSH_CALLBACK_URL'] = prevUrl
      if (prevAttempts === undefined) delete process.env['E04_DSH_MODEL_POLL_ATTEMPTS']
      else process.env['E04_DSH_MODEL_POLL_ATTEMPTS'] = prevAttempts
      if (prevInterval === undefined) delete process.env['E04_DSH_MODEL_POLL_INTERVAL_MS']
      else process.env['E04_DSH_MODEL_POLL_INTERVAL_MS'] = prevInterval
    }
  })

  it('controls: Claude CLAUDE_PID bridge filtering, correlated settlement (rejected/in-doubt/completed), and wake-driven escalation', async () => {
    // 1. Claude bridge accepts CLAUDE_PID and ignores foreign claude:local.
    const listeners = new Set<(ev: RuntimeEventV1) => void>()
    const opened: string[] = []
    const bridge = createClaudeDecisionBridge({
      providerInstanceId: CLAUDE_PID,
      scopeId: 's_ctrl' as ScopeId,
      coordination: {
        command: async (_name, input) => {
          opened.push((input as { nativeRequestId: string }).nativeRequestId)
          return ok({ decision: { id: 'dec_1' } }) as never
        },
        query: async () => ok({ items: [] }) as never,
        subscribeDecisions: () => () => undefined,
      },
      session: {
        subscribe: (fn) => {
          listeners.add(fn)
          return () => { listeners.delete(fn) }
        },
      },
      resolveApproverApplyPort: () => ok({ resolveRequest: async () => ok({ state: 'completed' }) }),
      defaultExpiresAt: () => nowIsoTimestamp(),
    })
    const foreignRef = makeSessionRef(asProviderInstanceId('claude:local'), asNativeSessionId('s1'))
    const matchRef = makeSessionRef(CLAUDE_PID, asNativeSessionId('s2'))
    for (const fn of listeners) {
      fn({
        kind: 'request.opened',
        providerInstanceId: foreignRef.providerInstanceId,
        sessionRef: foreignRef,
        generation: 1,
        sequence: 1,
        occurredAt: nowIsoTimestamp(),
        source: 'native-event',
        confidence: 'authoritative',
        request: {
          nativeRequestId: 'nr-foreign',
          sessionRef: foreignRef,
          kind: 'approval',
          status: 'pending',
          summary: 'foreign approval',
          createdAt: nowIsoTimestamp(),
          actionDigest: 'sha256:0000000000000000000000000000000000000000000000000000000000000001',
          generation: 1,
        },
      })
      fn({
        kind: 'request.opened',
        providerInstanceId: matchRef.providerInstanceId,
        sessionRef: matchRef,
        generation: 1,
        sequence: 2,
        occurredAt: nowIsoTimestamp(),
        source: 'native-event',
        confidence: 'authoritative',
        request: {
          nativeRequestId: 'nr-matching',
          sessionRef: matchRef,
          kind: 'approval',
          status: 'pending',
          summary: 'matching approval',
          createdAt: nowIsoTimestamp(),
          actionDigest: 'sha256:0000000000000000000000000000000000000000000000000000000000000002',
          generation: 1,
        },
      })
    }
    await new Promise((r) => setTimeout(r, 20))
    expect(opened).toEqual(['nr-matching'])
    bridge.dispose()

    // 2. Correlated settlement controls: rejected -> fail; in-doubt -> in-doubt (refused by assertStrictBridgeApplied);
    //    timeout/disconnect -> in-doubt; accepted + settled completed -> completed.
    const baseInput = {
      sessionRef: matchRef,
      requestId: asRequestId('req-settle-1'),
      nativeRequestId: 'nr-1',
      actionDigest: 'sha256:1',
      generation: 1,
      decision: { action: 'approve' as const },
    }
    const rejRes = await resolveWithCorrelatedSettlement(
      {
        subscribe: () => () => undefined,
        execute: async () => ({
          requestId: baseInput.requestId,
          status: 'rejected',
          error: conductableError('CONFLICT', 'stale'),
        }) as unknown as ProviderExecuteReceipt,
      },
      baseInput,
    )
    expect(rejRes.ok).toBe(false)

    const inDoubtRes = await resolveWithCorrelatedSettlement(
      {
        subscribe: () => () => undefined,
        execute: async () => ({ requestId: baseInput.requestId, status: 'in-doubt' }) as unknown as ProviderExecuteReceipt,
      },
      baseInput,
    )
    expect(inDoubtRes.ok && inDoubtRes.value.state).toBe('in-doubt')
    expect(() => assertStrictBridgeApplied(ok({ kind: 'in-doubt' }), 'in-doubt check')).toThrow(/did not settle as applied/)

    const disconnectRes = await resolveWithCorrelatedSettlement(
      {
        subscribe: () => () => undefined,
        execute: async () => ({ requestId: baseInput.requestId, status: 'accepted' }) as unknown as ProviderExecuteReceipt,
      },
      baseInput,
      40,
    )
    expect(disconnectRes.ok && disconnectRes.value.state).toBe('in-doubt')

    const settleSubs = new Set<(ev: RuntimeEventV1) => void>()
    const okRes = await resolveWithCorrelatedSettlement(
      {
        subscribe: (fn) => {
          settleSubs.add(fn)
          return () => { settleSubs.delete(fn) }
        },
        execute: async () => {
          queueMicrotask(() => {
            for (const fn of settleSubs) {
              fn({
                kind: 'command.settled',
                providerInstanceId: CLAUDE_PID,
                sessionRef: matchRef,
                generation: 1,
                sequence: 3,
                occurredAt: nowIsoTimestamp(),
                source: 'native-event',
                confidence: 'authoritative',
                requestId: baseInput.requestId,
                outcome: 'completed',
              })
            }
          })
          return { requestId: baseInput.requestId, status: 'accepted' } as unknown as ProviderExecuteReceipt
        },
      },
      baseInput,
    )
    expect(okRes.ok && okRes.value.state).toBe('completed')

    // 3. Disabled conductor (empty inbox) and wrong-address human delivery both fail closed.
    const fakeTg = createFakeChannelTransport('telegram')
    await expect(
      driveNestedConductorEscalation({
        decisionId: 'dec_missing_wake' as DecisionId,
        scopeId: 's_ctrl' as ScopeId,
        requestPrefix: 'ctrl',
        conductor: { whenIdle: async () => undefined } as never,
        leadBound: { messaging: { query: async () => ok({ items: [] }) } } as never,
        dirBound: { messaging: { query: async () => ok({ items: [] }) } } as never,
        leadCoord: {} as never,
        dirCoord: {} as never,
        expectedHuman: 'p_human_sec' as ParticipantId,
        expectedAccountId: '200001',
        channel: fakeTg,
      }),
    ).rejects.toThrow(/Missing conductor inbox wake/)

    expect(() =>
      parseHumanChannelDelivery(
        {
          address: { providerId: 'telegram', accountId: '999999' },
          outbound: { wake: true, members: [] },
        } as never,
        {
          accountId: '200001',
          to: 'p_human_sec' as ParticipantId,
          decisionId: 'dec_1' as DecisionId,
          stage: 2,
          revision: 2,
        },
      ),
    ).toThrow(/Unexpected human channel address/)

    // 4. Positive & missing-model extraction controls (Codex traces + Claude SDK init transport wrapper).
    expect(
      extractCodexModelFromTraces([
        { dir: 'out', frame: { result: { model: 'ignored-outbound' } } },
        { dir: 'in', frame: { result: { model: 'gpt-5.4' } } },
      ]),
    ).toBe('gpt-5.4')
    expect(extractCodexModelFromTraces([{ dir: 'in', frame: { result: {} } }])).toBeNull()

    const wrappedClaude = wrapClaudeTransportForModelObservation({
      startTurn: (params) => ({
        events: (async function* () {
          if (params.sessionId === 'sess-with-model') {
            yield { kind: 'init' as const, nativeSessionId: 'sess-with-model', model: 'claude-haiku-4-5-20251001' }
          } else {
            yield { kind: 'init' as const, nativeSessionId: 'sess-no-model' }
          }
        })(),
        interrupt: async () => undefined,
        close: () => undefined,
      }),
      discoverPersisted: async () => [],
      persistPendingSession: async () => undefined,
      clearPendingSession: async () => undefined,
      listHistory: async () => [],
    })
    const seenKinds: string[] = []
    for await (const ev of wrappedClaude.transport.startTurn({ sessionId: 'sess-with-model' } as never).events) {
      seenKinds.push(ev.kind)
    }
    for await (const ev of wrappedClaude.transport.startTurn({ sessionId: 'sess-no-model' } as never).events) {
      seenKinds.push(ev.kind)
    }
    expect(seenKinds).toEqual(['init', 'init'])
    expect(wrappedClaude.getObservedModel('sess-with-model')).toBe('claude-haiku-4-5-20251001')
    expect(wrappedClaude.getObservedModel('sess-no-model')).toBeNull()
    expect(wrappedClaude.getObservedModel('sess-unseen')).toBeNull()

    // 5. Pre-send correlated command.settled waiter controls: ignores resolveRequest settlement,
    //    handles early send settlement before await, and rejects on failed / in-doubt send.
    const dshSubs = new Set<(ev: RuntimeEventV1) => void>()
    const dshRef = makeSessionRef(asProviderInstanceId('dsh:e04-real'), asNativeSessionId('dsh-s1'))
    const emitDshSettled = (requestId: string, outcome: 'completed' | 'failed' | 'in-doubt') => {
      for (const fn of dshSubs) {
        fn({
          kind: 'command.settled',
          providerInstanceId: dshRef.providerInstanceId,
          sessionRef: dshRef,
          generation: 1,
          sequence: 1,
          occurredAt: nowIsoTimestamp(),
          source: 'native-event',
          confidence: 'authoritative',
          requestId: asRequestId(requestId),
          outcome,
        })
      }
    }
    const earlyWaiter = createCorrelatedSendSettlementWaiter(
      (fn) => {
        dshSubs.add(fn)
        return () => { dshSubs.delete(fn) }
      },
      { nativeSessionId: dshRef.nativeId, sendRequestId: 'e04-real-dsh-send', timeoutMs: 2_000 },
    )
    // Unrelated resolveRequest settlement must NOT satisfy the send waiter; early send completion MUST.
    emitDshSettled('resolve-req-1', 'completed')
    emitDshSettled('e04-real-dsh-send', 'completed')
    await expect(earlyWaiter.promise).resolves.toBeUndefined()

    const failedWaiter = createCorrelatedSendSettlementWaiter(
      (fn) => {
        dshSubs.add(fn)
        return () => { dshSubs.delete(fn) }
      },
      { nativeSessionId: dshRef.nativeId, sendRequestId: 'e04-real-dsh-send-fail', timeoutMs: 2_000 },
    )
    emitDshSettled('e04-real-dsh-send-fail', 'failed')
    await expect(failedWaiter.promise).rejects.toThrow(/non-completed outcome=failed/)

    const inDoubtWaiter = createCorrelatedSendSettlementWaiter(
      (fn) => {
        dshSubs.add(fn)
        return () => { dshSubs.delete(fn) }
      },
      { nativeSessionId: dshRef.nativeId, sendRequestId: 'e04-real-dsh-send-indoubt', timeoutMs: 2_000 },
    )
    emitDshSettled('e04-real-dsh-send-indoubt', 'in-doubt')
    await expect(inDoubtWaiter.promise).rejects.toThrow(/non-completed outcome=in-doubt/)
  })

  it('writes artifacts/evidence/E04 cleanly (NOT_VERIFIED when D309 test homes are absent)', async () => {
    const result = await runRealComposedE04({ env: process.env })
    expect(result.status).toBe('NOT_VERIFIED')
    expect(result.releaseGateEligible).toBe(false)
    expect(existsSync(result.written.manifestPath)).toBe(true)
  }, 300_000)
})
