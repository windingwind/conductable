/**
 * Strict, browser-safe validators for `@conductable/api-v1/conductor` DTOs (D327, PI-04).
 *
 * Rejects unknown keys (including caller identity fields, secrets, or live client handles) so
 * conductor config remains 100% JSON-serializable and identity-free.
 */
import {
  conductableError,
  fail,
  isNonEmptyString,
  ok,
  validateStrictObject,
  type ResultV1,
  type Revision,
} from '../common/index.js'
import type {
  ConductorBindingDescriptorV1,
  RemoveConductorBindingInputV1,
  SetConductorEnabledInputV1,
  UpsertConductorBindingInputV1,
} from './types.js'

const BINDING_ALLOWED_KEYS = [
  'participantId',
  'providerInstanceId',
  'endpointRef',
  'sessionId',
  'adopt',
  'toolAttachmentRef',
  'workspace',
  'title',
  'scopeId',
] as const

const SET_ENABLED_ALLOWED_KEYS = ['requestId', 'enabled', 'expectedRevision'] as const
const UPSERT_BINDING_ALLOWED_KEYS = ['requestId', 'binding', 'expectedRevision'] as const
const REMOVE_BINDING_ALLOWED_KEYS = ['requestId', 'participantId', 'expectedRevision'] as const
const WORKSPACE_ALLOWED_KEYS = ['kind', 'rootPath', 'label'] as const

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

/** Validates a serializable `ConductorBindingDescriptorV1` (strict keys; rejects live handles/secrets). */
export function validateConductorBindingDescriptor(
  value: unknown,
): ResultV1<ConductorBindingDescriptorV1> {
  const obj = validateStrictObject(value, BINDING_ALLOWED_KEYS, 'binding')
  if (!obj.ok) return obj
  const rec = obj.value

  if (!isNonEmptyString(rec['participantId'])) {
    return fail(conductableError('INVALID', 'binding.participantId must be a non-empty string'))
  }
  if (!isNonEmptyString(rec['providerInstanceId'])) {
    return fail(conductableError('INVALID', 'binding.providerInstanceId must be a non-empty string'))
  }
  for (const field of ['endpointRef', 'sessionId', 'toolAttachmentRef', 'title', 'scopeId'] as const) {
    const check = validateOptionalNonEmptyString(rec[field], `binding.${field}`)
    if (!check.ok) return check
  }
  if (rec['adopt'] !== undefined && typeof rec['adopt'] !== 'boolean') {
    return fail(conductableError('INVALID', 'binding.adopt must be a boolean'))
  }
  if (rec['adopt'] === true && rec['sessionId'] === undefined) {
    return fail(conductableError('INVALID', 'binding.adopt requires binding.sessionId'))
  }
  if (rec['workspace'] !== undefined) {
    const ws = validateStrictObject(rec['workspace'], WORKSPACE_ALLOWED_KEYS, 'binding.workspace')
    if (!ws.ok) return ws
    if (!isNonEmptyString(ws.value['kind']) || !isNonEmptyString(ws.value['rootPath'])) {
      return fail(conductableError('INVALID', 'binding.workspace.kind and rootPath must be non-empty strings'))
    }
    if (ws.value['label'] !== undefined && !isNonEmptyString(ws.value['label'])) {
      return fail(conductableError('INVALID', 'binding.workspace.label must be a non-empty string'))
    }
  }
  return ok(rec as unknown as ConductorBindingDescriptorV1)
}

/** Validates `SetConductorEnabledInputV1`. */
export function validateSetConductorEnabledInput(
  value: unknown,
): ResultV1<SetConductorEnabledInputV1> {
  const obj = validateStrictObject(value, SET_ENABLED_ALLOWED_KEYS, 'setEnabled')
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
  return ok(rec as unknown as SetConductorEnabledInputV1)
}

/** Validates `UpsertConductorBindingInputV1`. */
export function validateUpsertConductorBindingInput(
  value: unknown,
): ResultV1<UpsertConductorBindingInputV1> {
  const obj = validateStrictObject(value, UPSERT_BINDING_ALLOWED_KEYS, 'upsertBinding')
  if (!obj.ok) return obj
  const rec = obj.value
  if (!isNonEmptyString(rec['requestId'])) {
    return fail(conductableError('INVALID', 'upsertBinding.requestId must be a non-empty string'))
  }
  const binding = validateConductorBindingDescriptor(rec['binding'])
  if (!binding.ok) return binding
  const rev = validateOptionalRevision(rec['expectedRevision'], 'upsertBinding.expectedRevision')
  if (!rev.ok) return rev
  return ok(rec as unknown as UpsertConductorBindingInputV1)
}

/** Validates `RemoveConductorBindingInputV1`. */
export function validateRemoveConductorBindingInput(
  value: unknown,
): ResultV1<RemoveConductorBindingInputV1> {
  const obj = validateStrictObject(value, REMOVE_BINDING_ALLOWED_KEYS, 'removeBinding')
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
  return ok(rec as unknown as RemoveConductorBindingInputV1)
}
