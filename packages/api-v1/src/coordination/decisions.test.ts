/**
 * Unit tests for `@conductable/api-v1/coordination` Decision slice (ADR-0011 §1) stacked on PR #120.
 */
import { describe, expect, it } from 'vitest'
import type { BoundClientV1 } from '../access/index.js'
import { isConductableErrorV1 } from '../common/index.js'
import { asNativeSessionId, asProviderInstanceId, toSessionId } from '../session/index.js'
import {
  asDecisionId,
  asEscalationPolicyId,
  asTaskId,
  validateCancelDecisionInput,
  validateDecisionIdQuery,
  validateEscalateDecisionInput,
  validateListPendingDecisionsQuery,
  validateReconcileDecisionInput,
  validateRequestDecisionInput,
  validateRespondDecisionInput,
  type CoordinationRegistryV1,
  type EscalationPolicyV1,
} from './index.js'

const PID = asProviderInstanceId('provider-dsh:local')
const NID = asNativeSessionId('native-1')
const TARGET = { id: toSessionId(PID, NID), providerInstanceId: PID, nativeId: NID }
const ISO = '2027-01-01T12:00:00.000Z'

function assertRegistryMerge(reg: CoordinationRegistryV1, pol: EscalationPolicyV1): void {
  reg.register('escalationPolicy', pol)
}

function assertBoundClientBothSlices(bound: BoundClientV1): void {
  const coord = bound.coordination
  if (!coord) return
  void coord.query('getDecision', { decisionId: asDecisionId('d1') })
  void coord.query('explainDecisionRoute', { decisionId: asDecisionId('d1') })
  void coord.query('getTask', { taskId: asTaskId('t1') })
  // Task event subscription and Decision event subscription both typecheck cleanly without ambiguity.
  coord.subscribe({ taskId: asTaskId('t1') }, ev => {
    if (ev.kind === 'task.created') void ev.task.id
  })
  coord.subscribeDecisions({ kinds: ['decision.opened'] }, ev => {
    if (ev.kind === 'decision.opened') void ev.decisionId
  })
}

describe('@conductable/api-v1/coordination (Decisions slice)', () => {
  it('brands DecisionId / EscalationPolicyId and extends BoundClientV1.coordination & CoordinationRegistryV1', () => {
    expect(asDecisionId('dec-1')).toBe('dec-1')
    expect(asEscalationPolicyId('pol-default')).toBe('pol-default')
    expect(() => asDecisionId('')).toThrow()
    expect(() => asDecisionId('\uD800')).toThrow()
    expect(() => asEscalationPolicyId('   ')).toThrow()
    expect(typeof assertRegistryMerge).toBe('function')
    expect(typeof assertBoundClientBothSlices).toBe('function')
  })

  it('validates RequestDecisionInputV1 with TaskId linkage and rejects identity fields and inconsistent SessionRef', () => {
    const valid = validateRequestDecisionInput({
      requestId: 'req-1',
      target: TARGET,
      nativeRequestId: 'nr-1',
      actionDigest: 'sha256:abc',
      sessionGeneration: 1,
      scopeId: 'scope-eng',
      domain: 'security',
      expiresAt: ISO,
      taskId: asTaskId('task-42'),
    })
    expect(valid.ok).toBe(true)

    // Mismatched nativeId in SessionRef -> INVALID.
    const badNative = validateRequestDecisionInput({
      requestId: 'req-1',
      target: { ...TARGET, nativeId: asNativeSessionId('native-other') },
      nativeRequestId: 'nr-1',
      actionDigest: 'sha256:abc',
      sessionGeneration: 1,
      scopeId: 'scope-eng',
      expiresAt: ISO,
    })
    expect(badNative.ok).toBe(false)
    if (!badNative.ok) expect(badNative.error.code).toBe('INVALID')

    // Mismatched providerInstanceId in SessionRef -> INVALID.
    const badProvider = validateRequestDecisionInput({
      requestId: 'req-1',
      target: { ...TARGET, providerInstanceId: asProviderInstanceId('provider-codex:local') },
      nativeRequestId: 'nr-1',
      actionDigest: 'sha256:abc',
      sessionGeneration: 1,
      scopeId: 'scope-eng',
      expiresAt: ISO,
    })
    expect(badProvider.ok).toBe(false)
    if (!badProvider.ok) expect(badProvider.error.code).toBe('INVALID')

    const withRequester = validateRequestDecisionInput({
      requestId: 'req-1',
      requester: 'forged-user',
      target: TARGET,
      nativeRequestId: 'nr-1',
      actionDigest: 'sha256:abc',
      sessionGeneration: 1,
      scopeId: 'scope-eng',
      expiresAt: ISO,
    })
    expect(withRequester.ok).toBe(false)
    if (!withRequester.ok) expect(withRequester.error.code).toBe('INVALID')

    const badTime = validateRequestDecisionInput({
      requestId: 'req-1',
      target: TARGET,
      nativeRequestId: 'nr-1',
      actionDigest: 'sha256:abc',
      sessionGeneration: 1,
      scopeId: 'scope-eng',
      expiresAt: '2027-02-30T00:00:00Z',
    })
    expect(badTime.ok).toBe(false)
  })

  it('validates RespondDecisionInputV1 strictly (omitted, matching, and conflicting nested decision.decisionId)', () => {
    // Omitted nested decisionId -> ok.
    expect(
      validateRespondDecisionInput({
        requestId: 'req-2',
        decisionId: 'dec-1',
        revision: 0,
        expectedActionDigest: 'sha256:abc',
        decision: { action: 'approve', reason: 'safe command' },
      }).ok,
    ).toBe(true)

    // Matching nested decisionId -> ok.
    expect(
      validateRespondDecisionInput({
        requestId: 'req-2',
        decisionId: 'dec-1',
        revision: 0,
        expectedActionDigest: 'sha256:abc',
        decision: { action: 'approve', decisionId: 'dec-1' },
      }).ok,
    ).toBe(true)

    // Conflicting nested decisionId -> INVALID.
    const conflicting = validateRespondDecisionInput({
      requestId: 'req-2',
      decisionId: 'dec-1',
      revision: 0,
      expectedActionDigest: 'sha256:abc',
      decision: { action: 'approve', decisionId: 'dec-2' },
    })
    expect(conflicting.ok).toBe(false)
    if (!conflicting.ok) expect(conflicting.error.code).toBe('INVALID')

    const withActor = validateRespondDecisionInput({
      requestId: 'req-2',
      decisionId: 'dec-1',
      revision: 0,
      expectedActionDigest: 'sha256:abc',
      approverId: 'forged-admin',
      decision: { action: 'approve' },
    })
    expect(withActor.ok).toBe(false)

    const badAnswer = validateRespondDecisionInput({
      requestId: 'req-2',
      decisionId: 'dec-1',
      revision: 0,
      expectedActionDigest: 'sha256:abc',
      decision: { action: 'answer' },
    })
    expect(badAnswer.ok).toBe(false)

    const negRev = validateRespondDecisionInput({
      requestId: 'req-2',
      decisionId: 'dec-1',
      revision: -1,
      expectedActionDigest: 'sha256:abc',
      decision: { action: 'deny' },
    })
    expect(negRev.ok).toBe(false)
  })

  it('validates escalate, cancel, reconcile, and list/get queries strictly', () => {
    expect(validateEscalateDecisionInput({ requestId: 'r1', decisionId: 'd1', revision: 1, reason: 'needs human' }).ok).toBe(true)
    expect(validateEscalateDecisionInput({ requestId: 'r1', decisionId: 'd1', revision: 1, reason: '' }).ok).toBe(false)
    expect(validateCancelDecisionInput({ requestId: 'r2', decisionId: 'd1', revision: 2 }).ok).toBe(true)
    expect(validateReconcileDecisionInput({ requestId: 'r3', decisionId: 'd1' }).ok).toBe(true)
    expect(validateDecisionIdQuery({ decisionId: 'd1' }).ok).toBe(true)
    expect(validateListPendingDecisionsQuery({ scopeId: 's1', status: 'pending', limit: 25 }).ok).toBe(true)
    expect(validateListPendingDecisionsQuery({ status: 'bogus' }).ok).toBe(false)
    expect(validateListPendingDecisionsQuery({ limit: 0 }).ok).toBe(false)
    const protoObj = Object.create({ decisionId: 'inherited' })
    const protoRes = validateDecisionIdQuery(protoObj)
    expect(protoRes.ok).toBe(false)
    if (!protoRes.ok) expect(isConductableErrorV1(protoRes.error)).toBe(true)
  })
})
