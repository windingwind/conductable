/**
 * Strict, browser-safe validators for `@conductable/api-v1/conductor` DTOs (D327, PI-04).
 *
 * Rejects unknown keys (including caller identity fields, secrets, or live client handles) and
 * rejects accessor properties (getters/setters) without invoking them. Every validator returns
 * a detached snapshot built solely from validated primitives so caller mutations after validation
 * cannot alias or corrupt validated DTOs.
 */
import {
  conductableError,
  fail,
  isNonEmptyString,
  ok,
  type RequestId,
  type ResultV1,
  type Revision,
} from '../common/index.js'
import type { EndpointRef, ParticipantId, ScopeId } from '../organization/types.js'
import type { ProviderInstanceId, SessionId, WorkspaceRef } from '../session/ids.js'
import type { ToolAttachmentRef } from '../session/tool-attachment.js'
import type {
  ConductorBindingDescriptorV1,
  RemoveConductorBindingInputV1,
  SetConductorEnabledInputV1,
  UpsertConductorBindingInputV1,
} from './types.js'

const BINDING_ALLOWED_KEYS = new Set<string>([
  'participantId',
  'providerInstanceId',
  'scopeId',
  'endpointRef',
  'sessionId',
  'adopt',
  'toolAttachmentRef',
  'workspace',
  'title',
])

const SET_ENABLED_ALLOWED_KEYS = new Set<string>(['requestId', 'enabled', 'expectedRevision'])
const UPSERT_BINDING_ALLOWED_KEYS = new Set<string>(['requestId', 'binding', 'expectedRevision'])
const REMOVE_BINDING_ALLOWED_KEYS = new Set<string>(['requestId', 'participantId', 'expectedRevision'])
const WORKSPACE_ALLOWED_KEYS = new Set<string>(['rootPath', 'label', 'vcsRoot', 'branch'])

/**
 * Validates that `value` is a plain object whose own enumerable keys are all in `allowedKeys`
 * and have data descriptors only (no getters/setters, never invoked). Returns a shallow detached
 * map of own data values.
 */
function readStrictDataObject(
  value: unknown,
  allowedKeys: ReadonlySet<string>,
  label: string,
): ResultV1<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return fail(conductableError('INVALID', `${label} must be a plain object`))
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) {
    return fail(conductableError('INVALID', `${label} must be a plain object`))
  }
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) {
      return fail(conductableError('INVALID', `${label} contains unknown field '${key}'`))
    }
    const desc = Object.getOwnPropertyDescriptor(value, key)
    if (!desc || 'get' in desc || 'set' in desc) {
      return fail(conductableError('INVALID', `${label}.${key} must be a plain data property (accessors forbidden)`))
    }
    out[key] = desc.value
  }
  return ok(out)
}

function validateOptionalRevision(value: unknown, label: string): ResultV1<Revision | undefined> {
  if (value === undefined) return ok(undefined)
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return fail(conductableError('INVALID', `${label} must be a non-negative safe integer`))
  }
  return ok(value as Revision)
}

function validateOptionalNonEmptyString(value: unknown, label: string): ResultV1<string | undefined> {
  if (value === undefined) return ok(undefined)
  if (!isNonEmptyString(value)) {
    return fail(conductableError('INVALID', `${label} must be a non-empty string`))
  }
  return ok(value)
}

function validateWorkspaceRef(value: unknown, label: string): ResultV1<WorkspaceRef> {
  const ws = readStrictDataObject(value, WORKSPACE_ALLOWED_KEYS, label)
  if (!ws.ok) return ws
  const rec = ws.value
  if (!isNonEmptyString(rec['rootPath'])) {
    return fail(conductableError('INVALID', `${label}.rootPath must be a non-empty string`))
  }
  const labelRes = validateOptionalNonEmptyString(rec['label'], `${label}.label`)
  if (!labelRes.ok) return labelRes
  const vcsRootRes = validateOptionalNonEmptyString(rec['vcsRoot'], `${label}.vcsRoot`)
  if (!vcsRootRes.ok) return vcsRootRes
  const branchRes = validateOptionalNonEmptyString(rec['branch'], `${label}.branch`)
  if (!branchRes.ok) return branchRes

  return ok({
    rootPath: rec['rootPath'],
    ...(labelRes.value !== undefined ? { label: labelRes.value } : {}),
    ...(vcsRootRes.value !== undefined ? { vcsRoot: vcsRootRes.value } : {}),
    ...(branchRes.value !== undefined ? { branch: branchRes.value } : {}),
  })
}

/** Validates a serializable `ConductorBindingDescriptorV1` and returns a detached snapshot. */
export function validateConductorBindingDescriptor(
  value: unknown,
): ResultV1<ConductorBindingDescriptorV1> {
  const obj = readStrictDataObject(value, BINDING_ALLOWED_KEYS, 'binding')
  if (!obj.ok) return obj
  const rec = obj.value

  if (!isNonEmptyString(rec['participantId'])) {
    return fail(conductableError('INVALID', 'binding.participantId must be a non-empty string'))
  }
  if (!isNonEmptyString(rec['providerInstanceId'])) {
    return fail(conductableError('INVALID', 'binding.providerInstanceId must be a non-empty string'))
  }
  if (!isNonEmptyString(rec['scopeId'])) {
    return fail(conductableError('INVALID', 'binding.scopeId must be a non-empty string'))
  }
  const endpointRefRes = validateOptionalNonEmptyString(rec['endpointRef'], 'binding.endpointRef')
  if (!endpointRefRes.ok) return endpointRefRes
  const sessionIdRes = validateOptionalNonEmptyString(rec['sessionId'], 'binding.sessionId')
  if (!sessionIdRes.ok) return sessionIdRes
  const toolRefRes = validateOptionalNonEmptyString(rec['toolAttachmentRef'], 'binding.toolAttachmentRef')
  if (!toolRefRes.ok) return toolRefRes
  const titleRes = validateOptionalNonEmptyString(rec['title'], 'binding.title')
  if (!titleRes.ok) return titleRes

  if (rec['adopt'] !== undefined && typeof rec['adopt'] !== 'boolean') {
    return fail(conductableError('INVALID', 'binding.adopt must be a boolean'))
  }
  if (rec['adopt'] === true && sessionIdRes.value === undefined) {
    return fail(conductableError('INVALID', 'binding.adopt requires binding.sessionId'))
  }

  let workspace: WorkspaceRef | undefined
  if (rec['workspace'] !== undefined) {
    const wsRes = validateWorkspaceRef(rec['workspace'], 'binding.workspace')
    if (!wsRes.ok) return wsRes
    workspace = wsRes.value
  }

  return ok({
    participantId: rec['participantId'] as ParticipantId,
    providerInstanceId: rec['providerInstanceId'] as ProviderInstanceId,
    scopeId: rec['scopeId'] as ScopeId,
    ...(endpointRefRes.value !== undefined ? { endpointRef: endpointRefRes.value as EndpointRef } : {}),
    ...(sessionIdRes.value !== undefined ? { sessionId: sessionIdRes.value as SessionId } : {}),
    ...(rec['adopt'] !== undefined ? { adopt: rec['adopt'] } : {}),
    ...(toolRefRes.value !== undefined ? { toolAttachmentRef: toolRefRes.value as ToolAttachmentRef } : {}),
    ...(workspace !== undefined ? { workspace } : {}),
    ...(titleRes.value !== undefined ? { title: titleRes.value } : {}),
  })
}

/** Validates `SetConductorEnabledInputV1` and returns a detached snapshot. */
export function validateSetConductorEnabledInput(
  value: unknown,
): ResultV1<SetConductorEnabledInputV1> {
  const obj = readStrictDataObject(value, SET_ENABLED_ALLOWED_KEYS, 'setEnabled')
  if (!obj.ok) return obj
  const rec = obj.value
  if (!isNonEmptyString(rec['requestId'])) {
    return fail(conductableError('INVALID', 'setEnabled.requestId must be a non-empty string'))
  }
  if (typeof rec['enabled'] !== 'boolean') {
    return fail(conductableError('INVALID', 'setEnabled.enabled must be a boolean'))
  }
  const rev = validateOptionalRevision(rec['expectedRevision'], 'setEnabled.expectedRevision')
  if (!rev.ok) return rev
  return ok({
    requestId: rec['requestId'] as RequestId,
    enabled: rec['enabled'],
    ...(rev.value !== undefined ? { expectedRevision: rev.value } : {}),
  })
}

/** Validates `UpsertConductorBindingInputV1` and returns a detached snapshot. */
export function validateUpsertConductorBindingInput(
  value: unknown,
): ResultV1<UpsertConductorBindingInputV1> {
  const obj = readStrictDataObject(value, UPSERT_BINDING_ALLOWED_KEYS, 'upsertBinding')
  if (!obj.ok) return obj
  const rec = obj.value
  if (!isNonEmptyString(rec['requestId'])) {
    return fail(conductableError('INVALID', 'upsertBinding.requestId must be a non-empty string'))
  }
  const binding = validateConductorBindingDescriptor(rec['binding'])
  if (!binding.ok) return binding
  const rev = validateOptionalRevision(rec['expectedRevision'], 'upsertBinding.expectedRevision')
  if (!rev.ok) return rev
  return ok({
    requestId: rec['requestId'] as RequestId,
    binding: binding.value,
    ...(rev.value !== undefined ? { expectedRevision: rev.value } : {}),
  })
}

/** Validates `RemoveConductorBindingInputV1` and returns a detached snapshot. */
export function validateRemoveConductorBindingInput(
  value: unknown,
): ResultV1<RemoveConductorBindingInputV1> {
  const obj = readStrictDataObject(value, REMOVE_BINDING_ALLOWED_KEYS, 'removeBinding')
  if (!obj.ok) return obj
  const rec = obj.value
  if (!isNonEmptyString(rec['requestId'])) {
    return fail(conductableError('INVALID', 'removeBinding.requestId must be a non-empty string'))
  }
  if (!isNonEmptyString(rec['participantId'])) {
    return fail(conductableError('INVALID', 'removeBinding.participantId must be a non-empty string'))
  }
  const rev = validateOptionalRevision(rec['expectedRevision'], 'removeBinding.expectedRevision')
  if (!rev.ok) return rev
  return ok({
    requestId: rec['requestId'] as RequestId,
    participantId: rec['participantId'] as ParticipantId,
    ...(rev.value !== undefined ? { expectedRevision: rev.value } : {}),
  })
}
