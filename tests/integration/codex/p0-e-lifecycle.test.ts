/**
 * Real P0-E(codex) lifecycle, crash-mid-approval, and restart probe against pinned `codex-cli 0.180.0`.
 *
 * Proves on a real Codex App Server child process:
 * - Native thread ID (`nativeId`) and transcript history survive App Server process loss & restart.
 * - Killing the App Server mid-approval expires the pending native request (0 unintended side effects).
 * - Reconnecting advances `generation` (1 -> 2), emits `provider.resyncRequired`, reconciles snapshots,
 *   and rejects any attempt to apply the stale generation-1 approval (`EXPIRED`).
 */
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
import { P0AProbeBroker } from './p0-a-broker.js'
import { redactValue } from './trace-redactor.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const MCP_BRIDGE_PATH = resolve(import.meta.dirname, 'p0-a-mcp-bridge.mjs')
const WORK_DIR = resolve(REPO_ROOT, 'artifacts/tmp/p0-e-codex')
const TRACE_DIR = resolve(REPO_ROOT, 'fixtures/traces/codex/0.180.0')
const TRACE_OUT = resolve(TRACE_DIR, 'p0-e-lifecycle.jsonl')

function waitForEvent<K extends RuntimeEventV1['kind']>(
  provider: CodexRuntimeProvider,
  kind: K,
  predicate: (ev: Extract<RuntimeEventV1, { kind: K }>) => boolean = () => true,
  timeoutMs = 90_000,
): Promise<Extract<RuntimeEventV1, { kind: K }>> {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      dispose()
      rejectPromise(new Error(`Timed out waiting for event kind=${kind}`))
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
  it(
    'expires pending native approval on App Server crash, advances generation on reconnect, preserves nativeId, and rejects stale approval',
    async () => {
      mkdirSync(WORK_DIR, { recursive: true })
      mkdirSync(TRACE_DIR, { recursive: true })

      const broker = new P0AProbeBroker()
      const brokerUrl = await broker.start()
      const binding = broker.issueBinding('p0e-participant', 1)

      const rawTraces: TraceFrame[] = []
      const allEvents: RuntimeEventV1[] = []
      let activeTransport: CodexTransport | null = null

      // Pass scoped MCP via CLI -c overrides so threads created via RuntimeProviderV1.create()
      // can trigger a real, harmless mcpServer/elicitation/request approval.
      const mcpArgs = [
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
        runtimeVersion: 'codex-cli 0.180.0',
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

        // 1. Create real managed session and record nativeId
        const createReceipt = await provider.create({
          requestId: asRequestId('p0e-create-1'),
          workspace: { rootPath: WORK_DIR },
          title: 'P0-E Lifecycle Probe',
        })
        expect(createReceipt.status).toBe('accepted')
        const ref = createReceipt.data?.sessionRef
        expect(ref).toBeDefined()
        if (!ref) throw new Error('Expected sessionRef from create()')

        // 2. Run a normal turn to establish persisted history before crash
        const turn1Done = waitForEvent(provider, 'turn.completed', (e) => e.sessionRef.id === ref.id)
        const send1 = await provider.execute(ref, {
          kind: 'send',
          requestId: asRequestId('p0e-send-1'),
          content: 'Reply with exactly: P0E-READY. Do not call any tool.',
        })
        expect(send1.status).toBe('accepted')
        const t1 = await turn1Done
        expect(t1.outcome).toBe('completed')

        // 3. Trigger a real pending MCP approval, then kill the App Server process mid-approval
        const approvalOpenedPromise = waitForEvent(
          provider,
          'request.opened',
          (e) => e.request.sessionRef.id === ref.id,
        )
        const send2 = await provider.execute(ref, {
          kind: 'send',
          requestId: asRequestId('p0e-send-2'),
          content:
            'Call the MCP tool conductable_send_message with to="p0e-target" and body="MID-APPROVAL-CRASH".',
        })
        expect(send2.status).toBe('accepted')

        const openedEv = await approvalOpenedPromise
        const pendingBeforeCrash: PendingRequest = openedEv.request
        expect(pendingBeforeCrash.generation).toBe(1)
        expect(pendingBeforeCrash.status).toBe('pending')

        // Simulate abrupt App Server process loss mid-approval
        const expiredPromise = waitForEvent(
          provider,
          'request.closed',
          (e) => e.nativeRequestId === pendingBeforeCrash.nativeRequestId && e.status === 'expired',
        )
        if (!activeTransport) throw new Error('Expected active transport')
        await (activeTransport as CodexTransport).close()

        const expiredEv = await expiredPromise
        expect(expiredEv.requestGeneration).toBe(1)
        expect(broker.getInbox('p0e-target').length).toBe(0)

        // 4. Reconnect (generation 2), verify resync + nativeId continuity + stale approval rejected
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

        // 5. Resume the thread in generation 2 and verify persisted history survived restart
        const resumeReceipt = await provider.execute(ref, {
          kind: 'resume',
          requestId: asRequestId('p0e-resume-1'),
        })
        expect(resumeReceipt.status).toBe('accepted')

        const hist = await provider.history(ref)
        expect(hist.items.length).toBeGreaterThanOrEqual(1)
        expect(broker.getInbox('p0e-target').length).toBe(0)
      } finally {
        await provider.dispose()
        await broker.close()
        const redactionCtx = {
          secrets: [{ value: binding.token, label: 'P0E_BINDING_TOKEN' }],
        }
        const summary = {
          meta: {
            scenario: 'p0-e-lifecycle',
            codexVersion: 'codex-cli 0.180.0',
            finalGeneration: provider.currentGeneration,
            sideEffectsCount: broker.getInbox('p0e-target').length,
            eventKinds: allEvents.map((e) => `${e.generation}:${e.sequence}:${e.kind}`),
          },
        }
        const lines = [
          JSON.stringify(summary),
          ...rawTraces.map((f) => JSON.stringify(redactValue(f, redactionCtx))),
        ]
        writeFileSync(TRACE_OUT, `${lines.join('\n')}\n`, 'utf8')
      }
    },
    180_000,
  )
})
