/**
 * Synchronous detached input snapshot & validation helpers for `BoundClientV1.coordination`.
 *
 * Captures one immutable plain-data snapshot BEFORE the first `await` so caller mutations or
 * throwing/flipping getters between authorization, digest calculation, and DB commit can never
 * diverge. Also validates canonical `SessionRef` IDs against `(providerInstanceId, nativeId)`.
 */
import { conductableError, fail, ok, type ResultV1 } from '@conductable/api-v1/common'
import {
  validateBrandedId,
  validateCompleteTaskInput,
  validateCreateTaskInput,
  validateEvidenceRef,
  validatePositiveSafeInt,
  validateRetryAttemptInput,
  validateRfc3339Timestamp,
  validateUnicodeText,
  type CoordinationCommandsV1,
  type CoordinationQueriesV1,
} from '@conductable/api-v1/coordination'
import { toSessionId, type SessionRef } from '@conductable/api-v1/session'

const VALID_ATTEMPT_OUTCOMES = new Set(['completed', 'failed', 'cancelled', 'in-doubt'])

function clonePlain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateSessionRef(ref: unknown): ResultV1<SessionRef> {
  if (typeof ref !== 'object' || ref === null || Array.isArray(ref)) {
    return fail(conductableError('INVALID', 'sessionRef must be an object'))
  }
  const rec = ref as Record<string, unknown>
  const id = validateBrandedId(rec['id'], 'sessionRef.id')
  if (!id.ok) return id
  const providerInstanceId = validateBrandedId(rec['providerInstanceId'], 'sessionRef.providerInstanceId')
  if (!providerInstanceId.ok) return providerInstanceId
  const nativeId = validateBrandedId(rec['nativeId'], 'sessionRef.nativeId')
  if (!nativeId.ok) return nativeId
  const canonical = toSessionId(providerInstanceId.value as SessionRef['providerInstanceId'], nativeId.value as SessionRef['nativeId'])
  if (id.value !== canonical) {
    return fail(conductableError('INVALID', 'sessionRef.id does not match canonical (providerInstanceId, nativeId)'))
  }
  return ok({
    id: id.value as SessionRef['id'],
    providerInstanceId: providerInstanceId.value as SessionRef['providerInstanceId'],
    nativeId: nativeId.value as SessionRef['nativeId'],
  })
}

/** Captures a detached snapshot of a query input before any async authorization call. */
export function snapshotQueryInput<K extends keyof CoordinationQueriesV1>(
  name: K,
  input: CoordinationQueriesV1[K]['input'],
): ResultV1<CoordinationQueriesV1[K]['input']> {
  let cloned: unknown
  try {
    cloned = clonePlain(input)
  } catch {
    return fail(conductableError('INVALID', `invalid query input for ${String(name)}`))
  }
  if (!isPlainRecord(cloned)) {
    return fail(conductableError('INVALID', `query input for ${String(name)} must be a plain object`))
  }
  if (name === 'getSessionLease') {
    const validRef = validateSessionRef(cloned['sessionRef'])
    if (!validRef.ok) return validRef
    return ok({ sessionRef: validRef.value } as CoordinationQueriesV1[K]['input'])
  }
  return ok(cloned as CoordinationQueriesV1[K]['input'])
}

/** Captures a detached, validated snapshot of a command input before any async call or digest. */
export function snapshotCommandInput<K extends keyof CoordinationCommandsV1>(
  name: K,
  input: CoordinationCommandsV1[K]['input'],
): ResultV1<CoordinationCommandsV1[K]['input']> {
  let cloned: unknown
  try {
    cloned = clonePlain(input)
  } catch {
    return fail(conductableError('INVALID', `invalid command input for ${String(name)}`))
  }
  if (!isPlainRecord(cloned)) {
    return fail(conductableError('INVALID', `command input for ${String(name)} must be a plain object`))
  }
  switch (name) {
    case 'createTask':
      return validateCreateTaskInput(cloned) as ResultV1<CoordinationCommandsV1[K]['input']>
    case 'completeTask':
      return validateCompleteTaskInput(cloned) as ResultV1<CoordinationCommandsV1[K]['input']>
    case 'retryAttempt':
      return validateRetryAttemptInput(cloned) as ResultV1<CoordinationCommandsV1[K]['input']>
    case 'startRun': {
      const rec = cloned as Record<string, unknown>
      const reqId = validateBrandedId(rec['requestId'], 'startRun.requestId')
      if (!reqId.ok) return reqId
      const asgnId = validateBrandedId(rec['assignmentId'], 'startRun.assignmentId')
      if (!asgnId.ok) return asgnId
      const sessionRef = validateSessionRef(rec['sessionRef'])
      if (!sessionRef.ok) return sessionRef
      const maxAttempts = validatePositiveSafeInt(rec['maxAttempts'], 'startRun.maxAttempts')
      if (!maxAttempts.ok) return maxAttempts
      const reason = validateUnicodeText(rec['reason'], 'startRun.reason')
      if (!reason.ok) return reason
      if (rec['leaseTtlMs'] !== undefined) {
        const ttl = validatePositiveSafeInt(rec['leaseTtlMs'], 'startRun.leaseTtlMs')
        if (!ttl.ok) return ttl
      }
      return ok({ ...(rec as object), sessionRef: sessionRef.value } as CoordinationCommandsV1[K]['input'])
    }
    case 'delegate': {
      const rec = cloned as Record<string, unknown>
      const reqId = validateBrandedId(rec['requestId'], 'delegate.requestId')
      if (!reqId.ok) return reqId
      const taskId = validateBrandedId(rec['taskId'], 'delegate.taskId')
      if (!taskId.ok) return taskId
      const participantId = validateBrandedId(rec['participantId'], 'delegate.participantId')
      if (!participantId.ok) return participantId
      if (rec['grantExpiresAt'] !== undefined) {
        const exp = validateRfc3339Timestamp(rec['grantExpiresAt'], 'delegate.grantExpiresAt')
        if (!exp.ok) return exp
      }
      return ok(cloned as unknown as CoordinationCommandsV1[K]['input'])
    }
    case 'recordAttemptOutcome': {
      const rec = cloned
      const reqId = validateBrandedId(rec['requestId'], 'recordAttemptOutcome.requestId')
      if (!reqId.ok) return reqId
      const attemptId = validateBrandedId(rec['attemptId'], 'recordAttemptOutcome.attemptId')
      if (!attemptId.ok) return attemptId
      if (typeof rec['state'] !== 'string' || !VALID_ATTEMPT_OUTCOMES.has(rec['state'])) {
        return fail(
          conductableError(
            'INVALID',
            'recordAttemptOutcome.state must be completed, failed, cancelled, or in-doubt',
          ),
        )
      }
      const reason = validateUnicodeText(rec['reason'], 'recordAttemptOutcome.reason')
      if (!reason.ok) return reason
      if (rec['evidence'] !== undefined) {
        const ev = validateEvidenceRef(rec['evidence'], 'recordAttemptOutcome.evidence')
        if (!ev.ok) return ev
      }
      return ok(cloned as unknown as CoordinationCommandsV1[K]['input'])
    }
    default: {
      const rec = cloned as Record<string, unknown>
      const reqId = validateBrandedId(rec['requestId'], `${String(name)}.requestId`)
      if (!reqId.ok) return reqId
      return ok(cloned as unknown as CoordinationCommandsV1[K]['input'])
    }
  }
}
