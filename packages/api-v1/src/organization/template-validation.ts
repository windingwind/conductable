/**
 * Strict browser-safe structural validator for `OrganizationTemplateV1`
 * (`@conductable/api-v1/organization`; ADR-0015 §§1, 5).
 *
 * Clones untrusted input into an independent plain-data snapshot in a single pass
 * (rejecting non-plain objects, explicit `undefined`, sparse arrays, getters/accessors,
 * cycles, excessive depth, and forbidden credential/script/binding keys with `INVALID`
 * without ever throwing), validates every section strictly, and returns the fresh
 * snapshot. Runtime semantic checks (graph cycles, conflicts, participant/provider
 * resolution, and authorization) live in `@conductable/organization`.
 *
 * Browser-safe: zero Node imports.
 */
import { conductableError, fail, isIsoTimestamp, ok, type ResultV1 } from '../common/index.js'
import {
  FORBIDDEN_TEMPLATE_KEYS,
  type OrganizationTemplateV1,
} from './templates.js'

const TEMPLATE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const ROLE_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const MAX_TEMPLATE_DEPTH = 16

function isNonEmptyStr(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function checkAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[], label: string): ResultV1<void> {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      return fail(conductableError('INVALID', `unexpected key '${key}' in ${label}`))
    }
  }
  return ok(undefined)
}

function cloneStrictJson(
  value: unknown,
  path: string,
  depth: number,
  seen: Set<object>,
): ResultV1<unknown> {
  if (depth > MAX_TEMPLATE_DEPTH) {
    return fail(conductableError('INVALID', `${path} exceeds maximum nesting depth`))
  }
  if (value === null) return ok(null)
  const t = typeof value
  if (t === 'string' || t === 'boolean') return ok(value)
  if (t === 'number') {
    return Number.isFinite(value) ? ok(value) : fail(conductableError('INVALID', `${path} must be a finite number`))
  }
  if (t !== 'object') {
    return fail(conductableError('INVALID', `${path} must be JSON-serializable`))
  }
  const obj = value as object
  if (seen.has(obj)) {
    return fail(conductableError('INVALID', `${path} contains a cyclic reference`))
  }
  if (Array.isArray(obj)) {
    if (Object.getPrototypeOf(obj) !== Array.prototype) {
      return fail(conductableError('INVALID', `${path} must be a plain array`))
    }
    if (Object.getOwnPropertySymbols(obj).length > 0) {
      return fail(conductableError('INVALID', `${path} must not contain symbol properties`))
    }
    const ownNames = Object.getOwnPropertyNames(obj)
    for (const k of ownNames) {
      if (k === 'length') continue
      const idx = Number(k)
      if (!Number.isInteger(idx) || idx < 0 || idx >= obj.length || String(idx) !== k) {
        return fail(conductableError('INVALID', `${path} must not contain non-index property '${k}'`))
      }
    }
    seen.add(obj)
    const out: unknown[] = []
    try {
      for (let i = 0; i < obj.length; i += 1) {
        if (!Object.prototype.hasOwnProperty.call(obj, i)) {
          return fail(conductableError('INVALID', `${path}[${i}] must not be a sparse array hole`))
        }
        const desc = Object.getOwnPropertyDescriptor(obj, i)
        if (!desc || 'get' in desc || 'set' in desc) {
          return fail(conductableError('INVALID', `${path}[${i}] must be a plain data element`))
        }
        const item = cloneStrictJson(desc.value, `${path}[${i}]`, depth + 1, seen)
        if (!item.ok) return item
        out.push(item.value)
      }
      return ok(out)
    } finally {
      seen.delete(obj)
    }
  }
  const proto = Object.getPrototypeOf(obj)
  if (proto !== Object.prototype && proto !== null) {
    return fail(conductableError('INVALID', `${path} must be a plain JSON object`))
  }
  if (Object.getOwnPropertySymbols(obj).length > 0) {
    return fail(conductableError('INVALID', `${path} must not contain symbol properties`))
  }
  seen.add(obj)
  const out: Record<string, unknown> = {}
  try {
    for (const key of Object.getOwnPropertyNames(obj)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        return fail(conductableError('INVALID', `forbidden prototype key '${key}' at ${path}.${key}`))
      }
      const desc = Object.getOwnPropertyDescriptor(obj, key)
      if (!desc || !desc.enumerable || 'get' in desc || 'set' in desc) {
        return fail(conductableError('INVALID', `${path}.${key} must be an enumerable plain data property`))
      }
      if (FORBIDDEN_TEMPLATE_KEYS.has(key)) {
        return fail(conductableError('INVALID', `forbidden key '${key}' at ${path}.${key}`))
      }
      const child = cloneStrictJson(desc.value, `${path}.${key}`, depth + 1, seen)
      if (!child.ok) return child
      Object.defineProperty(out, key, { value: child.value, enumerable: true, writable: true, configurable: true })
    }
    return ok(out)
  } finally {
    seen.delete(obj)
  }
}

function validateScopes(scopes: unknown[]): ResultV1<void> {
  for (const [i, item] of scopes.entries()) {
    if (!isPlainRecord(item)) return fail(conductableError('INVALID', `template.scopes[${i}] must be an object`))
    const k = checkAllowedKeys(item, ['scopeId', 'name', 'parentUnitId', 'workspaceRef'], `template.scopes[${i}]`)
    if (!k.ok) return k
    if (!isNonEmptyStr(item['scopeId']) || !isNonEmptyStr(item['name'])) {
      return fail(conductableError('INVALID', `template.scopes[${i}] requires non-empty scopeId and name`))
    }
    if (item['parentUnitId'] !== undefined && !isNonEmptyStr(item['parentUnitId'])) {
      return fail(conductableError('INVALID', `template.scopes[${i}].parentUnitId must be a non-empty string`))
    }
    if (item['workspaceRef'] !== undefined && !isNonEmptyStr(item['workspaceRef'])) {
      return fail(conductableError('INVALID', `template.scopes[${i}].workspaceRef must be a non-empty string`))
    }
  }
  return ok(undefined)
}

function validateRoles(roles: unknown[]): ResultV1<Set<string>> {
  const roleKeys = new Set<string>()
  for (const [i, item] of roles.entries()) {
    if (!isPlainRecord(item)) return fail(conductableError('INVALID', `template.roles[${i}] must be an object`))
    const k = checkAllowedKeys(
      item,
      ['roleKey', 'participantKind', 'displayName', 'defaultParticipantId', 'runtimeDefaults'],
      `template.roles[${i}]`,
    )
    if (!k.ok) return k
    if (typeof item['roleKey'] !== 'string' || !ROLE_KEY_RE.test(item['roleKey'])) {
      return fail(conductableError('INVALID', `template.roles[${i}].roleKey is invalid`))
    }
    if (roleKeys.has(item['roleKey'])) {
      return fail(conductableError('INVALID', `duplicate roleKey '${item['roleKey']}' in template.roles`))
    }
    roleKeys.add(item['roleKey'])
    const kind = item['participantKind']
    if (kind !== 'agent' && kind !== 'human' && kind !== 'service') {
      return fail(conductableError('INVALID', `template.roles[${i}].participantKind must be agent, human, or service`))
    }
    if (!isNonEmptyStr(item['displayName'])) {
      return fail(conductableError('INVALID', `template.roles[${i}].displayName must be a non-empty string`))
    }
    if (item['defaultParticipantId'] !== undefined && !isNonEmptyStr(item['defaultParticipantId'])) {
      return fail(conductableError('INVALID', `template.roles[${i}].defaultParticipantId must be a non-empty string`))
    }
    if (item['runtimeDefaults'] !== undefined) {
      if (!isPlainRecord(item['runtimeDefaults'])) {
        return fail(conductableError('INVALID', `template.roles[${i}].runtimeDefaults must be an object`))
      }
      const rk = checkAllowedKeys(item['runtimeDefaults'], ['providerInstanceId', 'workspaceRef'], `template.roles[${i}].runtimeDefaults`)
      if (!rk.ok) return rk
      if (item['runtimeDefaults']['providerInstanceId'] !== undefined && !isNonEmptyStr(item['runtimeDefaults']['providerInstanceId'])) {
        return fail(conductableError('INVALID', `template.roles[${i}].runtimeDefaults.providerInstanceId must be a non-empty string`))
      }
      if (item['runtimeDefaults']['workspaceRef'] !== undefined && !isNonEmptyStr(item['runtimeDefaults']['workspaceRef'])) {
        return fail(conductableError('INVALID', `template.roles[${i}].runtimeDefaults.workspaceRef must be a non-empty string`))
      }
    }
  }
  return ok(roleKeys)
}

function validateRelations(
  memberships: unknown[],
  managementEdges: unknown[],
  reportRoutes: unknown[],
  roleKeys: ReadonlySet<string>,
): ResultV1<void> {
  for (const [i, item] of memberships.entries()) {
    if (!isPlainRecord(item)) return fail(conductableError('INVALID', `template.memberships[${i}] must be an object`))
    const k = checkAllowedKeys(item, ['roleKey', 'scopeId'], `template.memberships[${i}]`)
    if (!k.ok) return k
    if (typeof item['roleKey'] !== 'string' || !roleKeys.has(item['roleKey']) || !isNonEmptyStr(item['scopeId'])) {
      return fail(conductableError('INVALID', `template.memberships[${i}] references unknown roleKey or invalid scopeId`))
    }
  }
  for (const [i, item] of managementEdges.entries()) {
    if (!isPlainRecord(item)) return fail(conductableError('INVALID', `template.managementEdges[${i}] must be an object`))
    const k = checkAllowedKeys(item, ['memberRoleKey', 'managerRoleKey', 'scopeId'], `template.managementEdges[${i}]`)
    if (!k.ok) return k
    if (
      typeof item['memberRoleKey'] !== 'string' ||
      !roleKeys.has(item['memberRoleKey']) ||
      typeof item['managerRoleKey'] !== 'string' ||
      !roleKeys.has(item['managerRoleKey']) ||
      !isNonEmptyStr(item['scopeId'])
    ) {
      return fail(conductableError('INVALID', `template.managementEdges[${i}] references unknown roleKey or invalid scopeId`))
    }
  }
  for (const [i, item] of reportRoutes.entries()) {
    if (!isPlainRecord(item)) return fail(conductableError('INVALID', `template.reportRoutes[${i}] must be an object`))
    const k = checkAllowedKeys(
      item,
      ['fromRoleKey', 'toRoleKey', 'scopeId', 'eventCategory', 'priority', 'mandatoryHumanReview'],
      `template.reportRoutes[${i}]`,
    )
    if (!k.ok) return k
    if (
      typeof item['fromRoleKey'] !== 'string' ||
      !roleKeys.has(item['fromRoleKey']) ||
      typeof item['toRoleKey'] !== 'string' ||
      !roleKeys.has(item['toRoleKey']) ||
      !isNonEmptyStr(item['scopeId'])
    ) {
      return fail(conductableError('INVALID', `template.reportRoutes[${i}] references unknown roleKey or invalid scopeId`))
    }
    if (item['eventCategory'] !== undefined && !isNonEmptyStr(item['eventCategory'])) {
      return fail(conductableError('INVALID', `template.reportRoutes[${i}].eventCategory must be a non-empty string`))
    }
    if (item['priority'] !== undefined && (typeof item['priority'] !== 'number' || !Number.isSafeInteger(item['priority']))) {
      return fail(conductableError('INVALID', `template.reportRoutes[${i}].priority must be an integer`))
    }
    if (item['mandatoryHumanReview'] !== undefined && typeof item['mandatoryHumanReview'] !== 'boolean') {
      return fail(conductableError('INVALID', `template.reportRoutes[${i}].mandatoryHumanReview must be a boolean`))
    }
  }
  return ok(undefined)
}

function validateGrantsAndPolicies(
  grants: unknown[],
  policyRefs: unknown,
  roleKeys: ReadonlySet<string>,
): ResultV1<void> {
  for (const [i, item] of grants.entries()) {
    if (!isPlainRecord(item)) return fail(conductableError('INVALID', `template.grants[${i}] must be an object`))
    const k = checkAllowedKeys(item, ['roleKey', 'capability', 'scopeId', 'resourceRef', 'effect', 'expiresAt'], `template.grants[${i}]`)
    if (!k.ok) return k
    if (typeof item['roleKey'] !== 'string' || !roleKeys.has(item['roleKey']) || !isNonEmptyStr(item['capability']) || !isNonEmptyStr(item['scopeId'])) {
      return fail(conductableError('INVALID', `template.grants[${i}] requires known roleKey, capability, and scopeId`))
    }
    if (item['resourceRef'] !== undefined && !isNonEmptyStr(item['resourceRef'])) {
      return fail(conductableError('INVALID', `template.grants[${i}].resourceRef must be a non-empty string`))
    }
    if (item['effect'] !== undefined && item['effect'] !== 'allow' && item['effect'] !== 'deny') {
      return fail(conductableError('INVALID', `template.grants[${i}].effect must be 'allow' or 'deny'`))
    }
    if (item['expiresAt'] !== undefined && !isIsoTimestamp(item['expiresAt'])) {
      return fail(conductableError('INVALID', `template.grants[${i}].expiresAt must be a valid ISO-8601 timestamp`))
    }
  }
  if (policyRefs !== undefined) {
    if (!isPlainRecord(policyRefs)) {
      return fail(conductableError('INVALID', 'template.policyRefs must be an object'))
    }
    const pk = checkAllowedKeys(
      policyRefs,
      ['authorityPolicyIds', 'escalationPolicyId', 'wakeupPolicyId', 'endpointPolicyId'],
      'template.policyRefs',
    )
    if (!pk.ok) return pk
    const authIds = policyRefs['authorityPolicyIds']
    if (authIds !== undefined && (!Array.isArray(authIds) || !authIds.every(isNonEmptyStr))) {
      return fail(conductableError('INVALID', 'template.policyRefs.authorityPolicyIds must be an array of non-empty strings'))
    }
    for (const refKey of ['escalationPolicyId', 'wakeupPolicyId', 'endpointPolicyId'] as const) {
      const rv = policyRefs[refKey]
      if (rv !== undefined && !isNonEmptyStr(rv)) {
        return fail(conductableError('INVALID', `template.policyRefs.${refKey} must be a non-empty string`))
      }
    }
  }
  return ok(undefined)
}

/**
 * Strictly validates an untrusted `OrganizationTemplateV1` document and returns an
 * independent plain-data snapshot (browser-safe, never throws).
 */
export function validateOrganizationTemplate(value: unknown): ResultV1<OrganizationTemplateV1> {
  let cloned: ResultV1<unknown>
  try {
    cloned = cloneStrictJson(value, 'template', 0, new Set<object>())
  } catch {
    return fail(conductableError('INVALID', 'template could not be read as plain JSON data'))
  }
  if (!cloned.ok) return cloned
  if (!isPlainRecord(cloned.value)) {
    return fail(conductableError('INVALID', 'template must be a plain object'))
  }
  const snap = cloned.value
  const topKeys = checkAllowedKeys(
    snap,
    ['id', 'revision', 'name', 'description', 'scopes', 'roles', 'memberships', 'managementEdges', 'reportRoutes', 'grants', 'policyRefs'],
    'template',
  )
  if (!topKeys.ok) return topKeys
  if (typeof snap['id'] !== 'string' || !TEMPLATE_ID_RE.test(snap['id'])) {
    return fail(conductableError('INVALID', 'template.id must match /^[a-z0-9][a-z0-9._-]{0,63}$/'))
  }
  const rev = snap['revision']
  if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev <= 0) {
    return fail(conductableError('INVALID', 'template.revision must be a positive integer'))
  }
  if (!isNonEmptyStr(snap['name']) || !isNonEmptyStr(snap['description'])) {
    return fail(conductableError('INVALID', 'template.name and template.description must be non-empty strings'))
  }
  for (const arrKey of ['scopes', 'roles', 'memberships', 'managementEdges', 'reportRoutes', 'grants'] as const) {
    if (!Array.isArray(snap[arrKey])) {
      return fail(conductableError('INVALID', `template.${arrKey} must be an array`))
    }
  }
  const scopesRes = validateScopes(snap['scopes'] as unknown[])
  if (!scopesRes.ok) return scopesRes
  const rolesRes = validateRoles(snap['roles'] as unknown[])
  if (!rolesRes.ok) return rolesRes
  const relRes = validateRelations(
    snap['memberships'] as unknown[],
    snap['managementEdges'] as unknown[],
    snap['reportRoutes'] as unknown[],
    rolesRes.value,
  )
  if (!relRes.ok) return relRes
  const gpRes = validateGrantsAndPolicies(snap['grants'] as unknown[], snap['policyRefs'], rolesRes.value)
  if (!gpRes.ok) return gpRes
  return ok(snap as unknown as OrganizationTemplateV1)
}
