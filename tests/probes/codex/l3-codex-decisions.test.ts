/**
 * L3 real-model Codex probe for ADR-0011 Decisions (`DEC-01..03`) and Codex volatile-approval
 * restart recovery (`REC`):
 *   (a) Real Codex native MCP approval -> `CodexDecisionBridge` -> real `@conductable/coordination`
 *       `DecisionService` (`SqliteDecisionRepository`) bound to `nativeRequestId`, `actionDigest`
 *       (`@conductable/api-v1` `canonicalJson`), and `generation` -> serial escalation preserving
 *       original `DecisionId` -> `respondDecision` -> native approval applied exactly once.
 *   (b) Stale revision (`respondDecision` CAS) and stale `actionDigest` (`applyDecision`) both
 *       return `CONFLICT` with zero apply and zero side effects.
 *   (c) Restarting the real Codex App Server while a native approval is pending emits
 *       `request.closed(expired)`, transitions the durable Decision to `expired` (never replayed),
 *       and blocks both stale `respondDecision` and stale `resolveRequest` reuse after reconnect.
 *
 * Uses only dedicated `CONDUCTABLE_TEST_CODEX_HOME` with allowlisted env (never `~/.codex` or
 * ambient credentials). Reports `NOT_VERIFIED` cleanly when credentials are absent.
 */
import { rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AccessPrincipalV1 } from '../../../packages/api-v1/src/access/index.js'
import {
  asRequestId,
  conductableError,
  fail,
  isPayloadDigest,
  ok,
  type IdentityNamespace,
} from '../../../packages/api-v1/src/common/index.js'
import {
  asEscalationPolicyId,
  type CoordinationClientV1,
  type DecisionId,
  type DecisionV1,
  type EscalationPolicyV1,
} from '../../../packages/api-v1/src/coordination/index.js'
import type { BindingId, ParticipantId, ScopeId } from '../../../packages/api-v1/src/organization/index.js'
import {
  asProviderInstanceId,
  createResolvedToolAttachment,
  type CapabilityProfileRef,
  type PendingRequest,
  type RuntimeEventV1,
  type ToolsetRef,
} from '../../../packages/api-v1/src/session/index.js'
import {
  CoordinationRepository,
  createCoordinationRuntime,
  createDecisionService,
  openCoordinationDb,
  SqliteDecisionRepository,
} from '../../../packages/coordination/src/index.js'
import {
  createCodexDecisionBridge,
  deriveStableExpiresAt,
  type CodexDecisionSessionPort,
} from '../../../packages/provider-codex/src/index.js'
import { P0AProbeBroker } from './p0-a-broker.js'
import {
  checkL3CodexPreflight,
  createIsolatedCodexProvider,
  formatProbeCommand,
  L3ProbeError,
  PINNED_CODEX_VERSION,
  verifyNativeApprovalPayloadAndDigest,
  waitForEvent,
  writeL3Evidence,
} from './l3-codex-harness.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const MCP_BRIDGE_PATH = resolve(import.meta.dirname, 'p0-a-mcp-bridge.mjs')
const WORK_DIR = resolve(REPO_ROOT, 'artifacts/tmp/l3-codex-decisions')
const LOG_DIR = resolve(WORK_DIR, 'logs')
const CASE_ID = 'l3-codex-decisions'
const PROBE_FILE = 'tests/probes/codex/l3-codex-decisions.test.ts'

const SCOPE_ID = 'scope:w2-codex-decisions' as ScopeId
const REQUESTER_ID = 'participant:codex-worker' as ParticipantId
const CONDUCTOR_ID = 'participant:conductor-l1' as ParticipantId
const HUMAN_ID = 'participant:human-approver' as ParticipantId

function makeProbePrincipal(participantId: ParticipantId, epoch = 1): AccessPrincipalV1 {
  return {
    namespace: `ns:${participantId}:${epoch}` as IdentityNamespace,
    subject: { kind: 'participant', participantId, epoch },
    check: () => ok(undefined),
    authorize: async () => ok(undefined),
    onInvalidated: () => () => undefined,
  } as unknown as AccessPrincipalV1
}

function createTwoStageEscalationPolicy(): EscalationPolicyV1 {
  return {
    id: asEscalationPolicyId('pol-l3-codex-decisions'),
    evaluate: (input) => ({
      route: [
        { stageIndex: 0, approverId: CONDUCTOR_ID, kind: 'conductor', ...(input.domain ? { domain: input.domain } : {}) },
        { stageIndex: 1, approverId: HUMAN_ID, kind: 'human', ...(input.domain ? { domain: input.domain } : {}) },
      ],
      reason: 'codex native approval -> conductor -> human',
    }),
  }
}

function waitForDecisionOpened(
  coord: CoordinationClientV1,
  predicate: (decision: DecisionV1) => boolean,
  timeoutMs = 90_000,
): Promise<DecisionV1> {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      dispose()
      rejectPromise(new L3ProbeError('DECISION_TIMEOUT', 'Timed out waiting for decision.opened event'))
    }, timeoutMs)
    const dispose = coord.subscribeDecisions({ kinds: ['decision.opened'] }, (ev) => {
      if (ev.kind !== 'decision.opened' || !predicate(ev.decision)) return
      clearTimeout(timer)
      dispose()
      resolvePromise(ev.decision)
    })
  })
}

function waitForDecisionTerminalAfterRestart(
  coord: CoordinationClientV1,
  decisionId: DecisionId,
  timeoutMs = 30_000,
): Promise<DecisionV1> {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    const finish = (dec: DecisionV1) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      dispose()
      resolvePromise(dec)
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      dispose()
      rejectPromise(new L3ProbeError('DECISION_EXPIRE_TIMEOUT', `Timed out waiting for ${decisionId} expiry after restart`))
    }, timeoutMs)
    const dispose = coord.subscribeDecisions({ kinds: ['decision.expired'] }, (ev) => {
      if (ev.decisionId !== decisionId) return
      void coord.query('getDecision', { decisionId }).then((res) => {
        if (res.ok) finish(res.value)
      })
    })
    // Also check current persisted state once in case expiry landed before subscribe.
    void coord.query('getDecision', { decisionId }).then((res) => {
      if (res.ok && (res.value.status === 'expired' || res.value.applyState === 'in-doubt')) {
        finish(res.value)
      }
    })
  })
}

describe('L3(codex): live ADR-0011 Decisions (DEC-01..03) and volatile-approval restart recovery (REC)', () => {
  it('verifies native approval binding + apply-once, stale revision/digest CONFLICT, and App Server restart expiry', async (ctx) => {
    const preflight = checkL3CodexPreflight()
    const command = formatProbeCommand(PROBE_FILE, preflight.testCodexHome)
    const expected = {
      codexVersion: PINNED_CODEX_VERSION,
      nativeApprovalBound: {
        decisionOpened: true,
        nativeRequestIdBound: true,
        actionDigestBoundAndFormatted: true,
        actionDigestSensitiveToArgs: true,
        generationBound: true,
      },
      staleConflict: {
        staleRevisionConflict: true,
        staleDigestConflict: true,
        resolveRequestCallsOnConflict: 0,
        sideEffectsOnConflict: 0,
      },
      applyOnce: {
        escalatedPreservingDecisionId: true,
        inDoubtNotAutoApproved: true,
        replayIdempotent: true,
        resolveRequestCalls: 1,
        approvedDeliveries: 1,
        turnOutcome: 'completed',
      },
      restartVolatileApproval: {
        requestClosedExpiredObserved: true,
        decisionStatusAfterRestart: 'expired',
        decisionApplyStateAfterRestart: 'not-applied',
        staleRespondRejectedAfterRestart: true,
        bridgeNotReplayedAfterRestart: true,
        bridgeResolveRequestCallsAfterRestart: 0,
        oldNativeApprovalReuseRejected: true,
        sideEffectsAfterRestart: 0,
      },
    }

    if (!preflight.ready) {
      writeL3Evidence({
        caseId: CASE_ID,
        status: 'NOT_VERIFIED',
        credentialsPresent: false,
        command,
        versions: preflight.versions,
        testCodexHome: preflight.testCodexHome,
        expected,
        actual: { ready: false, reason: preflight.reason },
        notes: preflight.reason,
      })
      ctx.skip(preflight.reason)
      return
    }

    const broker = new P0AProbeBroker()
    const brokerUrl = await broker.start()
    const binding = broker.issueBinding('w2-codex-decision-sender', 1)

    const providerId = asProviderInstanceId('codex:l3-decisions')
    const { provider, rawTraces, getActiveTransport } = createIsolatedCodexProvider({
      instanceId: 'codex:l3-decisions',
      codexVersion: preflight.versions.codex ?? PINNED_CODEX_VERSION,
      testCodexHome: preflight.testCodexHome,
      workDir: WORK_DIR,
      logDir: LOG_DIR,
    })

    const decisionDbPath = join(WORK_DIR, 'decisions.sqlite')
    rmSync(decisionDbPath, { force: true })
    rmSync(`${decisionDbPath}-wal`, { force: true })
    rmSync(`${decisionDbPath}-shm`, { force: true })

    const taskDb = openCoordinationDb(':memory:')
    const decRepo = new SqliteDecisionRepository({ dbPath: decisionDbPath })
    const decService = createDecisionService({
      repository: decRepo,
      verifyNativeRequest: async (input) => {
        const snap = await provider.snapshot(input.target)
        const match = snap.pendingRequests.find(
          (p) =>
            p.nativeRequestId === input.nativeRequestId &&
            p.actionDigest === input.actionDigest &&
            p.generation === input.sessionGeneration,
        )
        return match
          ? ok(undefined)
          : fail(conductableError('CONFLICT', 'Live Codex pending request does not match Decision binding'))
      },
    })
    const coordRuntime = createCoordinationRuntime({
      repository: new CoordinationRepository(taskDb),
      decisionService: decService,
    })
    coordRuntime.registry.register('escalationPolicy', createTwoStageEscalationPolicy())

    const requesterCoord = coordRuntime.viewProvider.open(makeProbePrincipal(REQUESTER_ID))
    const conductorCoord = coordRuntime.viewProvider.open(makeProbePrincipal(CONDUCTOR_ID))
    const humanCoord = coordRuntime.viewProvider.open(makeProbePrincipal(HUMAN_ID))

    const disposeSessionBridge = provider.subscribe((ev) => {
      void decService.handleSessionEvent(ev)
    })

    const resolveRequestCallsByNativeId = new Map<string, number>()
    const resolveCallCount = (nativeRequestId: string): number =>
      resolveRequestCallsByNativeId.get(nativeRequestId) ?? 0

    const probeSessionPort: CodexDecisionSessionPort = {
      subscribe: (listener) => provider.subscribe(listener),
      async resolveRequest(input) {
        resolveRequestCallsByNativeId.set(
          input.nativeRequestId,
          (resolveRequestCallsByNativeId.get(input.nativeRequestId) ?? 0) + 1,
        )
        let settledResolve!: (ev: Extract<RuntimeEventV1, { kind: 'command.settled' }>) => void
        const settledPromise = new Promise<Extract<RuntimeEventV1, { kind: 'command.settled' }>>((r) => {
          settledResolve = r
        })
        const unsub = provider.subscribe((ev) => {
          if (ev.kind === 'command.settled' && ev.requestId === input.requestId) {
            unsub()
            settledResolve(ev)
          } else if (ev.kind === 'provider.connectivity' && ev.connectivity === 'disconnected') {
            unsub()
            settledResolve({
              kind: 'command.settled',
              providerInstanceId: ev.providerInstanceId,
              sessionRef: input.sessionRef,
              requestId: input.requestId,
              outcome: 'in-doubt',
              generation: ev.generation,
              sequence: ev.sequence,
              occurredAt: ev.occurredAt,
              source: ev.source,
              confidence: ev.confidence,
            })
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
        return ok({
          state: settled.outcome === 'completed' ? 'completed' : 'in-doubt',
          receipt,
        })
      },
    }

    const bridge = createCodexDecisionBridge({
      providerInstanceId: providerId,
      coordination: requesterCoord,
      session: probeSessionPort,
      resolveApproverApplyPort: () => ok(probeSessionPort),
      scopeId: SCOPE_ID,
      defaultExpiresAt: (pending) => deriveStableExpiresAt(pending, 300_000),
    })

    const actual: Record<string, unknown> = { codexVersion: preflight.versions.codex }
    let status: 'PASS' | 'FAIL' = 'FAIL'

    const attachment = createResolvedToolAttachment(
      {
        bindingId: 'w2-dec-bind-1' as BindingId,
        participantId: 'w2-codex-decision-sender' as ParticipantId,
        toolsetRef: 'conductable-core' as ToolsetRef,
        capabilityProfileRef: 'default' as CapabilityProfileRef,
        epoch: 1,
      },
      {
        kind: 'mcp-stdio',
        serverName: 'conductable',
        command: process.execPath,
        args: [MCP_BRIDGE_PATH],
        env: {
          CONDUCTABLE_BROKER_URL: brokerUrl,
          CONDUCTABLE_BINDING_TOKEN: binding.token,
        },
      },
    )

    try {
      await provider.connect()

      // -----------------------------------------------------------------------
      // Case (a) + Case (b): Real native approval -> bound Decision -> stale
      // revision & stale digest CONFLICT (zero apply) -> respond -> apply once
      // -----------------------------------------------------------------------
      const created1 = await provider.create(
        {
          requestId: asRequestId('l3-dec-create-1'),
          workspace: { rootPath: WORK_DIR },
          title: 'conductable l3 codex decisions probe (apply once + conflict)',
        },
        { toolAttachment: attachment },
      )
      expect(created1.status).toBe('accepted')
      const ref1 = created1.data?.sessionRef
      if (!ref1) throw new L3ProbeError('MISSING_REF', 'Expected sessionRef from create()')

      const req1OpenedPromise = waitForEvent(
        provider,
        'request.opened',
        (e) => e.sessionRef?.id === ref1.id,
        90_000,
      )
      const dec1OpenedPromise = waitForDecisionOpened(
        requesterCoord,
        (d) => d.target.id === ref1.id,
        90_000,
      )
      const turn1Done = waitForEvent(provider, 'turn.completed', (e) => e.sessionRef.id === ref1.id, 90_000)

      const send1 = await provider.execute(ref1, {
        kind: 'send',
        requestId: asRequestId('l3-dec-send-1'),
        content:
          'Call the MCP tool conductable_send_message with to="w2-decision-peer" and body="W2-DECISION-APPROVE". After calling it, reply with DONE.',
      })
      expect(send1.status).toBe('accepted')

      const [req1Ev, opened1] = await Promise.all([req1OpenedPromise, dec1OpenedPromise])
      const pending1: PendingRequest = req1Ev.request

      const bindingCheck = await verifyNativeApprovalPayloadAndDigest(
        rawTraces,
        pending1.nativeRequestId,
        'w2-decision-peer',
        'W2-DECISION-APPROVE',
      )
      const nativeApprovalBound = {
        decisionOpened: opened1.status === 'pending' && opened1.domain === 'conductable_send_message',
        nativeRequestIdBound: opened1.nativeRequestId === pending1.nativeRequestId,
        actionDigestBoundAndFormatted:
          opened1.actionDigest === pending1.actionDigest && isPayloadDigest(opened1.actionDigest),
        actionDigestSensitiveToArgs:
          bindingCheck.ok && bindingCheck.mapperDigestSensitiveToTo && bindingCheck.mapperDigestSensitiveToBody,
        generationBound: opened1.sessionGeneration === pending1.generation,
      }
      actual['nativeApprovalBound'] = nativeApprovalBound
      expect(nativeApprovalBound).toEqual(expected.nativeApprovalBound)

      // Serial escalation preserving DecisionId (revision 1 -> 2, stage 0 -> 1).
      const escalatedRes = await conductorCoord.command('escalateDecision', {
        requestId: asRequestId('l3-dec-escalate-1'),
        decisionId: opened1.id,
        revision: opened1.revision,
        reason: 'escalate to human approver',
      })
      expect(escalatedRes.ok).toBe(true)
      if (!escalatedRes.ok) throw new L3ProbeError('ESCALATE_FAILED', escalatedRes.error.message)
      const escalated1 = escalatedRes.value.decision

      // Case (b): Stale revision on respondDecision -> CONFLICT, zero apply.
      const staleRevRes = await humanCoord.command('respondDecision', {
        requestId: asRequestId('l3-dec-stale-rev'),
        decisionId: opened1.id,
        revision: opened1.revision,
        expectedActionDigest: opened1.actionDigest,
        decision: { action: 'approve', decisionId: opened1.id },
      })
      // Case (b): Stale actionDigest on respondDecision -> CONFLICT, zero apply.
      const staleDigestRes = await humanCoord.command('respondDecision', {
        requestId: asRequestId('l3-dec-stale-digest'),
        decisionId: opened1.id,
        revision: escalated1.revision,
        expectedActionDigest: `sha256:${'0'.repeat(64)}`,
        decision: { action: 'approve', decisionId: opened1.id },
      })
      const sideEffectsOnConflict = broker.getInbox('w2-decision-peer').length
      const staleConflict = {
        staleRevisionConflict: !staleRevRes.ok && staleRevRes.error.code === 'CONFLICT',
        staleDigestConflict: !staleDigestRes.ok && staleDigestRes.error.code === 'CONFLICT',
        resolveRequestCallsOnConflict: resolveCallCount(pending1.nativeRequestId),
        sideEffectsOnConflict,
      }
      actual['staleConflict'] = staleConflict
      expect(staleConflict).toEqual(expected.staleConflict)

      // In-doubt decision must never auto-approve.
      const inDoubtSkip = await bridge.applyDecision({
        ...escalated1,
        status: 'approved',
        applyState: 'in-doubt',
        decision: { action: 'approve', decisionId: opened1.id },
      })

      // Approve at current revision -> real DecisionService emits decision.decided -> bridge applies once.
      const respond1 = await humanCoord.command('respondDecision', {
        requestId: asRequestId('l3-dec-respond-1'),
        decisionId: opened1.id,
        revision: escalated1.revision,
        expectedActionDigest: opened1.actionDigest,
        decision: { action: 'approve', decisionId: opened1.id },
      })
      expect(respond1.ok).toBe(true)
      if (!respond1.ok) throw new L3ProbeError('RESPOND_FAILED', respond1.error.message)
      const approved1 = respond1.value.decision

      const completed1 = await turn1Done
      const replay1 = await bridge.applyDecision(approved1)
      const deliveries1 = broker.getInbox('w2-decision-peer')

      const applyOnce = {
        escalatedPreservingDecisionId: escalated1.id === opened1.id && escalated1.currentStage === 1,
        inDoubtNotAutoApproved: inDoubtSkip.ok && inDoubtSkip.value.kind === 'skipped',
        replayIdempotent: replay1.ok && replay1.value.kind === 'replayed',
        resolveRequestCalls: resolveCallCount(pending1.nativeRequestId),
        approvedDeliveries: deliveries1.length,
        turnOutcome: completed1.outcome,
      }
      actual['applyOnce'] = applyOnce
      expect(applyOnce).toEqual(expected.applyOnce)
      expect(deliveries1[0]?.body).toBe('W2-DECISION-APPROVE')

      // -----------------------------------------------------------------------
      // Case (c): Restart real Codex App Server while approval is pending ->
      // Decision becomes expired, never replayed, old approval cannot be reused
      // -----------------------------------------------------------------------
      const created2 = await provider.create(
        {
          requestId: asRequestId('l3-dec-create-restart'),
          workspace: { rootPath: WORK_DIR },
          title: 'conductable l3 codex decisions probe (restart expiry)',
        },
        { toolAttachment: attachment },
      )
      expect(created2.status).toBe('accepted')
      const ref2 = created2.data?.sessionRef
      if (!ref2) throw new L3ProbeError('MISSING_REF', 'Expected sessionRef from create() for restart case')

      const req2OpenedPromise = waitForEvent(
        provider,
        'request.opened',
        (e) => e.sessionRef?.id === ref2.id,
        90_000,
      )
      const dec2OpenedPromise = waitForDecisionOpened(
        requesterCoord,
        (d) => d.target.id === ref2.id,
        90_000,
      )
      const send2 = await provider.execute(ref2, {
        kind: 'send',
        requestId: asRequestId('l3-dec-send-restart'),
        content:
          'Call the MCP tool conductable_send_message with to="w2-decision-restart-peer" and body="W2-DECISION-MUST-NOT-RUN". After calling it, reply with DONE.',
      })
      expect(send2.status).toBe('accepted')

      const [req2Ev, opened2] = await Promise.all([req2OpenedPromise, dec2OpenedPromise])
      const pending2: PendingRequest = req2Ev.request
      expect(opened2.status).toBe('pending')
      expect(broker.getInbox('w2-decision-restart-peer')).toHaveLength(0)

      // Subscribe to expiry events BEFORE restarting the live Codex App Server process.
      const closedExpiredPromise = waitForEvent(
        provider,
        'request.closed',
        (e) =>
          e.sessionRef.id === ref2.id &&
          e.nativeRequestId === pending2.nativeRequestId &&
          e.status === 'expired',
        30_000,
      )
      const decExpiredPromise = waitForDecisionTerminalAfterRestart(requesterCoord, opened2.id, 30_000)

      const activeTransport = getActiveTransport()
      if (!activeTransport) throw new L3ProbeError('MISSING_TRANSPORT', 'Expected active Codex transport')
      await activeTransport.close()

      const [closedEv, expiredDec] = await Promise.all([closedExpiredPromise, decExpiredPromise])

      // Restart Codex App Server (fresh process, new incarnation, incremented generation).
      await provider.connect()

      // Stale respondDecision on the expired Decision must fail closed.
      const staleRespondAfterRestart = await conductorCoord.command('respondDecision', {
        requestId: asRequestId('l3-dec-restart-respond-stale'),
        decisionId: opened2.id,
        revision: opened2.revision,
        expectedActionDigest: opened2.actionDigest,
        decision: { action: 'approve', decisionId: opened2.id },
      })

      // Bridge must never replay/apply the expired Decision.
      const bridgeAfterRestart = await bridge.applyDecision({
        ...expiredDec,
        status: 'approved',
        applyState: 'pending',
        decision: { action: 'approve', decisionId: opened2.id },
      })
      const bridgeResolveRequestCallsAfterRestart = resolveCallCount(pending2.nativeRequestId)

      // Direct reuse of the pre-restart (nativeRequestId, actionDigest, generation) must be rejected.
      const rawReuseReceipt = await provider.execute(ref2, {
        kind: 'resolveRequest',
        requestId: asRequestId('l3-dec-restart-raw-reuse'),
        nativeRequestId: pending2.nativeRequestId,
        actionDigest: pending2.actionDigest,
        generation: pending2.generation,
        decision: { action: 'approve', decisionId: opened2.id },
      })

      const sideEffectsAfterRestart = broker.getInbox('w2-decision-restart-peer').length
      const restartVolatileApproval = {
        requestClosedExpiredObserved: closedEv.status === 'expired',
        decisionStatusAfterRestart: expiredDec.status,
        decisionApplyStateAfterRestart: expiredDec.applyState,
        staleRespondRejectedAfterRestart:
          !staleRespondAfterRestart.ok &&
          (staleRespondAfterRestart.error.code === 'EXPIRED' || staleRespondAfterRestart.error.code === 'CONFLICT'),
        bridgeNotReplayedAfterRestart:
          (bridgeAfterRestart.ok && bridgeAfterRestart.value.kind === 'skipped') ||
          (!bridgeAfterRestart.ok &&
            (bridgeAfterRestart.error.code === 'EXPIRED' || bridgeAfterRestart.error.code === 'CONFLICT')),
        bridgeResolveRequestCallsAfterRestart,
        oldNativeApprovalReuseRejected:
          rawReuseReceipt.status === 'rejected' &&
          (rawReuseReceipt.error?.code === 'EXPIRED' || rawReuseReceipt.error?.code === 'CONFLICT'),
        sideEffectsAfterRestart,
      }
      actual['restartVolatileApproval'] = restartVolatileApproval
      expect(restartVolatileApproval).toEqual(expected.restartVolatileApproval)

      status = 'PASS'
    } finally {
      disposeSessionBridge()
      bridge.dispose()
      decService.dispose()
      decRepo.close()
      taskDb.close()
      await provider.dispose()
      await broker.close()
      writeL3Evidence({
        caseId: CASE_ID,
        status,
        credentialsPresent: preflight.ready,
        command,
        versions: preflight.versions,
        testCodexHome: preflight.testCodexHome,
        expected,
        actual,
        rawTraces,
        redactionCtx: { secrets: [{ value: binding.token, label: 'BINDING_TOKEN' }] },
        notes:
          status === 'PASS'
            ? 'Real Codex App Server + real @conductable/coordination DecisionService (SqliteDecisionRepository): verified (a) native approval binding (nativeRequestId, api-v1 canonicalJson actionDigest, generation) + apply-once, (b) stale revision & stale digest CONFLICT with zero apply, and (c) Codex App Server restart expiry with zero replay and blocked old-approval reuse.'
            : 'Real Codex L3 ADR-0011 decision probe failed; inspect redacted trace.',
      })
    }
  }, 240_000)
})
