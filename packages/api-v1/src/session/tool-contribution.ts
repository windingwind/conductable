/**
 * Third-party agent tool contribution registry contract for `@conductable/api-v1/session`
 * (PI-05, R07; ADR-0006, ADR-0007).
 *
 * Allows independent plugins to contribute grant-gated agent tools that `@conductable/agent-tools`
 * exposes to both DSH native `ctx.tools` and the scoped Codex/Claude stdio MCP bridge.
 *
 * Security invariants:
 * - Contributed tools MUST declare a non-empty `requiredGrant`; no contributed tool is granted by
 *   default (default-deny per session).
 * - Handlers receive only the authenticated `BoundClientV1` and validated JSON arguments — caller
 *   identity always comes from `client`, never from tool arguments.
 * - Tool IDs starting with `conductable_` are reserved for built-in tools and rejected on registration.
 * - `register()` returns an idempotent `Disposer` that immediately removes the tool on uninstall.
 *
 * Browser-safe: zero Node imports.
 */
import type { BoundClientV1 } from '../access/service.js'
import {
  conductableError,
  fail,
  isNonEmptyString,
  ok,
  type Disposer,
  type ResultV1,
} from '../common/index.js'
import type { ScopeId } from '../organization/types.js'

/** Cordis service key under which `ToolContributionRegistryV1` is provided by `@conductable/agent-tools`. */
export const TOOL_CONTRIBUTION_SERVICE_KEY = 'conductableToolRegistryV1' as const

const TOOL_ID_RE = /^[a-z][a-z0-9_]{1,63}$/
const BUILTIN_TOOL_PREFIX = 'conductable_'
const GRANT_NAME_RE = /^[a-z][a-z0-9._:-]{1,127}$/
const MAX_SCHEMA_DEPTH = 16

const PROTO_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const FORBIDDEN_IDENTITY_SCHEMA_KEYS = new Set([
  'from',
  'sender',
  'senderId',
  'reader',
  'readerId',
  'caller',
  'actor',
  'actorId',
  'owner',
  'author',
  'approver',
  'approverId',
  'requester',
  'decidedBy',
  'participantId',
  'principalId',
  'userId',
  'endpointRef',
  'hopCount',
  'causationId',
  'credential',
  'password',
  'apiKey',
  'token',
  'secret',
])

const ALLOWED_SCHEMA_TYPES = new Set(['object', 'string', 'number', 'integer', 'boolean', 'array', 'null'])
const ALLOWED_SCHEMA_KEYWORDS = new Set([
  'type',
  'description',
  'additionalProperties',
  'properties',
  'required',
  'items',
  'enum',
  'const',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'minItems',
  'maxItems',
  'oneOf',
  'anyOf',
])
const ALLOWED_CONTRIBUTION_KEYS = new Set([
  'id',
  'description',
  'inputSchema',
  'requiredGrant',
  'scopeId',
  'apiRange',
  'execute',
])

/** Read-only metadata projection of a registered third-party tool contribution. */
export interface ToolContributionDescriptorV1 {
  /** Unique tool name (`^[a-z][a-z0-9_]{1,63}$`, never prefixed with `conductable_`). */
  readonly id: string
  /** Human- and model-readable description of what the tool does. */
  readonly description: string
  /**
   * Strict JSON Schema subset (`type: 'object'`, `additionalProperties: false`, recursively
   * validated JSON-serializable nodes with identity/credential property names rejected).
   */
  readonly inputSchema: Readonly<Record<string, unknown>>
  /** Required organization capability grant evaluated per session (default-deny). */
  readonly requiredGrant: string
  /** Optional scope ID under which `requiredGrant` is evaluated; defaults to root/personal scope. */
  readonly scopeId?: ScopeId
}

/** Third-party agent tool contribution registered with `ToolContributionRegistryV1`. */
export interface ToolContributionV1 extends ToolContributionDescriptorV1 {
  /** Optional `@conductable/api-v1` semver range checked on registration (`UNSUPPORTED` on mismatch). */
  readonly apiRange?: string
  /**
   * Executes the tool on behalf of the authenticated caller via `client`.
   * Must return `ResultV1<unknown>`; thrown errors are mapped to `ConductableErrorV1`.
   */
  execute(client: BoundClientV1, args: Readonly<Record<string, unknown>>): Promise<ResultV1<unknown>>
}

/**
 * Registry provided under `TOOL_CONTRIBUTION_SERVICE_KEY` by `@conductable/agent-tools`.
 * Consumed by third-party plugins to contribute grant-gated tools to DSH `ctx.tools` and MCP.
 */
export interface ToolContributionRegistryV1 {
  /** Exact semantic version of the v1 contract served by this registry instance. */
  readonly apiVersion: string
  /**
   * Registers a third-party tool contribution.
   * Throws `INVALID` on bad shape or reserved `conductable_*` id, `UNSUPPORTED` on incompatible
   * `apiRange`, and `CONFLICT` on collision with any tool name already exposed to the session
   * (built-in tools, native host tools, or other active contributions).
   * Returns an idempotent `Disposer` that immediately removes the tool from DSH and MCP.
   */
  register(contribution: ToolContributionV1): Disposer
  /** Returns a read-only snapshot of currently registered third-party tool descriptors. */
  list(): readonly ToolContributionDescriptorV1[]
}

function invalid(message: string): ResultV1<never> {
  return fail(conductableError('INVALID', message))
}

function readOwnDataEntries(value: unknown, label: string): ResultV1<Array<[string, unknown]>> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return invalid(`${label} must be a plain object`)
  }
  let proto: unknown
  try {
    proto = Object.getPrototypeOf(value)
  } catch {
    return invalid(`${label} has an unreadable prototype`)
  }
  if (proto !== Object.prototype && proto !== null) {
    return invalid(`${label} must be a plain object`)
  }
  let keys: string[]
  try {
    keys = Object.keys(value)
  } catch {
    return invalid(`${label} keys are unreadable`)
  }
  const entries: Array<[string, unknown]> = []
  for (const key of keys) {
    if (PROTO_POLLUTION_KEYS.has(key)) {
      return invalid(`${label} must not contain key '${key}'`)
    }
    let desc: PropertyDescriptor | undefined
    try {
      desc = Object.getOwnPropertyDescriptor(value, key)
    } catch {
      return invalid(`${label}.${key} descriptor is unreadable`)
    }
    if (!desc || !('value' in desc) || desc.get !== undefined || desc.set !== undefined) {
      return invalid(`${label}.${key} must be a plain data property (accessors forbidden)`)
    }
    entries.push([key, desc.value])
  }
  return ok(entries)
}

function readOwnArrayItems(value: unknown, label: string): ResultV1<unknown[]> {
  if (!Array.isArray(value)) return invalid(`${label} must be an array`)
  const out: unknown[] = []
  for (let i = 0; i < value.length; i++) {
    let desc: PropertyDescriptor | undefined
    try {
      desc = Object.getOwnPropertyDescriptor(value, i)
    } catch {
      return invalid(`${label}[${i}] is unreadable`)
    }
    if (!desc || !('value' in desc) || desc.get !== undefined || desc.set !== undefined) {
      return invalid(`${label}[${i}] must be a dense plain data element`)
    }
    out.push(desc.value)
  }
  return ok(out)
}

function isJsonPrimitive(value: unknown): value is string | number | boolean | null {
  if (value === null) return true
  if (typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  return false
}

function cloneAndValidateSchema(
  value: unknown,
  path: string,
  depth: number,
  seen: Set<object>,
  requireStrictRootObject: boolean,
): ResultV1<Record<string, unknown>> {
  if (depth > MAX_SCHEMA_DEPTH) {
    return invalid(`${path} exceeds maximum nesting depth ${MAX_SCHEMA_DEPTH}`)
  }
  const entriesRes = readOwnDataEntries(value, path)
  if (!entriesRes.ok) return entriesRes
  const objRef = value as object
  if (seen.has(objRef)) {
    return invalid(`${path} must not contain cyclic references`)
  }
  seen.add(objRef)
  try {
    const raw = new Map<string, unknown>(entriesRes.value)
    for (const key of raw.keys()) {
      if (!ALLOWED_SCHEMA_KEYWORDS.has(key)) {
        return invalid(`${path} contains unsupported JSON Schema keyword '${key}'`)
      }
    }

    const cloned: Record<string, unknown> = {}
    const schemaType = raw.get('type')
    if (schemaType !== undefined) {
      if (typeof schemaType !== 'string' || !ALLOWED_SCHEMA_TYPES.has(schemaType)) {
        return invalid(`${path}.type must be a supported JSON Schema type`)
      }
      cloned['type'] = schemaType
    }

    if (requireStrictRootObject && schemaType !== 'object') {
      return invalid(`${path} must declare type: 'object' and additionalProperties: false`)
    }

    if (raw.has('description')) {
      const desc = raw.get('description')
      if (typeof desc !== 'string') return invalid(`${path}.description must be a string`)
      cloned['description'] = desc
    }

    if (raw.has('additionalProperties')) {
      const ap = raw.get('additionalProperties')
      if (typeof ap !== 'boolean') return invalid(`${path}.additionalProperties must be a boolean`)
      cloned['additionalProperties'] = ap
    }

    if (requireStrictRootObject && cloned['additionalProperties'] !== false) {
      return invalid(`${path} must declare type: 'object' and additionalProperties: false`)
    }
    if (schemaType === 'object' && cloned['additionalProperties'] !== false) {
      return invalid(`${path} object schema must declare additionalProperties: false`)
    }

    if (raw.has('properties')) {
      const propsEntriesRes = readOwnDataEntries(raw.get('properties'), `${path}.properties`)
      if (!propsEntriesRes.ok) return propsEntriesRes
      const clonedProps: Record<string, unknown> = {}
      for (const [propKey, propSchema] of propsEntriesRes.value) {
        if (FORBIDDEN_IDENTITY_SCHEMA_KEYS.has(propKey)) {
          return invalid(`${path}.properties must not declare identity/credential property '${propKey}'`)
        }
        const subRes = cloneAndValidateSchema(propSchema, `${path}.properties.${propKey}`, depth + 1, seen, false)
        if (!subRes.ok) return subRes
        clonedProps[propKey] = subRes.value
      }
      cloned['properties'] = clonedProps
    }

    if (raw.has('required')) {
      const reqItemsRes = readOwnArrayItems(raw.get('required'), `${path}.required`)
      if (!reqItemsRes.ok) return reqItemsRes
      const reqList: string[] = []
      const seenReq = new Set<string>()
      for (let i = 0; i < reqItemsRes.value.length; i++) {
        const item = reqItemsRes.value[i]
        if (!isNonEmptyString(item)) {
          return invalid(`${path}.required[${i}] must be a non-empty string`)
        }
        if (seenReq.has(item)) {
          return invalid(`${path}.required contains duplicate entry '${item}'`)
        }
        seenReq.add(item)
        reqList.push(item)
      }
      cloned['required'] = reqList
    }

    if (schemaType === 'array' && !raw.has('items')) {
      return invalid(`${path} array schema must declare an items schema`)
    }

    if (raw.has('items')) {
      const itemRes = cloneAndValidateSchema(raw.get('items'), `${path}.items`, depth + 1, seen, false)
      if (!itemRes.ok) return itemRes
      cloned['items'] = itemRes.value
    }

    for (const unionKey of ['oneOf', 'anyOf'] as const) {
      if (raw.has(unionKey)) {
        const branchesRes = readOwnArrayItems(raw.get(unionKey), `${path}.${unionKey}`)
        if (!branchesRes.ok) return branchesRes
        if (branchesRes.value.length === 0) {
          return invalid(`${path}.${unionKey} must be a non-empty array`)
        }
        const clonedBranches: Record<string, unknown>[] = []
        for (let i = 0; i < branchesRes.value.length; i++) {
          const branchRes = cloneAndValidateSchema(
            branchesRes.value[i],
            `${path}.${unionKey}[${i}]`,
            depth + 1,
            seen,
            false,
          )
          if (!branchRes.ok) return branchRes
          clonedBranches.push(branchRes.value)
        }
        cloned[unionKey] = clonedBranches
      }
    }

    if (raw.has('enum')) {
      const enumItemsRes = readOwnArrayItems(raw.get('enum'), `${path}.enum`)
      if (!enumItemsRes.ok) return enumItemsRes
      if (enumItemsRes.value.length === 0) return invalid(`${path}.enum must be a non-empty array`)
      const clonedEnum: Array<string | number | boolean | null> = []
      for (let i = 0; i < enumItemsRes.value.length; i++) {
        const item = enumItemsRes.value[i]
        if (!isJsonPrimitive(item)) return invalid(`${path}.enum[${i}] must be a JSON primitive`)
        clonedEnum.push(item)
      }
      cloned['enum'] = clonedEnum
    }

    if (raw.has('const')) {
      const cVal = raw.get('const')
      if (!isJsonPrimitive(cVal)) return invalid(`${path}.const must be a JSON primitive`)
      cloned['const'] = cVal
    }

    for (const intKey of ['minLength', 'maxLength', 'minItems', 'maxItems'] as const) {
      if (raw.has(intKey)) {
        const n = raw.get(intKey)
        if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) {
          return invalid(`${path}.${intKey} must be a non-negative safe integer`)
        }
        cloned[intKey] = n
      }
    }

    for (const numKey of ['minimum', 'maximum'] as const) {
      if (raw.has(numKey)) {
        const n = raw.get(numKey)
        if (typeof n !== 'number' || !Number.isFinite(n)) {
          return invalid(`${path}.${numKey} must be a finite number`)
        }
        cloned[numKey] = n
      }
    }

    if (
      schemaType === undefined &&
      !raw.has('oneOf') &&
      !raw.has('anyOf') &&
      !raw.has('enum') &&
      !raw.has('const')
    ) {
      return invalid(`${path} must declare type, const, enum, oneOf, or anyOf`)
    }

    return ok(cloned)
  } finally {
    seen.delete(objRef)
  }
}

/**
 * Strictly validates a `ToolContributionV1` definition in a single pass and returns a detached,
 * cloned copy with the captured `execute` function so post-validation mutations or accessors on
 * the caller's object cannot alter the validated descriptor.
 *
 * Rejects accessors/getters without throwing, reserved `conductable_*` IDs, missing/wildcard
 * `requiredGrant`, non-JSON or unsupported JSON Schema constructs, and identity/credential
 * property names at any schema depth.
 */
export function validateToolContribution(value: unknown): ResultV1<ToolContributionV1> {
  const entriesRes = readOwnDataEntries(value, 'toolContribution')
  if (!entriesRes.ok) return entriesRes
  const raw = new Map<string, unknown>(entriesRes.value)

  for (const key of raw.keys()) {
    if (!ALLOWED_CONTRIBUTION_KEYS.has(key)) {
      return invalid(`toolContribution contains unknown field '${key}'`)
    }
  }

  const id = raw.get('id')
  if (typeof id !== 'string' || !TOOL_ID_RE.test(id)) {
    return invalid('tool contribution id must match /^[a-z][a-z0-9_]{1,63}$/')
  }
  if (id.startsWith(BUILTIN_TOOL_PREFIX)) {
    return invalid(`tool contribution id must not use reserved prefix '${BUILTIN_TOOL_PREFIX}'`)
  }
  const description = raw.get('description')
  if (!isNonEmptyString(description)) {
    return invalid('tool contribution description must be a non-empty string')
  }
  const requiredGrant = raw.get('requiredGrant')
  if (typeof requiredGrant !== 'string' || !GRANT_NAME_RE.test(requiredGrant)) {
    return invalid('tool contribution requiredGrant must match /^[a-z][a-z0-9._:-]{1,127}$/')
  }
  const scopeId = raw.get('scopeId')
  if (scopeId !== undefined && !isNonEmptyString(scopeId)) {
    return invalid('tool contribution scopeId must be a non-empty string when provided')
  }
  const apiRange = raw.get('apiRange')
  if (apiRange !== undefined && !isNonEmptyString(apiRange)) {
    return invalid('tool contribution apiRange must be a non-empty string when provided')
  }

  const schemaRes = cloneAndValidateSchema(raw.get('inputSchema'), 'inputSchema', 0, new Set(), true)
  if (!schemaRes.ok) return schemaRes

  const execute = raw.get('execute')
  if (typeof execute !== 'function') {
    return invalid('tool contribution execute must be a function')
  }

  return ok({
    id,
    description,
    inputSchema: schemaRes.value,
    requiredGrant,
    ...(scopeId !== undefined ? { scopeId } : {}),
    ...(apiRange !== undefined ? { apiRange } : {}),
    execute: execute as ToolContributionV1['execute'],
  })
}
