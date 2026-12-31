/**
 * Strict request validators for every `RuntimeCommandV1` variant (ADR-0004 §4).
 * Split into one small validator per command kind so each function stays concise and readable.
 */
import {
  conductableError,
  fail,
  isNonEmptyString,
  isPlainRecord,
  ok,
  validateJsonValue,
  validateStrictObject,
  type RequestId,
  type ValidationResult,
} from '../common/index.js'
import type { MessageAttachmentV1, RequestDecisionV1, RuntimeCommandV1 } from './commands.js'
import type { ExecutionRef } from './ids.js'
import { validateExecutionRef } from './validation.js'

function requireRequestId(rec: Record<string, unknown>, label: string): ValidationResult<RequestId> {
  const reqId = rec['requestId']
  if (!isNonEmptyString(reqId)) {
    return fail(conductableError('INVALID', `${label}.requestId must be a non-empty string`))
  }
  return ok(reqId as RequestId)
}

function validateAttachment(value: unknown, index: number): ValidationResult<MessageAttachmentV1> {
  const label = `attachments[${index}]`
  const obj = validateStrictObject(value, ['kind', 'path', 'mimeType', 'label', 'content'], label)
  if (!obj.ok) return obj
  const kind = obj.value['kind']
  if (kind !== 'file' && kind !== 'image' && kind !== 'text') {
    return fail(conductableError('INVALID', `${label}.kind must be 'file' | 'image' | 'text'`))
  }
  const out: {
    kind: 'file' | 'image' | 'text'
    path?: string
    mimeType?: string
    label?: string
    content?: string
  } = { kind }
  for (const key of ['path', 'mimeType', 'label', 'content'] as const) {
    const v = obj.value[key]
    if (v === undefined) continue
    if (typeof v !== 'string') return fail(conductableError('INVALID', `${label}.${key} must be a string`))
    out[key] = v
  }
  return ok(out)
}

function validateRequestDecision(value: unknown): ValidationResult<RequestDecisionV1> {
  const label = 'resolveRequest.decision'
  const obj = validateStrictObject(value, ['action', 'answer', 'reason', 'decisionId'], label)
  if (!obj.ok) return obj
  const action = obj.value['action']
  if (action !== 'approve' && action !== 'deny' && action !== 'answer') {
    return fail(conductableError('INVALID', `${label}.action must be 'approve' | 'deny' | 'answer'`))
  }
  if (action === 'answer' && typeof obj.value['answer'] !== 'string') {
    return fail(conductableError('INVALID', `${label}.answer is required when action is 'answer'`))
  }
  const out: { action: 'approve' | 'deny' | 'answer'; answer?: string; reason?: string; decisionId?: string } = {
    action,
  }
  for (const key of ['answer', 'reason', 'decisionId'] as const) {
    const v = obj.value[key]
    if (v === undefined) continue
    if (typeof v !== 'string') return fail(conductableError('INVALID', `${label}.${key} must be a string`))
    out[key] = v
  }
  return ok(out)
}

function validateResume(value: Record<string, unknown>): ValidationResult<RuntimeCommandV1> {
  const obj = validateStrictObject(value, ['kind', 'requestId', 'adopt'], 'RuntimeCommandV1(resume)')
  if (!obj.ok) return obj
  const reqId = requireRequestId(obj.value, 'resume')
  if (!reqId.ok) return reqId
  const adopt = obj.value['adopt']
  if (adopt !== undefined && typeof adopt !== 'boolean') {
    return fail(conductableError('INVALID', 'resume.adopt must be a boolean'))
  }
  return ok(adopt !== undefined ? { kind: 'resume', requestId: reqId.value, adopt } : { kind: 'resume', requestId: reqId.value })
}

function validateSend(value: Record<string, unknown>): ValidationResult<RuntimeCommandV1> {
  const obj = validateStrictObject(value, ['kind', 'requestId', 'content', 'attachments'], 'RuntimeCommandV1(send)')
  if (!obj.ok) return obj
  const reqId = requireRequestId(obj.value, 'send')
  if (!reqId.ok) return reqId
  const content = obj.value['content']
  if (typeof content !== 'string') return fail(conductableError('INVALID', 'send.content must be a string'))
  const rawAtts = obj.value['attachments']
  if (rawAtts === undefined) return ok({ kind: 'send', requestId: reqId.value, content })
  if (!Array.isArray(rawAtts)) return fail(conductableError('INVALID', 'send.attachments must be an array'))
  const attachments: MessageAttachmentV1[] = []
  for (let i = 0; i < rawAtts.length; i++) {
    const att = validateAttachment(rawAtts[i], i)
    if (!att.ok) return att
    attachments.push(att.value)
  }
  return ok({ kind: 'send', requestId: reqId.value, content, attachments })
}

function validateSteer(value: Record<string, unknown>): ValidationResult<RuntimeCommandV1> {
  const obj = validateStrictObject(value, ['kind', 'requestId', 'content'], 'RuntimeCommandV1(steer)')
  if (!obj.ok) return obj
  const reqId = requireRequestId(obj.value, 'steer')
  if (!reqId.ok) return reqId
  const content = obj.value['content']
  if (typeof content !== 'string') return fail(conductableError('INVALID', 'steer.content must be a string'))
  return ok({ kind: 'steer', requestId: reqId.value, content })
}

function validateInterrupt(value: Record<string, unknown>): ValidationResult<RuntimeCommandV1> {
  const obj = validateStrictObject(value, ['kind', 'requestId', 'execution', 'reason'], 'RuntimeCommandV1(interrupt)')
  if (!obj.ok) return obj
  const reqId = requireRequestId(obj.value, 'interrupt')
  if (!reqId.ok) return reqId
  const out: { kind: 'interrupt'; requestId: RequestId; execution?: ExecutionRef; reason?: string } = {
    kind: 'interrupt',
    requestId: reqId.value,
  }
  if (obj.value['execution'] !== undefined) {
    const exec = validateExecutionRef(obj.value['execution'], 'interrupt.execution')
    if (!exec.ok) return exec
    out.execution = exec.value
  }
  const reason = obj.value['reason']
  if (reason !== undefined) {
    if (typeof reason !== 'string') return fail(conductableError('INVALID', 'interrupt.reason must be a string'))
    out.reason = reason
  }
  return ok(out)
}

function validateDetach(value: Record<string, unknown>): ValidationResult<RuntimeCommandV1> {
  const obj = validateStrictObject(value, ['kind', 'requestId', 'reason'], 'RuntimeCommandV1(detach)')
  if (!obj.ok) return obj
  const reqId = requireRequestId(obj.value, 'detach')
  if (!reqId.ok) return reqId
  const reason = obj.value['reason']
  if (reason !== undefined && typeof reason !== 'string') {
    return fail(conductableError('INVALID', 'detach.reason must be a string'))
  }
  return ok(reason !== undefined ? { kind: 'detach', requestId: reqId.value, reason } : { kind: 'detach', requestId: reqId.value })
}

function validateResolveRequest(value: Record<string, unknown>): ValidationResult<RuntimeCommandV1> {
  const obj = validateStrictObject(
    value,
    ['kind', 'requestId', 'nativeRequestId', 'actionDigest', 'generation', 'decision'],
    'RuntimeCommandV1(resolveRequest)',
  )
  if (!obj.ok) return obj
  const reqId = requireRequestId(obj.value, 'resolveRequest')
  if (!reqId.ok) return reqId
  const nativeRequestId = obj.value['nativeRequestId']
  const actionDigest = obj.value['actionDigest']
  const generation = obj.value['generation']
  if (!isNonEmptyString(nativeRequestId)) {
    return fail(conductableError('INVALID', 'resolveRequest.nativeRequestId must be a non-empty string'))
  }
  if (!isNonEmptyString(actionDigest)) {
    return fail(conductableError('INVALID', 'resolveRequest.actionDigest must be a non-empty string'))
  }
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0) {
    return fail(conductableError('INVALID', 'resolveRequest.generation must be a non-negative integer'))
  }
  const decision = validateRequestDecision(obj.value['decision'])
  if (!decision.ok) return decision
  return ok({
    kind: 'resolveRequest',
    requestId: reqId.value,
    nativeRequestId,
    actionDigest,
    generation,
    decision: decision.value,
  })
}

const COMMAND_VALIDATORS: Readonly<Record<string, (v: Record<string, unknown>) => ValidationResult<RuntimeCommandV1>>> = {
  resume: validateResume,
  send: validateSend,
  steer: validateSteer,
  interrupt: validateInterrupt,
  detach: validateDetach,
  resolveRequest: validateResolveRequest,
}

/** Strictly validates any `RuntimeCommandV1` variant, rejecting unknown kinds and extra fields. */
export function validateRuntimeCommand(value: unknown): ValidationResult<RuntimeCommandV1> {
  if (!isPlainRecord(value)) return fail(conductableError('INVALID', 'RuntimeCommandV1 must be a plain object'))
  if (!Object.hasOwn(value, 'kind')) return fail(conductableError('INVALID', 'RuntimeCommandV1.kind is required'))
  const kind = value['kind']
  if (typeof kind !== 'string') return fail(conductableError('INVALID', 'RuntimeCommandV1.kind must be a string'))
  if (!Object.hasOwn(COMMAND_VALIDATORS, kind)) {
    return fail(conductableError('INVALID', 'Unknown RuntimeCommandV1.kind'))
  }
  const validator = COMMAND_VALIDATORS[kind]
  if (!validator) return fail(conductableError('INVALID', 'Unknown RuntimeCommandV1.kind'))
  const result = validator(value)
  if (!result.ok) return result
  // Every string must be digestible before a ledger reservation (ADR-0007 §7).
  const digestible = validateJsonValue(result.value, `RuntimeCommandV1(${kind})`)
  return digestible.ok ? result : digestible
}
