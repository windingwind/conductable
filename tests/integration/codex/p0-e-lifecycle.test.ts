/**
 * P0-E(codex) lifecycle, crash-mid-approval, and restart recovery verification (`codex-cli 0.180.0`).
 *
 * Includes:
 * 1. A deterministic trace-replay test verifying the committed redacted P0-E fixture's redaction
 *    hygiene, generation progression (1 -> 2), resync emission, and zero unintended side effects.
 * 2. The live `codex-cli 0.180.0` probe (gated behind `CONDUCTABLE_REAL_CODEX=1`).
 */
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { asRequestId } from '../../../packages/api-v1/src/common/index.js'
import {
  asProviderInstanceId,
  type HistoryEntryV1,
  type PendingRequest,
  type RuntimeEventV1,
} from '../../../packages/api-v1/src/session/index.js'
import {
  CodexRuntimeProvider,
  spawnCodexAppServer,
  type CodexTransport,
  type TraceFrame,
} from '../../../packages/provider-codex/src/index.js'
import { P0AProbeBroker } from './p0-a-broker.js'
import { projectTraceFrame } from './trace-redactor.js'

const PINNED_CODEX_VERSION = 'codex-cli 0.180.0'
const RUN_REAL_CODEX = process.env['CONDUCTABLE_REAL_CODEX'] === '1'
const UPDATE_TRACE = process.env['UPDATE_CODEX_TRACE'] === '1'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const MCP_BRIDGE_PATH = resolve(import.meta.dirname, 'p0-a-mcp-bridge.mjs')
const WORK_DIR = resolve(REPO_ROOT, 'artifacts/tmp/p0-e-codex')
const LOG_DIR = resolve(WORK_DIR, 'logs')
const TMP_TRACE_OUT = resolve(WORK_DIR, 'p0-e-lifecycle.jsonl')
const FIXTURE_DIR = resolve(REPO_ROOT, 'fixtures/traces/codex/0.180.0')
const FIXTURE_TRACE = resolve(FIXTURE_DIR, 'p0-e-lifecycle.jsonl')

class LifecycleProbeError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'LifecycleProbeError'
    this.code = code
  }
}

/**
 * Verifies that the post-restart recall turn specifically answered with `factCode`.
 * Scoping to `recallTurnId` prevents an earlier turn that echoed `factCode` from
 * masking a failed post-restart recall.
 */
function hasRecallInTurn(
  items: readonly HistoryEntryV1[],
  recallTurnId: string,
  factCode: string,
): boolean {
  return items.some(
    (entry) =>
      entry.role === 'assistant' &&
      entry.turnId === recallTurnId &&
      entry.content.includes(factCode),
  )
}

function waitForEvent<K extends RuntimeEventV1['kind']>(
  provider: CodexRuntimeProvider,
  kind: K,
  predicate: (ev: Extract<RuntimeEventV1, { kind: K }>) => boolean = () => true,
  timeoutMs = 90_000,
): Promise<Extract<RuntimeEventV1, { kind: K }>> {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      dispose()
      rejectPromise(new LifecycleProbeError('EVENT_TIMEOUT', `Timed out waiting for event kind=${kind}`))
    }, timeoutMs)
    const dispose = provider.subscribe((ev) => {
      if (ev.kind !== kind) return
      const typed = ev as Extract<RuntimeEventV1, { kind: K }>
      if (!predicate(typed)) return
      clearTimeout(timer)
      dispose()
      resolvePromise(typed)
    })
  })
}

describe('P0-E(codex): real lifecycle, crash-mid-approval, and restart recovery', () => {
  it('replays committed redacted P0-E fixture and verifies redaction and lifecycle invariants', () => {
    const raw = readFileSync(FIXTURE_TRACE, 'utf8')
    expect(raw).not.toMatch(/\/Users\/|\/Volumes\/|fritz\.box|account\/rateLimits|cua_repl|node_repl/)

    const lines = raw.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
    const meta = lines[0]?.['meta'] as Record<string, unknown> | undefined
    expect(meta?.['codexVersion']).toBe(PINNED_CODEX_VERSION)
    expect(meta?.['finalGeneration']).toBe(2)
    expect(meta?.['sideEffectsCount']).toBe(0)

    const eventKinds = (meta?.['eventKinds'] ?? []) as string[]
    expect(eventKinds.some((e) => e.endsWith(':request.opened'))).toBe(true)
    expect(eventKinds.some((e) => e.endsWith(':request.closed'))).toBe(true)
    expect(eventKinds.some((e) => e.startsWith('2:') && e.endsWith(':provider.resyncRequired'))).toBe(true)

    // Verify the trace specifically captured the conductable_send_message MCP approval request.
    const hasConductableSendApproval = lines.slice(1).some((entry) => {
      const frame = entry['frame'] as Record<string, unknown> | undefined
      if (frame?.['method'] !== 'mcpServer/elicitation/request') return false
      const params = frame['params'] as Record<string, unknown> | undefined
      const metaObj = params?.['_meta'] as Record<string, unknown> | undefined
      return params?.['serverName'] === 'conductable' && metaObj?.['tool_name'] === 'conductable_send_message'
    })
    expect(hasConductableSendApproval).toBe(true)
  })

  it('M16: restricts post-restart recall check to recallTurnId so an earlier echo plus failed recall fails', () => {
    const factCode = 'FACT-deadbeef'
    const historyWithEarlierEchoAndFailedRecall: HistoryEntryV1[] = [
      { id: 'u1', role: 'user', content: `Remember ${factCode}`, turnId: 'turn-1' },
      { id: 'a1', role: 'assistant', content: `Got it: ${factCode}`, turnId: 'turn-1' },
      { id: 'u3', role: 'user', content: 'What code did I ask you to remember?', turnId: 'turn-3' },
      { id: 'a3', role: 'assistant', content: 'unknown', turnId: 'turn-3' },
    ]
    expect(hasRecallInTurn(historyWithEarlierEchoAndFailedRecall, 'turn-3', factCode)).toBe(false)

    const historyWithSuccessfulRecall: HistoryEntryV1[] = [
      ...historyWithEarlierEchoAndFailedRecall.slice(0, 3),
      { id: 'a3', role: 'assistant', content: factCode, turnId: 'turn-3' },
    ]
    expect(hasRecallInTurn(historyWithSuccessfulRecall, 'turn-3', factCode)).toBe(true)

    const historyWithOnlyUserPromptMatch: HistoryEntryV1[] = [
      { id: 'u3', role: 'user', content: factCode, turnId: 'turn-3' },
      { id: 'a3', role: 'assistant', content: 'unknown', turnId: 'turn-3' },
    ]
    expect(hasRecallInTurn(historyWithOnlyUserPromptMatch, 'turn-3', factCode)).toBe(false)
  })

  it.skipIf(!RUN_REAL_CODEX)(
    'expires pending native approval on App Server crash, advances generation on reconnect, preserves nativeId, and rejects stale approval',
    async () => {
      const actualVersion = execFileSync('codex', ['--version'], { encoding: 'utf8' }).trim()
      expect(actualVersion).toBe(PINNED_CODEX_VERSION)

      mkdirSync(LOG_DIR, { recursive: true })
      const broker = new P0AProbeBroker()
      const brokerUrl = await broker.start()
      const binding = broker.issueBinding('p0e-participant', 1)

      const rawTraces: TraceFrame[] = []
      const allEvents: RuntimeEventV1[] = []
      let activeTransport: CodexTransport | null = null
      let passed = false

      const mcpArgs = [
        '--log-dir',
        LOG_DIR,
        '-c',
        `mcp_servers.conductable.command="${process.execPath}"`,
        '-c',
        `mcp_servers.conductable.args=["${MCP_BRIDGE_PATH}"]`,
        '-c',
        `mcp_servers.conductable.env.CONDUCTABLE_BROKER_URL="${brokerUrl}"`,
        '-c',
        `mcp_servers.conductable.env.CONDUCTABLE_BINDING_TOKEN="${binding.token}"`,
      ]

      const provider = new CodexRuntimeProvider({
        providerInstanceId: asProviderInstanceId('codex:p0e-real'),
        runtimeVersion: actualVersion,
        defaultCwd: WORK_DIR,
        createTransport: () => {
          const t = spawnCodexAppServer({ cwd: WORK_DIR, args: mcpArgs })
          activeTransport = t
          return t
        },
        onTrace: (frame) => rawTraces.push(frame),
      })
      provider.subscribe((ev) => allEvents.push(ev))

      try {
        await provider.connect()
        expect(provider.currentGeneration).toBe(1)

        const createReceipt = await provider.create({
          requestId: asRequestId('p0e-create-1'),
          workspace: { rootPath: WORK_DIR },
          title: 'conductable p0-e lifecycle probe',
        })
        expect(createReceipt.status).toBe('accepted')
        const ref = createReceipt.data?.sessionRef
        expect(ref).toBeDefined()
        if (!ref) throw new LifecycleProbeError('MISSING_REF', 'Expected sessionRef from create()')

        const factCode = `FACT-${randomBytes(4).toString('hex')}`
        const turn1Done = waitForEvent(provider, 'turn.completed', (e) => e.sessionRef.id === ref.id)
        const send1 = await provider.execute(ref, {
          kind: 'send',
          requestId: asRequestId('p0e-send-1'),
          content: `Remember this session code: ${factCode}. Reply with exactly: P0E-READY. Do not call any tool.`,
        })
        expect(send1.status).toBe('accepted')
        expect((await turn1Done).outcome).toBe('completed')

        const approvalOpenedPromise = waitForEvent(
          provider,
          'request.opened',
          (e) =>
            e.request.sessionRef.id === ref.id &&
            e.request.detail?.['method'] === 'mcpServer/elicitation/request' &&
            e.request.detail?.['serverName'] === 'conductable' &&
            e.request.detail?.['toolName'] === 'conductable_send_message',
        )
        const send2 = await provider.execute(ref, {
          kind: 'send',
          requestId: asRequestId('p0e-send-2'),
          content:
            'Call the MCP tool conductable_send_message with to="p0e-target" and body="MID-APPROVAL-CRASH".',
        })
        expect(send2.status).toBe('accepted')

        const pendingBeforeCrash: PendingRequest = (await approvalOpenedPromise).request
        expect(pendingBeforeCrash.generation).toBe(1)
        expect(pendingBeforeCrash.status).toBe('pending')

        const expiredPromise = waitForEvent(
          provider,
          'request.closed',
          (e) => e.nativeRequestId === pendingBeforeCrash.nativeRequestId && e.status === 'expired',
        )
        if (!activeTransport) throw new LifecycleProbeError('NO_TRANSPORT', 'Expected active transport')
        await (activeTransport as CodexTransport).close()

        expect((await expiredPromise).requestGeneration).toBe(1)
        expect(broker.getInbox('p0e-target').length).toBe(0)

        await provider.connect()
        expect(provider.currentGeneration).toBe(2)
        expect(allEvents.some((e) => e.kind === 'provider.resyncRequired')).toBe(true)

        const snapAfterRestart = await provider.snapshot(ref)
        expect(snapAfterRestart.ref.nativeId).toBe(ref.nativeId)
        expect(snapAfterRestart.generation).toBe(2)
        expect(snapAfterRestart.pendingRequests).toHaveLength(0)

        const staleResolve = await provider.execute(ref, {
          kind: 'resolveRequest',
          requestId: asRequestId('p0e-stale-approve'),
          nativeRequestId: pendingBeforeCrash.nativeRequestId,
          actionDigest: pendingBeforeCrash.actionDigest,
          generation: 1,
          decision: { action: 'approve', decisionId: 'dec-stale-1' },
        })
        expect(staleResolve.status).toBe('rejected')
        expect(staleResolve.error?.code).toBe('EXPIRED')

        const resumeReceipt = await provider.execute(ref, {
          kind: 'resume',
          requestId: asRequestId('p0e-resume-1'),
        })
        expect(resumeReceipt.status).toBe('accepted')

        // Verify non-trivial continuity: recall the fresh per-run fact without putting it in the prompt.
        const recallDone = waitForEvent(provider, 'turn.completed', (e) => e.sessionRef.id === ref.id)
        const recallSend = await provider.execute(ref, {
          kind: 'send',
          requestId: asRequestId('p0e-recall-1'),
          content: 'What session code did I ask you to remember in our first turn? Reply with only that code.',
        })
        expect(recallSend.status).toBe('accepted')
        const recallCompletion = await recallDone
        expect(recallCompletion.outcome).toBe('completed')
        const recallTurnId =
          recallCompletion.execution.turnId ?? recallCompletion.execution.nativeExecutionId
        expect(recallTurnId).toBeTruthy()

        const hist = await provider.history(ref)
        expect(hist.items.length).toBeGreaterThanOrEqual(2)
        expect(hasRecallInTurn(hist.items, recallTurnId, factCode)).toBe(true)
        expect(broker.getInbox('p0e-target').length).toBe(0)
        passed = true
      } finally {
        await provider.dispose()
        await broker.close()
        const redactionCtx = {
          secrets: [{ value: binding.token, label: 'P0E_BINDING_TOKEN' }],
        }
        const projected = rawTraces
          .map((f) => projectTraceFrame(f, redactionCtx))
          .filter((f): f is Record<string, unknown> => f !== null)
        const lines = [
          JSON.stringify({
            meta: {
              scenario: 'p0-e-lifecycle',
              codexVersion: actualVersion,
              finalGeneration: provider.currentGeneration,
              sideEffectsCount: broker.getInbox('p0e-target').length,
              eventKinds: allEvents.map((e) => `${e.generation}:${e.sequence}:${e.kind}`),
            },
          }),
          ...projected.map((f) => JSON.stringify(f)),
        ]
        const serialized = `${lines.join('\n')}\n`
        writeFileSync(TMP_TRACE_OUT, serialized, 'utf8')
        if (passed && UPDATE_TRACE) {
          mkdirSync(FIXTURE_DIR, { recursive: true })
          writeFileSync(FIXTURE_TRACE, serialized, 'utf8')
        }
      }
    },
    180_000,
  )
})
