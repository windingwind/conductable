/**
 * Live Codex App Server pending-approval restart helper for Wave-2 E05 (`tests/probes/scenarios/`).
 *
 * Uses the SAME `providerInstanceId` (`codex:e05-live`) across Boot 1 and Boot 2, restores the
 * Boot 1 managed thread on Boot 2 before attempting stale replay (so rejection proves stale
 * approval fencing rather than a provider-instance mismatch), and never synthesizes a fallback
 * model ID if `thread/start` omits `model`.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { AccessPrincipalV1 } from '../../../packages/api-v1/src/access/index.js'
import {
  asRequestId,
  asRevision,
  conductableError,
  fail,
  ok,
} from '../../../packages/api-v1/src/common/index.js'
import { asEscalationPolicyId } from '../../../packages/api-v1/src/coordination/index.js'
import type { BindingId, ParticipantId, ScopeId } from '../../../packages/api-v1/src/organization/index.js'
import {
  asProviderInstanceId,
  createResolvedToolAttachment,
  type CapabilityProfileRef,
  type ToolsetRef,
} from '../../../packages/api-v1/src/session/index.js'
import {
  createDecisionService,
  SqliteDecisionRepository,
} from '../../../packages/coordination/src/index.js'
import {
  createCodexDecisionBridge,
  deriveStableExpiresAt,
  type CodexDecisionCoordinationPort,
  type CodexDecisionSessionPort,
} from '../../../packages/provider-codex/src/index.js'
import {
  createIsolatedCodexProvider,
  extractReportedCodexModels,
  waitForEvent,
} from '../codex/l3-codex-harness.js'
import { P0AProbeBroker } from '../codex/p0-a-broker.js'
import type { CodexApprovalRestartResult } from './e05-evaluator.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const CODEX_MCP_BRIDGE_PATH = resolve(import.meta.dirname, '../codex/p0-a-mcp-bridge.mjs')
const CODEX_PROVIDER_ID = 'codex:e05-live'

/** Runs real Codex App Server restart while a native MCP approval is pending (isolated test home). */
export async function runRealCodexApprovalRestart(
  codexHome: string,
  codexVersion: string,
): Promise<{
  readonly result: CodexApprovalRestartResult
  readonly trace: Array<Record<string, unknown>>
}> {
  const workDir = mkdtempSync(join(REPO_ROOT, 'artifacts', 'tmp', 'e05-codex-restart-'))
  const logDir = join(workDir, 'logs')
  mkdirSync(logDir, { recursive: true })
  const decisionDbPath = join(workDir, 'codex-decisions.sqlite')
  const trace: Array<Record<string, unknown>> = []

  const broker = new P0AProbeBroker()
  const repo = new SqliteDecisionRepository({ dbPath: decisionDbPath })
  const activePending = new Map<string, { readonly actionDigest: string; readonly generation: number }>()
  const service = createDecisionService({
    repository: repo,
    verifyNativeRequest: async (input) => {
      const match = activePending.get(input.nativeRequestId)
      return match &&
        match.actionDigest === input.actionDigest &&
        match.generation === input.sessionGeneration
        ? ok(undefined)
        : fail(conductableError('NOT_FOUND', 'Pending request not active'))
    },
  })
  service.registerPolicy({
    id: asEscalationPolicyId('e05-codex-policy'),
    evaluate: () => ({
      route: [{ stageIndex: 0, approverId: 'owner' as ParticipantId, kind: 'human', domain: 'recovery' }],
      reason: 'E05 Codex approval restart policy',
    }),
  })
  const ownerPrincipal: AccessPrincipalV1 = {
    subject: { kind: 'localOwner', participantId: 'owner' as ParticipantId },
    namespace: 'localOwner:owner' as AccessPrincipalV1['namespace'],
    check: () => ok(undefined),
    authorize: async () => ok(undefined),
    onInvalidated: () => () => {},
  }
  const client = service.openView(ownerPrincipal)

  const coordPort: CodexDecisionCoordinationPort = {
    query: (name, input) => client.query(name as never, input as never) as never,
    command: (name, input) => client.command(name as never, input as never) as never,
    subscribeDecisions: (filter, listener) => client.subscribeDecisions(filter, listener),
  }

  let provider1: ReturnType<typeof createIsolatedCodexProvider> | null = null
  let disposeBridge: (() => void) | null = null
  let disposeEventForward: (() => void) | null = null

  try {
    const brokerUrl = await broker.start()
    const binding = broker.issueBinding('e05-codex-sender', 1)
    const attachment = createResolvedToolAttachment(
      {
        bindingId: 'bind-e05-codex' as BindingId,
        participantId: 'e05-codex-sender' as ParticipantId,
        toolsetRef: 'conductable-core' as ToolsetRef,
        capabilityProfileRef: 'default' as CapabilityProfileRef,
        epoch: 1,
      },
      {
        kind: 'mcp-stdio',
        serverName: 'conductable',
        command: process.execPath,
        args: [CODEX_MCP_BRIDGE_PATH],
        env: {
          CONDUCTABLE_BROKER_URL: brokerUrl,
          CONDUCTABLE_BINDING_TOKEN: binding.token,
        },
      },
    )

    provider1 = createIsolatedCodexProvider({
      instanceId: CODEX_PROVIDER_ID,
      codexVersion,
      testCodexHome: codexHome,
      workDir,
      logDir,
    })
    await provider1.provider.connect()

    disposeEventForward = provider1.provider.subscribe((ev) => {
      if (ev.kind === 'request.opened') {
        activePending.set(ev.request.nativeRequestId, {
          actionDigest: ev.request.actionDigest,
          generation: ev.request.generation,
        })
      }
      if (ev.kind === 'request.closed') {
        activePending.delete(ev.nativeRequestId)
        void service.handleSessionEvent(ev)
      }
    })

    const sessionPort1: CodexDecisionSessionPort = {
      subscribe: (cb) => provider1!.provider.subscribe(cb),
      async resolveRequest(input) {
        const receipt = await provider1!.provider.execute(input.sessionRef, {
          kind: 'resolveRequest',
          requestId: input.requestId,
          nativeRequestId: input.nativeRequestId,
          actionDigest: input.actionDigest,
          generation: input.generation,
          decision: input.decision,
        })
        if (receipt.status === 'rejected') {
          return fail(receipt.error ?? conductableError('CONFLICT', 'Provider rejected resolveRequest'))
        }
        return ok({ state: receipt.status === 'in-doubt' ? 'in-doubt' : 'completed', receipt })
      },
    }
    const bridge = createCodexDecisionBridge({
      providerInstanceId: asProviderInstanceId(CODEX_PROVIDER_ID),
      session: sessionPort1,
      coordination: coordPort,
      resolveApproverApplyPort: () => ok(sessionPort1),
      scopeId: 'personal' as ScopeId,
      defaultExpiresAt: (pending) => deriveStableExpiresAt(pending, 300_000),
    })
    disposeBridge = () => bridge.dispose()

    const created = await provider1.provider.create(
      { requestId: asRequestId('e05-codex-create-1'), workspace: { rootPath: workDir } },
      { toolAttachment: attachment },
    )
    const ref1 = created.data?.sessionRef
    if (!ref1) {
      throw new Error(`Codex create failed: ${created.error?.code ?? 'UNKNOWN'}`)
    }
    // Never synthesize a fallback model ID: require an actual model reported by thread/start.
    const observedModelId = extractReportedCodexModels(provider1.rawTraces)[0]?.modelId ?? null

    const openedPromise = waitForEvent(provider1.provider, 'request.opened', () => true, 90_000)
    const sendReceipt = await provider1.provider.execute(
      ref1,
      {
        kind: 'send',
        requestId: asRequestId('e05-codex-send-1'),
        content:
          'Call the MCP tool conductable_send right now with {"to":"owner","body":"e05-approval-check"}. Do not reply without calling conductable_send.',
      },
      { toolAttachment: attachment },
    )
    if (sendReceipt.status !== 'accepted') {
      throw new Error(`Codex send failed: ${sendReceipt.error?.code ?? 'UNKNOWN'}`)
    }

    const openedEv = await openedPromise
    const pendingReq = openedEv.request
    trace.push({
      phase: 'codex-boot1',
      event: 'request.opened',
      nativeRequestId: pendingReq.nativeRequestId,
      generation: pendingReq.generation,
      reportedModelId: observedModelId,
    })

    let openedDecisionId: string | null = null
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline && openedDecisionId === null) {
      const listed = await client.query('listPendingDecisions', { scopeId: 'personal' as ScopeId })
      if (listed.ok) {
        const match = listed.value.items.find((d) => d.nativeRequestId === pendingReq.nativeRequestId)
        if (match) openedDecisionId = match.id
      }
      if (openedDecisionId === null) await new Promise((r) => setTimeout(r, 50))
    }
    if (!openedDecisionId) {
      throw new Error('CodexDecisionBridge did not open a durable DecisionV1 for pending native approval')
    }

    // Crash point (`pending-native-approval-codex`): close active App Server transport while pending.
    const closedPromise = waitForEvent(
      provider1.provider,
      'request.closed',
      (ev) => ev.nativeRequestId === pendingReq.nativeRequestId,
      15_000,
    )
    const activeTransport = provider1.getActiveTransport()
    if (!activeTransport) throw new Error('Expected active Codex App Server transport before crash point')
    await activeTransport.close()
    const closedEv = await closedPromise

    let decAfterCrash = await client.query('getDecision', { decisionId: openedDecisionId as never })
    const expDeadline = Date.now() + 10_000
    while (Date.now() < expDeadline && decAfterCrash.ok && decAfterCrash.value.status === 'pending') {
      await new Promise((r) => setTimeout(r, 50))
      decAfterCrash = await client.query('getDecision', { decisionId: openedDecisionId as never })
    }
    if (!decAfterCrash.ok) throw new Error('Failed to read Codex decision after crash')

    // Boot 2: reconnect the original provider to a brand-new Codex App Server process, restore
    // the same managed thread, and verify stale decision/approval replay is rejected with EXPIRED/CONFLICT.
    await provider1.provider.connect()
    const resumeReceipt = await provider1.provider.execute(
      ref1,
      { kind: 'resume', requestId: asRequestId('e05-codex-resume-1') },
      { toolAttachment: attachment },
    )
    const sessionRestoredAfterRestart = resumeReceipt.status === 'accepted'

    const staleRespond = await client.command('respondDecision', {
      requestId: asRequestId('e05-codex-stale-respond'),
      decisionId: decAfterCrash.value.id,
      revision: asRevision(decAfterCrash.value.revision),
      expectedActionDigest: pendingReq.actionDigest,
      decision: { action: 'approve', reason: 'stale post-restart replay must be blocked' },
    })
    const staleResolve = await provider1.provider.execute(ref1, {
      kind: 'resolveRequest',
      requestId: asRequestId('e05-codex-stale-resolve'),
      nativeRequestId: pendingReq.nativeRequestId,
      actionDigest: pendingReq.actionDigest,
      generation: pendingReq.generation,
      decision: { action: 'approve', reason: 'stale raw resolve must be blocked' },
    })

    const staleRespondErrorCode = staleRespond.ok ? null : staleRespond.error.code
    const staleResolveErrorCode = staleResolve.status === 'rejected' ? (staleResolve.error?.code ?? null) : null
    const sideEffectsAfterRestart = broker.getInbox('owner').length
    const staleReuseBlocked = !staleRespond.ok && staleResolve.status === 'rejected'
    const outcome =
      sessionRestoredAfterRestart &&
      closedEv.status === 'expired' &&
      decAfterCrash.value.status === 'expired' &&
      decAfterCrash.value.applyState === 'not-applied' &&
      staleReuseBlocked &&
      sideEffectsAfterRestart === 0
        ? 'expired_fail_safe'
        : 'failed'

    trace.push({
      phase: 'codex-boot2',
      event: 'approval-reconciled',
      outcome,
      sessionRestoredAfterRestart,
      closedStatus: closedEv.status,
      decisionStatusAfterRestart: decAfterCrash.value.status,
      decisionApplyStateAfterRestart: decAfterCrash.value.applyState,
      staleRespondErrorCode,
      staleResolveErrorCode,
      staleReuseBlocked,
      sideEffectsAfterRestart,
    })

    return {
      result: {
        modelId: observedModelId,
        outcome,
        sessionRestoredAfterRestart,
        closedStatus: closedEv.status,
        decisionStatusAfterRestart: decAfterCrash.value.status,
        decisionApplyStateAfterRestart: decAfterCrash.value.applyState,
        staleRespondErrorCode,
        staleResolveErrorCode,
        staleReuseBlocked,
        sideEffectsAfterRestart,
      },
      trace,
    }
  } finally {
    disposeBridge?.()
    disposeEventForward?.()
    if (provider1) await provider1.provider.dispose().catch(() => {})
    service.dispose()
    repo.close()
    await broker.close().catch(() => {})
    rmSync(workDir, { recursive: true, force: true })
  }
}
