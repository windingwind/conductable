/**
 * Strict request validators for workspace, execution, and create-session inputs (ADR-0004 §4).
 * Unknown keys and malformed fields are rejected with `INVALID` at the contract boundary.
 */
import {
  conductableError,
  fail,
  isNonEmptyString,
  ok,
  validateJsonObject,
  validateJsonValue,
  validateStrictObject,
  type JsonObject,
  type RequestId,
  type ValidationResult,
} from '../common/index.js'
import type { CreateSessionInputV1 } from './commands.js'
import type { ExecutionRef, ProviderInstanceId, WorkspaceRef } from './ids.js'
import type { ToolAttachmentRef } from './tool-attachment.js'

function copyOptionalStrings<K extends string>(
  src: Record<string, unknown>,
  dst: Partial<Record<K, string>>,
  keys: readonly K[],
  label: string,
): ValidationResult<null> {
  for (const key of keys) {
    const val = src[key]
    if (val === undefined) continue
    if (typeof val !== 'string') {
      return fail(conductableError('INVALID', `${label}.${key} must be a string`))
    }
    dst[key] = val
  }
  return ok(null)
}

/** Strictly validates a `WorkspaceRef` request payload. */
export function validateWorkspaceRef(
  value: unknown,
  label = 'workspace',
): ValidationResult<WorkspaceRef> {
  const obj = validateStrictObject(value, ['rootPath', 'label', 'vcsRoot', 'branch'], label)
  if (!obj.ok) return obj
  const rootPath = obj.value['rootPath']
  if (!isNonEmptyString(rootPath)) {
    return fail(conductableError('INVALID', `${label}.rootPath must be a non-empty string`))
  }
  const out: { rootPath: string; label?: string; vcsRoot?: string; branch?: string } = { rootPath }
  const extra = copyOptionalStrings(obj.value, out, ['label', 'vcsRoot', 'branch'], label)
  return extra.ok ? ok(out) : extra
}

/** Strictly validates an `ExecutionRef` request payload. */
export function validateExecutionRef(
  value: unknown,
  label = 'execution',
): ValidationResult<ExecutionRef> {
  const obj = validateStrictObject(
    value,
    ['providerInstanceId', 'nativeExecutionId', 'turnId', 'generation'],
    label,
  )
  if (!obj.ok) return obj
  const providerInstanceId = obj.value['providerInstanceId']
  const nativeExecutionId = obj.value['nativeExecutionId']
  const generation = obj.value['generation']
  if (!isNonEmptyString(providerInstanceId)) {
    return fail(conductableError('INVALID', `${label}.providerInstanceId must be a non-empty string`))
  }
  if (!isNonEmptyString(nativeExecutionId)) {
    return fail(conductableError('INVALID', `${label}.nativeExecutionId must be a non-empty string`))
  }
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0) {
    return fail(conductableError('INVALID', `${label}.generation must be a non-negative integer`))
  }
  const turnId = obj.value['turnId']
  if (turnId !== undefined && !isNonEmptyString(turnId)) {
    return fail(conductableError('INVALID', `${label}.turnId must be a non-empty string`))
  }
  return ok(
    turnId !== undefined
      ? { providerInstanceId: providerInstanceId as ProviderInstanceId, nativeExecutionId, generation, turnId }
      : { providerInstanceId: providerInstanceId as ProviderInstanceId, nativeExecutionId, generation },
  )
}

/** Strictly validates a `CreateSessionInputV1` request payload. */
export function validateCreateSessionInput(
  value: unknown,
): ValidationResult<CreateSessionInputV1> {
  const label = 'CreateSessionInputV1'
  const obj = validateStrictObject(
    value,
    ['requestId', 'workspace', 'initialPrompt', 'title', 'metadata', 'toolAttachmentRef'],
    label,
  )
  if (!obj.ok) return obj
  const requestId = obj.value['requestId']
  if (!isNonEmptyString(requestId)) {
    return fail(conductableError('INVALID', `${label}.requestId must be a non-empty string`))
  }
  const out: {
    requestId: RequestId
    workspace?: WorkspaceRef
    initialPrompt?: string
    title?: string
    metadata?: JsonObject
    toolAttachmentRef?: ToolAttachmentRef
  } = { requestId: requestId as RequestId }

  if (obj.value['workspace'] !== undefined) {
    const ws = validateWorkspaceRef(obj.value['workspace'], `${label}.workspace`)
    if (!ws.ok) return ws
    out.workspace = ws.value
  }
  const strings = copyOptionalStrings(obj.value, out, ['initialPrompt', 'title'], label)
  if (!strings.ok) return strings
  const metadata = obj.value['metadata']
  if (metadata !== undefined) {
    const validMeta = validateJsonObject(metadata, `${label}.metadata`)
    if (!validMeta.ok) return validMeta
    out.metadata = validMeta.value
  }
  const toolAttachmentRef = obj.value['toolAttachmentRef']
  if (toolAttachmentRef !== undefined) {
    if (!isNonEmptyString(toolAttachmentRef)) {
      return fail(conductableError('INVALID', `${label}.toolAttachmentRef must be a non-empty string`))
    }
    out.toolAttachmentRef = toolAttachmentRef as ToolAttachmentRef
  }
  // Re-check the whole payload so every string is digestible before a ledger reservation (ADR-0007 §7).
  const digestible = validateJsonValue(out, label)
  return digestible.ok ? ok(out) : digestible
}
