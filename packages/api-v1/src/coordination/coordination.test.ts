/**
 * Contract unit tests for `@conductable/api-v1/coordination` branded IDs, resource refs,
 * and strict identity-free request validators (R04; ADR-0007; ADR-0010).
 */
import { describe, expect, it } from 'vitest'
import {
  COORDINATION_ACTIONS,
  COORDINATION_API_VERSION,
  COORDINATION_SERVICE_KEY,
  asAssignmentId,
  asAttemptId,
  asLeaseId,
  asReportId,
  asReportingPolicyId,
  asRunId,
  asTaskId,
  taskResourceRef,
  validateBrandedId,
  validateCompleteTaskInput,
  validateCreateTaskInput,
  validateEvidenceRef,
  validateNonNegativeSafeInt,
  validatePositiveSafeInt,
  validateRetryAttemptInput,
  validateRfc3339Timestamp,
  validateStrictKeys,
  validateUnicodeText,
} from './index.js'

describe('@conductable/api-v1/coordination', () => {
  it('exports stable service key, version, actions, and branded ID constructors', () => {
    expect(COORDINATION_SERVICE_KEY).toBe('conductableCoordinationV1')
    expect(COORDINATION_API_VERSION).toBe('1.0.0')
    expect(COORDINATION_ACTIONS.taskComplete).toBe('coordination.task.complete')

    const taskId = asTaskId('task-1')
    expect(taskResourceRef(taskId)).toBe('task:task-1')
    expect(asAssignmentId('asgn-1')).toBe('asgn-1')
    expect(asRunId('run-1')).toBe('run-1')
    expect(asAttemptId('att-1')).toBe('att-1')
    expect(asReportId('rep-1')).toBe('rep-1')
    expect(asLeaseId('lease-1')).toBe('lease-1')
    expect(asReportingPolicyId('pol-1')).toBe('pol-1')

    expect(() => asTaskId('   ')).toThrow(TypeError)
    expect(() => asAttemptId('')).toThrow(TypeError)
    expect(() => asTaskId('a\u0000b')).toThrow(TypeError)
    expect(() => asTaskId('a\uD800b')).toThrow(TypeError)
  })

  it('validates createTask strictly and rejects identity fields or unknown keys', () => {
    const valid = validateCreateTaskInput({
      requestId: 'req-1',
      scopeId: 'scope-team-a',
      title: 'Ship R04',
      goal: 'Implement task lifecycle',
      mode: 'exclusive',
      completionCriteria: { summary: 'All tests pass', requiresReviewer: true },
      reportRoutes: ['lead-1'],
    })
    expect(valid.ok).toBe(true)

    const withRequester = validateCreateTaskInput({
      requestId: 'req-2',
      scopeId: 'scope-team-a',
      requester: 'spoofed-user',
      title: 'Spoofed',
      goal: 'Should reject',
      mode: 'exclusive',
      completionCriteria: { summary: 'none', requiresReviewer: false },
    })
    expect(withRequester.ok).toBe(false)
    if (!withRequester.ok) expect(withRequester.error.code).toBe('INVALID')

    const badMode = validateCreateTaskInput({
      requestId: 'req-3',
      scopeId: 'scope-team-a',
      title: 'Bad mode',
      goal: 'Should reject',
      mode: 'workflow-dsl',
      completionCriteria: { summary: 'none', requiresReviewer: false },
    })
    expect(badMode.ok).toBe(false)
  })

  it('validates completeTask and retryAttempt requiring evidence, reason, and positive revision', () => {
    expect(validateEvidenceRef({ kind: 'test-report', summary: 'TASK-01 pass', digest: 'sha256:abc' }).ok).toBe(true)
    expect(validateEvidenceRef({ kind: '', summary: 'bad' }).ok).toBe(false)

    const completeOk = validateCompleteTaskInput({
      requestId: 'req-c1',
      taskId: 'task-1',
      expectedRevision: 2,
      evidence: { kind: 'test-report', summary: 'Verified' },
      reviewerEvidence: { kind: 'review-verdict', summary: 'Approved' },
    })
    expect(completeOk.ok).toBe(true)

    const completeBadRev = validateCompleteTaskInput({
      requestId: 'req-c2',
      taskId: 'task-1',
      expectedRevision: 0,
      evidence: { kind: 'test-report', summary: 'Verified' },
    })
    expect(completeBadRev.ok).toBe(false)

    const retryOk = validateRetryAttemptInput({
      requestId: 'req-r1',
      runId: 'run-1',
      reason: 'Transient timeout confirmed terminated',
      evidence: { kind: 'diagnostic', summary: 'Exit code 143' },
      leaseTtlMs: 30_000,
    })
    expect(retryOk.ok).toBe(true)

    const retryMissingEvidence = validateRetryAttemptInput({
      requestId: 'req-r2',
      runId: 'run-1',
      reason: 'Blind retry',
    })
    expect(retryMissingEvidence.ok).toBe(false)
  })

  it('shared validation primitives enforce branded IDs, RFC 3339, strict keys, Unicode, and safe ints', () => {
    expect(validateBrandedId('task-1', 'id').ok).toBe(true)
    expect(validateBrandedId('bad\u0000id', 'id').ok).toBe(false)
    expect(validateUnicodeText('valid café 🚀', 'text').ok).toBe(true)
    expect(validateUnicodeText('lone-\uD800-surrogate', 'text').ok).toBe(false)
    expect(validateRfc3339Timestamp('2027-01-01T18:00:00.000Z', 'expiresAt').ok).toBe(true)
    expect(validateRfc3339Timestamp('2027-02-30T00:00:00Z', 'expiresAt').ok).toBe(false)
    expect(validateStrictKeys({ a: 1 }, ['a'], 'obj').ok).toBe(true)
    expect(validateStrictKeys({ a: 1, b: 2 }, ['a'], 'obj').ok).toBe(false)
    expect(validatePositiveSafeInt(1, 'n').ok).toBe(true)
    expect(validatePositiveSafeInt(0, 'n').ok).toBe(false)
    expect(validateNonNegativeSafeInt(0, 'stage').ok).toBe(true)
    expect(validateNonNegativeSafeInt(-1, 'stage').ok).toBe(false)
  })

  it('validators return cloned snapshots immune to getter flips and post-validation caller mutation', () => {
    let reads = 0
    const completeRes = validateCompleteTaskInput({
      requestId: 'r-snap',
      taskId: 't-snap',
      expectedRevision: 1,
      evidence: {
        kind: 'report',
        get summary() {
          reads += 1
          return reads === 1 ? 'done' : ''
        },
      },
      reviewerEvidence: { kind: 'review', summary: 'lgtm' },
    })
    expect(completeRes.ok).toBe(true)
    if (completeRes.ok) {
      expect(completeRes.value.evidence.summary).toBe('done')
      expect(completeRes.value.reviewerEvidence?.summary).toBe('lgtm')
    }

    const mutableCriteria = { summary: 'tests pass', requiresReviewer: true }
    const mutableRoutes: Array<string | null> = ['lead-1']
    const createRes = validateCreateTaskInput({
      requestId: 'r-create-snap',
      scopeId: 'scope-1',
      title: 'Immutable snapshot',
      goal: 'Protect against post-validation mutation',
      mode: 'exclusive',
      completionCriteria: mutableCriteria,
      reportRoutes: mutableRoutes,
    })
    mutableCriteria.requiresReviewer = false
    mutableRoutes.push(null)
    expect(createRes.ok).toBe(true)
    if (createRes.ok) {
      expect(createRes.value.completionCriteria.requiresReviewer).toBe(true)
      expect(createRes.value.reportRoutes).toEqual(['lead-1'])
    }

    const mutableRetryEvidence = { kind: 'diagnostic', summary: 'exit 143' }
    const retryRes = validateRetryAttemptInput({
      requestId: 'r-retry-snap',
      runId: 'run-1',
      reason: 'confirmed terminated',
      evidence: mutableRetryEvidence,
    })
    mutableRetryEvidence.summary = ''
    expect(retryRes.ok).toBe(true)
    if (retryRes.ok) {
      expect(retryRes.value.evidence.summary).toBe('exit 143')
    }
  })
})
