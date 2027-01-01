/**
 * Live P0-E(codex) lifecycle, crash-mid-approval, and restart recovery probe (`codex-cli 0.180.0`).
 *
 * Lives in the `probes` suite (real Codex login required, run locally with `pnpm test:probes`).
 * Deterministic trace-replay and recall-helper tests live in `tests/integration/codex/p0-e-lifecycle.test.ts`.
 */
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { asRequestId } from '../../../packages/api-v1/src/common/index.js'
import {
  asProviderInstanceId,
  type PendingRequest,
  type RuntimeEventV1,
} from '../../../packages/api-v1/src/session/index.js'
import {
  CodexRuntimeProvider,
  spawnCodexAppServer,
  type CodexTransport,
  type TraceFrame,
} from '../../../packages/provider-codex/src/index.js'
import { hasRecallInTurn } from '../../integration/codex/p0-e-recall.js'
import { projectTraceFrame } from '../../integration/codex/trace-redactor.js'
import { buildIsolatedCodexEnv, checkL3CodexPreflight } from './l3-codex-harness.js'
import { P0AProbeBroker } from './p0-a-broker.js'

const PINNED_CODEX_VERSION = 'codex-cli 0.180.0'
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

describe('P0-E(codex): live lifecycle, crash-mid-approval, and restart recovery probe', () => {
  it(
    'expires pending native approval on App Server crash, advances generation on reconnect, preserves nativeId, rejects stale approval, and recalls a fresh fact in the recall turn',
    async (ctx) => {
      const preflight = checkL3CodexPreflight()
      if (!preflight.ready) {
        ctx.skip(`NOT_VERIFIED: ${preflight.reason}`)
        return
      }
      const childEnv = buildIsolatedCodexEnv(preflight.testCodexHome)
      const actualVersion = execFileSync('codex', ['--version'], { encoding: 'utf8', env: childEnv }).trim()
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
          const t = spawnCodexAppServer({ cwd: WORK_DIR, env: childEnv, args: mcpArgs })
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

        // Verify non-trivial continuity: recall the fresh per-run fact in the recall turn itself.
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
