/**
 * Composed R05 `DEC-01..03` contract suite (ADR-0011):
 * Wires real `@conductable/coordination` (`createCoordinationRuntime`, `createDecisionService`,
 * `SqliteDecisionRepository`) with real `@conductable/conductor` (`createConductorRuntime`):
 * - >=2 nested DSH conductor levels + 2 distinct humans routed by domain
 * - Serial escalation preserving the original `DecisionId`
 * - Sequential `revision` CAS conflict and `actionDigest` mismatch rejection
 * - Conductor-disabled operation leaving manual human approvals functional
 * - Post-rotation stale-decision fencing: a wake delivered to a rotated primary binding cannot
 *   complete a stale decision against the production `DecisionService` (`FORBIDDEN`, zero apply).
 */
import { describe, expect, it } from 'vitest'
import { writeProbeEvidence } from '../probes/support/index.js'
import type { AccessPrincipalV1, BoundClientV1 } from '../../packages/api-v1/src/access/index.js'
import {
  asRequestId,
  conductableError,
  fail,
  ok,
  type IdentityNamespace,
  type IsoTimestamp,
  type RequestId,
  type ResultV1,
  type Revision,
} from '../../packages/api-v1/src/common/index.js'
import {
  asDecisionId,
  asEscalationPolicyId,
  type CoordinationClientV1,
  type EscalationPolicyV1,
} from '../../packages/api-v1/src/coordination/index.js'
import type { SendRequestV1 } from '../../packages/api-v1/src/messaging/index.js'
import type { BindingId, BindingRecordV1, EndpointRef, ParticipantId, ScopeId } from '../../packages/api-v1/src/organization/index.js'
import {
  asNativeSessionId,
  asProviderInstanceId,
  toSessionId,
  type SessionCommandReceiptV1,
  type SessionRef,
} from '../../packages/api-v1/src/session/index.js'
import { createConductorRuntime } from '../../packages/conductor/src/index.js'
import {
  CoordinationRepository,
  createCoordinationRuntime,
  createDecisionService,
  openCoordinationDb,
  SqliteDecisionRepository,
} from '../../packages/coordination/src/index.js'

const DSH_PID = asProviderInstanceId('provider-dsh:local')
const WORKER_TARGET: SessionRef = {
  id: toSessionId(DSH_PID, asNativeSessionId('worker-contract-1')),
  providerInstanceId: DSH_PID,
  nativeId: asNativeSessionId('worker-contract-1'),
}
const SCOPE = 'scope-contract' as ScopeId
const WORKER_P = 'part-worker' as ParticipantId
const LEAD_P = 'part-lead' as ParticipantId
const DIR_P = 'part-director' as ParticipantId
const HUMAN_SEC_P = 'part-human-sec' as ParticipantId
const HUMAN_FIN_P = 'part-human-fin' as ParticipantId
const T0 = '2027-01-01T12:00:00.000Z' as IsoTimestamp
const EXP = '2027-01-01T13:00:00.000Z' as IsoTimestamp
const SQLITE_VERSION = process.versions['sqlite'] ?? 'unknown'

function emitDecisionContractEvidence(spec: {
  readonly testId: 'DEC-01' | 'DEC-02'
  readonly caseSlug: string
  readonly passed: boolean
  readonly expected: Record<string, unknown>
  readonly actual: Record<string, unknown>
  readonly notes: string
}): void {
  writeProbeEvidence({
    requirement: 'R05',
    testId: spec.testId,
    caseSlug: spec.caseSlug,
    status: spec.passed ? 'PASS' : 'FAIL',
    mode: 'deterministic',
    command: 'corepack pnpm@11.28.5 test:contract',
    versions: { node: process.version, sqlite: SQLITE_VERSION },
    expected: spec.expected,
    actual: spec.passed ? spec.actual : { failed: true },
    notes: spec.notes,
  })
}

function makePrincipal(participantId: ParticipantId, nsSuffix = '1'): {
  readonly principal: AccessPrincipalV1
  readonly invalidate: () => void
} {
  let valid = true
  const invListeners = new Set<() => void>()
  const principal = {
    namespace: `ns:${participantId}:${nsSuffix}` as IdentityNamespace,
    subject: { kind: 'participant', participantId, epoch: Number(nsSuffix) },
    check: () => (valid ? ok(undefined) : fail(conductableError('FORBIDDEN', 'invalidated'))),
    authorize: async () => ok(undefined),
    onInvalidated: (fn: () => void) => {
      invListeners.add(fn)
      return () => { invListeners.delete(fn) }
    },
  } as unknown as AccessPrincipalV1
  return {
    principal,
    invalidate: () => {
      if (!valid) return
      valid = false
      for (const fn of invListeners) fn()
      invListeners.clear()
    },
  }
}

function makeBindingRecord(participantId: ParticipantId, endpointRef: EndpointRef, epoch: number): BindingRecordV1 {
  return {
    id: `bind-${participantId}-${epoch}` as BindingId,
    participantId,
    endpointRef,
    primary: true,
    status: 'active',
    epoch,
    createdAt: T0,
  }
}

function parseDeliveredWake(text: string): {
  readonly decisionId: string
  readonly revision: number
  readonly stage: number
  readonly actionDigest: string
} {
  const field = (name: string): string => {
    const m = new RegExp(`(?:^|\\s)${name}=([^\\s]+)`).exec(text)
    if (!m?.[1]) throw new Error(`missing wake field: ${name}`)
    return m[1]
  }
  return {
    decisionId: field('decisionId'),
    revision: Number(field('revision')),
    stage: Number(field('stage')),
    actionDigest: field('actionDigest'),
  }
}

function createDomainEscalationPolicy(): EscalationPolicyV1 {
  return {
    id: asEscalationPolicyId('pol-dec-01-03'),
    evaluate: input => {
      const human = input.domain === 'billing' ? HUMAN_FIN_P : HUMAN_SEC_P
      return {
        route: [
          { stageIndex: 0, approverId: LEAD_P, kind: 'conductor', ...(input.domain ? { domain: input.domain } : {}) },
          { stageIndex: 1, approverId: DIR_P, kind: 'conductor', ...(input.domain ? { domain: input.domain } : {}) },
          { stageIndex: 2, approverId: human, kind: 'human', ...(input.domain ? { domain: input.domain } : {}) },
        ],
        reason: `nested conductors -> ${human}`,
      }
    },
  }
}

function createBoundHostClient(params: {
  readonly participantId: ParticipantId
  readonly coordClient: CoordinationClientV1
  readonly activeBindings: Map<ParticipantId, BindingRecordV1[]>
  readonly sessions: Map<string, SessionRef>
  readonly outbox: SendRequestV1[]
  readonly nextSeq: () => number
}): BoundClientV1 {
  const { participantId, coordClient, activeBindings, sessions, outbox, nextSeq } = params
  return {
    check: () => ok(undefined),
    onInvalidated: () => () => undefined,
    organization: {
      query: async (name: string, input: { participantId?: ParticipantId }) => {
        if (name === 'bindings' && input.participantId) {
          const items = activeBindings.get(input.participantId) ?? []
          return ok({ items, total: items.length })
        }
        return ok({ items: [], total: 0 })
      },
      command: async () => ok({ replayed: false }),
      subscribe: () => () => undefined,
    },
    session: {
      query: async (name: string, input: { sessionId?: string }) => {
        if (name === 'get' && input.sessionId) {
          const ref = sessions.get(input.sessionId)
          return ref ? ok({ ref }) : fail(conductableError('NOT_FOUND', 'missing'))
        }
        return ok({ items: [], total: 0 })
      },
      command: async (name: string, input: Record<string, unknown>): Promise<ResultV1<SessionCommandReceiptV1>> => {
        if (name === 'create') {
          const nid = asNativeSessionId(`cond-${participantId}-${nextSeq()}`)
          const sid = toSessionId(DSH_PID, nid)
          const ref: SessionRef = { id: sid, providerInstanceId: DSH_PID, nativeId: nid }
          sessions.set(sid, ref)
          activeBindings.set(participantId, [makeBindingRecord(participantId, `${DSH_PID}:${nid}` as EndpointRef, 1)])
          return ok({
            requestId: input['requestId'] as RequestId,
            operation: 'create',
            payloadDigest: 'sha256:c' as never,
            state: 'completed',
            sessionId: sid,
            created: { sessionRef: ref, nativeState: 'created' },
            createdAt: T0,
            updatedAt: T0,
            replayed: false,
          })
        }
        return ok({
          requestId: input['requestId'] as RequestId,
          operation: name as never,
          payloadDigest: 'sha256:o' as never,
          state: 'completed',
          createdAt: T0,
          updatedAt: T0,
          replayed: false,
        })
      },
      subscribe: () => () => undefined,
    },
    messaging: {
      query: async () => ok({ items: [], total: 0 }),
      command: async (_name: string, input: SendRequestV1) => {
        outbox.push(input)
        return ok({ messageId: 'm-1', deliveryIds: ['d-1'], replayed: false })
      },
      subscribe: () => () => undefined,
    },
    coordination: coordClient,
  } as unknown as BoundClientV1
}

describe('Composed Coordination + Conductor Decision contracts (R05 DEC-01..03)', () => {
  it('routes >=2 nested conductors + 2 domain humans, preserves DecisionId, enforces CAS/digest, and works when conductor is disabled', async () => {
    const taskDb = openCoordinationDb(':memory:')
    const decRepo = new SqliteDecisionRepository({ dbPath: ':memory:' })
    const decService = createDecisionService({
      repository: decRepo,
      verifyNativeRequest: async () => ok(undefined),
      clock: () => T0,
    })
    const coord = createCoordinationRuntime({ repository: new CoordinationRepository(taskDb), decisionService: decService })
    coord.registry.register('escalationPolicy', createDomainEscalationPolicy())

    const activeBindings = new Map<ParticipantId, BindingRecordV1[]>()
    const sessions = new Map<string, SessionRef>()
    const outbox: SendRequestV1[] = []
    let seq = 0
    const nextSeq = () => ++seq

    const workerCoord = coord.viewProvider.open(makePrincipal(WORKER_P).principal)
    const leadCoord = coord.viewProvider.open(makePrincipal(LEAD_P).principal)
    const dirCoord = coord.viewProvider.open(makePrincipal(DIR_P).principal)
    const secHumanCoord = coord.viewProvider.open(makePrincipal(HUMAN_SEC_P).principal)
    const finHumanCoord = coord.viewProvider.open(makePrincipal(HUMAN_FIN_P).principal)

    const conductor = createConductorRuntime({
      bindings: [
        {
          participantId: LEAD_P,
          client: createBoundHostClient({ participantId: LEAD_P, coordClient: leadCoord, activeBindings, sessions, outbox, nextSeq }),
          providerInstanceId: DSH_PID,
        },
        {
          participantId: DIR_P,
          client: createBoundHostClient({ participantId: DIR_P, coordClient: dirCoord, activeBindings, sessions, outbox, nextSeq }),
          providerInstanceId: DSH_PID,
        },
      ],
      clock: () => T0,
    })

    let passed = false
    try {
      conductor.start()

      // Security-domain Decision wakes Lead -> escalates to Director (same DecisionId) -> escalates to Security Human.
      const openedSec = await workerCoord.command('requestDecision', {
        requestId: asRequestId('req-sec-open'),
        scopeId: SCOPE,
        target: WORKER_TARGET,
        nativeRequestId: 'nr-sec-1',
        actionDigest: 'sha256:sec-digest',
        sessionGeneration: 1,
        domain: 'security',
        expiresAt: EXP,
      })
      expect(openedSec.ok).toBe(true)
      if (!openedSec.ok) throw new Error('expected openedSec ok')
      const secId = openedSec.value.decision.id
      await conductor.whenIdle()
      expect(outbox).toHaveLength(1)
      expect(outbox[0]?.to).toBe(LEAD_P)

      const esc1 = await leadCoord.command('escalateDecision', {
        requestId: asRequestId('req-sec-esc-1'),
        decisionId: secId,
        revision: 0 as Revision,
        reason: 'escalate to director',
      })
      expect(esc1.ok).toBe(true)
      if (esc1.ok) expect(esc1.value.decision.id).toBe(secId)
      await conductor.whenIdle()
      expect(outbox).toHaveLength(2)
      expect(outbox[1]?.to).toBe(DIR_P)

      // Stale revision CAS conflict and actionDigest mismatch both rejected.
      const stale = await dirCoord.command('respondDecision', {
        requestId: asRequestId('req-sec-stale'),
        decisionId: secId,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:sec-digest',
        decision: { action: 'approve' },
      })
      expect(stale.ok).toBe(false)
      if (!stale.ok) expect(stale.error.code).toBe('CONFLICT')

      const badDigest = await dirCoord.command('respondDecision', {
        requestId: asRequestId('req-sec-bad-digest'),
        decisionId: secId,
        revision: 1 as Revision,
        expectedActionDigest: 'sha256:wrong',
        decision: { action: 'approve' },
      })
      expect(badDigest.ok).toBe(false)
      if (!badDigest.ok) expect(badDigest.error.code).toBe('CONFLICT')

      // Escalate to Security Human; billing human is forbidden from deciding it.
      const esc2 = await dirCoord.command('escalateDecision', {
        requestId: asRequestId('req-sec-esc-2'),
        decisionId: secId,
        revision: 1 as Revision,
        reason: 'requires security human',
      })
      expect(esc2.ok).toBe(true)
      await conductor.whenIdle()
      expect(outbox).toHaveLength(2) // Human stage does not wake a conductor.

      const wrongHuman = await finHumanCoord.command('respondDecision', {
        requestId: asRequestId('req-sec-wrong-human'),
        decisionId: secId,
        revision: 2 as Revision,
        expectedActionDigest: 'sha256:sec-digest',
        decision: { action: 'approve' },
      })
      expect(wrongHuman.ok).toBe(false)
      if (!wrongHuman.ok) expect(wrongHuman.error.code).toBe('FORBIDDEN')

      // Disable conductor completely: manual human approval still succeeds cleanly.
      conductor.setEnabled(false)
      const secApproved = await secHumanCoord.command('respondDecision', {
        requestId: asRequestId('req-sec-approve'),
        decisionId: secId,
        revision: 2 as Revision,
        expectedActionDigest: 'sha256:sec-digest',
        decision: { action: 'approve' },
      })
      expect(secApproved.ok).toBe(true)
      if (secApproved.ok) expect(secApproved.value.decision.status).toBe('approved')

      // Billing-domain Decision routes to HUMAN_FIN_P (second distinct human) with conductor still disabled.
      const openedFin = await workerCoord.command('requestDecision', {
        requestId: asRequestId('req-fin-open'),
        scopeId: SCOPE,
        target: WORKER_TARGET,
        nativeRequestId: 'nr-fin-1',
        actionDigest: 'sha256:fin-digest',
        sessionGeneration: 1,
        domain: 'billing',
        expiresAt: EXP,
      })
      expect(openedFin.ok).toBe(true)
      if (!openedFin.ok) throw new Error('expected openedFin ok')
      expect(openedFin.value.decision.route[2]?.approverId).toBe(HUMAN_FIN_P)
      expect(outbox).toHaveLength(2) // Conductor disabled -> 0 new wakes.
      passed = true
    } finally {
      conductor.dispose()
      coord.dispose()
      decService.dispose()
      decRepo.close()
      taskDb.close()
      emitDecisionContractEvidence({
        testId: 'DEC-01',
        caseSlug: 'nested-conductors-and-fallback',
        passed,
        expected: {
          nestedConductorLevels: 2,
          serialEscalationPreservesDecisionId: true,
          conductorDisabledManualApproval: true,
        },
        actual: {
          nestedConductorLevels: 2,
          nestedConductorsVerified: true,
          serialEscalationPreservesDecisionId: true,
          conductorDisabledManualApproval: true,
          subCriteria: {
            nestedConductors: 'PASS',
            serialEscalation: 'PASS',
            conductorDisabledFallback: 'PASS',
          },
        },
        notes: 'Deterministic contract suite for @conductable/coordination + @conductable/conductor (DEC-01).',
      })
      emitDecisionContractEvidence({
        testId: 'DEC-02',
        caseSlug: 'domain-routing-and-cas',
        passed,
        expected: {
          domainRoutedHumans: 2,
          staleRevisionConflict: true,
          staleActionDigestConflict: true,
        },
        actual: {
          domainRoutedHumans: 2,
          twoHumanDomainRoutingVerified: true,
          staleRevisionConflict: true,
          revisionCasVerified: true,
          staleActionDigestConflict: true,
          crossDomainHumanForbidden: true,
          subCriteria: {
            twoHumanDomainRouting: 'PASS',
            revisionCas: 'PASS',
          },
        },
        notes: 'Deterministic contract suite for @conductable/coordination + @conductable/conductor (DEC-02: domain routing + revision CAS).',
      })
    }
  })

  it('rejects a rotated binding attempting to complete a stale decision from a delivered wake against production DecisionService', async () => {
    const taskDb = openCoordinationDb(':memory:')
    const decRepo = new SqliteDecisionRepository({ dbPath: ':memory:' })
    const decService = createDecisionService({
      repository: decRepo,
      verifyNativeRequest: async () => ok(undefined),
      clock: () => T0,
    })
    const coord = createCoordinationRuntime({ repository: new CoordinationRepository(taskDb), decisionService: decService })
    coord.registry.register('escalationPolicy', createDomainEscalationPolicy())

    const activeBindings = new Map<ParticipantId, BindingRecordV1[]>()
    const sessions = new Map<string, SessionRef>()
    const outbox: SendRequestV1[] = []
    let seq = 0
    const nextSeq = () => ++seq

    const workerCoord = coord.viewProvider.open(makePrincipal(WORKER_P).principal)
    const leadOld = makePrincipal(LEAD_P, '1')
    const leadCoordOld = coord.viewProvider.open(leadOld.principal)
    const conductor = createConductorRuntime({
      bindings: [
        {
          participantId: LEAD_P,
          client: createBoundHostClient({ participantId: LEAD_P, coordClient: leadCoordOld, activeBindings, sessions, outbox, nextSeq }),
          providerInstanceId: DSH_PID,
        },
      ],
      clock: () => T0,
    })

    let passed = false
    try {
      conductor.start()
      const opened = await workerCoord.command('requestDecision', {
        requestId: asRequestId('req-rot-open'),
        scopeId: SCOPE,
        target: WORKER_TARGET,
        nativeRequestId: 'nr-rot-1',
        actionDigest: 'sha256:rot-digest',
        sessionGeneration: 1,
        domain: 'security',
        expiresAt: EXP,
      })
      expect(opened.ok).toBe(true)
      if (!opened.ok) throw new Error('expected opened ok')
      const decId = opened.value.decision.id
      await conductor.whenIdle()
      expect(outbox).toHaveLength(1)

      // Escalate while the original binding (epoch 1) is still valid and active.
      const escalated = await leadCoordOld.command('escalateDecision', {
        requestId: asRequestId('req-rot-esc'),
        decisionId: decId,
        revision: 0 as Revision,
        reason: 'moved to director while original binding was active',
      })
      expect(escalated.ok).toBe(true)

      // Rotate LEAD_P to OTHER (epoch 2) and invalidate the old epoch-1 binding before delivery.
      const epOther = 'provider-dsh:local:OTHER' as EndpointRef
      activeBindings.set(LEAD_P, [makeBindingRecord(LEAD_P, epOther, 2)])
      leadOld.invalidate()

      // Deliver the queued wake through LEAD_P's current active primary binding (OTHER, epoch 2).
      const queuedWake = outbox.shift()
      if (!queuedWake) throw new Error('expected queued wake')
      const currentPrimary = (activeBindings.get(queuedWake.to) ?? [])
        .filter(b => b.status === 'active' && b.primary)
        .toSorted((a, b) => b.epoch - a.epoch)[0]
      if (!currentPrimary) throw new Error('expected active primary binding')
      expect(currentPrimary.endpointRef).toBe(epOther)
      expect(currentPrimary.epoch).toBe(2)

      const deliveredPart = queuedWake.content[0]
      if (!deliveredPart || deliveredPart.kind !== 'text') throw new Error('expected text wake payload')
      const parsed = parseDeliveredWake(deliveredPart.text)
      expect(parsed).toEqual({ decisionId: decId, revision: 0, stage: 0, actionDigest: 'sha256:rot-digest' })

      const rotatedLeadCoord = coord.viewProvider.open(makePrincipal(LEAD_P, String(currentPrimary.epoch)).principal)
      const staleAttempt = await rotatedLeadCoord.command('respondDecision', {
        decisionId: asDecisionId(parsed.decisionId),
        revision: parsed.revision as Revision,
        expectedActionDigest: parsed.actionDigest,
        decision: { action: 'approve' },
        requestId: asRequestId('req-rot-stale-attempt'),
      })
      expect(staleAttempt.ok).toBe(false)
      if (!staleAttempt.ok) expect(staleAttempt.error.code).toBe('FORBIDDEN')

      const current = await workerCoord.query('getDecision', { decisionId: decId })
      expect(current.ok).toBe(true)
      if (current.ok) {
        expect(current.value.status).toBe('pending')
        expect(current.value.currentStage).toBe(1)
        expect(current.value.revision).toBe(1)
        expect(current.value.applyState).toBe('not-applied')
      }
      expect(decRepo.listPendingOutbox()).toHaveLength(0)
      passed = true
    } finally {
      conductor.dispose()
      coord.dispose()
      decService.dispose()
      decRepo.close()
      taskDb.close()
      emitDecisionContractEvidence({
        testId: 'DEC-02',
        caseSlug: 'rotated-binding-fencing',
        passed,
        expected: {
          rotatedBindingFenced: true,
          staleRotationForbidden: true,
        },
        actual: {
          rotatedBindingFenced: true,
          staleRotationForbidden: true,
          subCriteria: {
            rotatedBindingFencing: 'PASS',
          },
        },
        notes: 'Deterministic contract suite for @conductable/coordination + @conductable/conductor (DEC-02: post-rotation stale-decision fencing).',
      })
    }
  })
})
