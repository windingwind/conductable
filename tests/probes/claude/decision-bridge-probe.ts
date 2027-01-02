/**
 * Live `DEC-03` / `E04` probe exercising `createClaudeDecisionBridge` against a real Claude
 * session using only the designated `CONDUCTABLE_TEST_CLAUDE_HOME` (never ambient credentials).
 *
 * Verifies: real `canUseTool` request -> bridge opens durable Decision bound to
 * `(nativeRequestId, actionDigest, sessionGeneration)` -> stale digest rejected with `CONFLICT`
 * -> approved Decision applied through the bridge -> Write executes with exact content.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  asRequestId,
  asRevision,
  conductableError,
  fail,
  nowIsoTimestamp,
  ok,
} from '../../../packages/api-v1/src/common/index.js'
import {
  asDecisionId,
  type CoordinationCommandsV1,
  type CoordinationQueriesV1,
  type DecisionEventFilterV1,
  type DecisionEventListenerV1,
  type DecisionId,
  type DecisionV1,
} from '../../../packages/api-v1/src/coordination/index.js'
import type { ParticipantId, ScopeId } from '../../../packages/api-v1/src/organization/index.js'
import type { RuntimeEventV1, SessionRef } from '../../../packages/api-v1/src/session/index.js'
import {
  computeActionDigest,
  createClaudeDecisionBridge,
  createClaudeProvider,
  deriveClaudeDecisionExpiresAt,
  type ClaudeDecisionCoordinationPort,
  type ClaudeDecisionSessionPort,
  type ClaudeRuntimeProvider,
} from '../../../packages/provider-claude/src/index.js'
import {
  applyIsolatedClaudeProcessEnv,
  assertNotDesignatedClaudeTestHome,
  cloneClaudeAuthToDisposableConfigDir,
} from '../../integration/claude/p0-b-support.mjs'

export interface LiveDecisionBridgeResult {
  readonly passed: boolean
  readonly actual: Readonly<Record<string, unknown>>
  readonly traceEvents: readonly Readonly<Record<string, unknown>>[]
}

async function waitForIdle(provider: ClaudeRuntimeProvider, ref: SessionRef, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if ((await provider.snapshot(ref)).activity === 'idle') return
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`Session ${ref.id} did not become idle within ${timeoutMs}ms`)
}

function makeProviderSessionPort(provider: ClaudeRuntimeProvider): ClaudeDecisionSessionPort {
  return {
    subscribe: (listener) => provider.subscribe(listener),
    async resolveRequest(input) {
      let settledResolve!: (ev: Extract<RuntimeEventV1, { kind: 'command.settled' }>) => void
      const settledPromise = new Promise<Extract<RuntimeEventV1, { kind: 'command.settled' }>>((r) => {
        settledResolve = r
      })
      const unsub = provider.subscribe((ev) => {
        if (ev.kind === 'command.settled' && ev.requestId === input.requestId) {
          unsub()
          settledResolve(ev)
        }
      })
      const receipt = await provider.execute(input.sessionRef, {
        kind: 'resolveRequest',
        requestId: input.requestId,
        nativeRequestId: input.nativeRequestId,
        actionDigest: input.actionDigest,
        generation: input.generation,
        decision: input.decision,
      })
      if (receipt.status === 'rejected') {
        unsub()
        return fail(receipt.error ?? conductableError('CONFLICT', 'Provider rejected resolveRequest'))
      }
      if (receipt.status === 'in-doubt') {
        unsub()
        return ok({ state: 'in-doubt', receipt })
      }
      const settled = await settledPromise
      if (settled.outcome === 'failed') {
        return fail(settled.error ?? conductableError('CONFLICT', 'Apply settled as failed'))
      }
      return ok({ state: settled.outcome === 'completed' ? 'completed' : 'in-doubt', receipt })
    },
  }
}

export async function runLiveDecisionBridgeProbe(opts: {
  readonly configDir: string
  readonly workspace: string
  readonly model: string
  readonly expectedContent: string
}): Promise<LiveDecisionBridgeResult> {
  const disposable = cloneClaudeAuthToDisposableConfigDir(opts.configDir)
  assertNotDesignatedClaudeTestHome(disposable.configDir)
  const restoreEnv = applyIsolatedClaudeProcessEnv(disposable.configDir)
  const targetPath = join(opts.workspace, 'decision-bridge.txt')
  const expectedDigest = await computeActionDigest('Write', {
    file_path: targetPath,
    content: opts.expectedContent,
  })
  const tamperedDigest = await computeActionDigest('Write', {
    file_path: targetPath,
    content: 'TAMPERED_DECISION_CONTENT',
  })

  const provider = createClaudeProvider({
    configDir: disposable.configDir,
    defaultWorkspace: { rootPath: opts.workspace },
    model: opts.model,
    settingSources: ['user', 'project'],
    permissionMode: 'default',
  })
  const sessionPort = makeProviderSessionPort(provider)
  const decisions = new Map<DecisionId, DecisionV1>()
  const byReqId = new Map<string, DecisionId>()
  const listeners = new Set<{ filter: DecisionEventFilterV1; listener: DecisionEventListenerV1 }>()
  const traceEvents: Record<string, unknown>[] = []
  let seq = 0
  let staleDigestConflict = false
  let bridgeAppliedCount = 0
  let openedDecisionCount = 0
  let bridgeRef: ReturnType<typeof createClaudeDecisionBridge> | null = null

  const coordination: ClaudeDecisionCoordinationPort = {
    async command(name, input) {
      if (name !== 'requestDecision') {
        return fail(conductableError('UNSUPPORTED', `Unsupported command ${String(name)}`)) as never
      }
      const req = input as CoordinationCommandsV1['requestDecision']['input']
      const existingId = byReqId.get(req.requestId)
      if (existingId) {
        const existing = decisions.get(existingId)
        if (existing) return ok({ decision: existing, replayed: true }) as never
      }
      seq += 1
      const id = asDecisionId(`dec_live_${seq}`)
      const now = nowIsoTimestamp()
      const created: DecisionV1 = {
        id,
        requester: 'participant:claude-live-probe' as ParticipantId,
        scopeId: req.scopeId,
        target: req.target,
        nativeRequestId: req.nativeRequestId,
        actionDigest: req.actionDigest,
        sessionGeneration: req.sessionGeneration,
        route: [
          {
            stageIndex: 0,
            approverId: 'participant:human-live-probe' as ParticipantId,
            kind: 'human',
            ...(req.domain ? { domain: req.domain } : {}),
          },
        ],
        currentStage: 0,
        revision: asRevision(1),
        expiresAt: req.expiresAt,
        status: 'pending',
        applyState: 'not-applied',
        ...(req.domain ? { domain: req.domain } : {}),
        createdAt: now,
        updatedAt: now,
      }
      decisions.set(id, created)
      byReqId.set(req.requestId, id)
      openedDecisionCount += 1
      traceEvents.push({
        phase: 'decision_opened',
        decisionId: id,
        nativeRequestId: created.nativeRequestId,
        sessionGeneration: created.sessionGeneration,
        matchesExpectedDigest: created.actionDigest === expectedDigest,
      })

      queueMicrotask(() => {
        void (async () => {
          const bridge = bridgeRef
          if (!bridge) return
          const isExactTarget = created.actionDigest === expectedDigest
          if (isExactTarget) {
            const tamperedResult = await bridge.applyDecision({
              ...created,
              status: 'approved',
              decision: { action: 'approve', reason: 'Must reject tampered digest' },
              decidedBy: 'participant:human-live-probe' as ParticipantId,
              decidedAt: nowIsoTimestamp(),
              applyState: 'pending',
              revision: asRevision(2),
              actionDigest: tamperedDigest,
            })
            staleDigestConflict =
              !tamperedResult.ok && tamperedResult.error.code === 'CONFLICT' && !existsSync(targetPath)
            traceEvents.push({
              phase: 'stale_digest_check',
              decisionId: id,
              ok: tamperedResult.ok,
              errorCode: tamperedResult.ok ? null : tamperedResult.error.code,
              fileAbsentBeforeApprove: !existsSync(targetPath),
            })
          }
          const decided: DecisionV1 = {
            ...created,
            status: isExactTarget ? 'approved' : 'denied',
            decision: isExactTarget
              ? { action: 'approve', reason: 'Exact Write digest matched' }
              : { action: 'deny', reason: 'Unexpected tool request in live decision-bridge probe' },
            decidedBy: 'participant:human-live-probe' as ParticipantId,
            decidedAt: nowIsoTimestamp(),
            applyState: 'pending',
            revision: asRevision(2),
            updatedAt: nowIsoTimestamp(),
          }
          decisions.set(id, decided)
          const applied = await bridge.applyDecision(decided)
          if (applied.ok && applied.value.kind === 'applied' && isExactTarget) {
            bridgeAppliedCount += 1
          }
          traceEvents.push({
            phase: 'decision_applied',
            decisionId: id,
            decisionStatus: decided.status,
            ok: applied.ok,
            outcomeKind: applied.ok ? applied.value.kind : applied.error.code,
          })
        })()
      })

      return ok({ decision: created, replayed: false }) as never
    },
    async query(name, input) {
      if (name === 'getDecision') {
        const q = input as CoordinationQueriesV1['getDecision']['input']
        const found = decisions.get(q.decisionId)
        if (!found) return fail(conductableError('NOT_FOUND', 'Decision not found')) as never
        return ok(found) as never
      }
      return fail(conductableError('UNSUPPORTED', `Unsupported query ${String(name)}`)) as never
    },
    subscribeDecisions(filter, listener) {
      const sub = { filter, listener }
      listeners.add(sub)
      return () => {
        listeners.delete(sub)
      }
    },
  }

  bridgeRef = createClaudeDecisionBridge({
    providerInstanceId: provider.describe().id,
    coordination,
    session: sessionPort,
    resolveApproverApplyPort: () => ok(sessionPort),
    scopeId: 'scope:live-decision-probe' as ScopeId,
    defaultExpiresAt: (pending) => deriveClaudeDecisionExpiresAt(pending, 300_000),
  })

  try {
    const created = await provider.create({
      requestId: asRequestId('l3-dec-bridge-create'),
      workspace: { rootPath: opts.workspace },
      initialPrompt: `Use the Write tool once to write the exact content "${opts.expectedContent}" to "${targetPath}". Reply DONE when finished.`,
    })
    const ref = created.data?.sessionRef
    if (!ref) throw new Error('Expected sessionRef from live decision-bridge create')
    await waitForIdle(provider, ref)
    const writtenContent = existsSync(targetPath) ? readFileSync(targetPath, 'utf8') : null
    const fileContentMatches = writtenContent === opts.expectedContent
    const passed =
      openedDecisionCount >= 1 &&
      staleDigestConflict &&
      bridgeAppliedCount >= 1 &&
      fileContentMatches
    return {
      passed,
      actual: {
        openedDecisionCount,
        staleDigestConflict,
        bridgeAppliedCount,
        fileContentMatches,
      },
      traceEvents,
    }
  } finally {
    bridgeRef.dispose()
    provider.dispose()
    restoreEnv()
    disposable.dispose()
  }
}
