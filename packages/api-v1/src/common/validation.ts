/**
 * Zero-dependency strict request validation, JSON value guards, and tolerant enum readers (ADR-0004 §4).
 * Kept dependency-free so `@conductable/api-v1` preserves its zero-runtime-dependency boundary.
 */
import { conductableError } from './errors.js'
import { isNonEmptyString, isWellFormedUnicode, type Cursor, type PageQueryV1 } from './primitives.js'
import { fail, ok, type ResultV1 } from './result.js'

/** Validation outcome returned by v1 request validators; the same shape as every `ResultV1`. */
export type ValidationResult<T> = ResultV1<T>

/** JSON primitive scalar value. */
export type JsonPrimitive = string | number | boolean | null

/** Recursive JSON-serializable value. */
export type JsonValue = JsonPrimitive | JsonObject | JsonArray

/** Plain JSON-serializable object map. */
export type JsonObject = { readonly [key: string]: JsonValue }

/** JSON-serializable array. */
export type JsonArray = readonly JsonValue[]

/** Returns true when `value` is a non-null plain object (`Object.prototype` or `null` prototype). */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Strictly validates that `value` is a plain object containing only own keys in `allowedKeys`.
 * Copies own enumerable fields into a null-prototype record so inherited properties are never read.
 */
export function validateStrictObject(
  value: unknown,
  allowedKeys: readonly string[],
  label = 'input',
): ValidationResult<Record<string, unknown>> {
  if (!isPlainRecord(value)) {
    return fail(conductableError('INVALID', `${label} must be a plain object`))
  }
  const allowed = new Set(allowedKeys)
  const ownKeys = Object.keys(value)
  const unknownKeys = ownKeys.filter(k => !allowed.has(k))
  if (unknownKeys.length > 0) {
    return fail(
      conductableError('INVALID', `${label} contains unknown field(s): ${unknownKeys.join(', ')}`, {
        unknownKeys,
      }),
    )
  }
  const copy = Object.create(null) as Record<string, unknown>
  for (const key of ownKeys) copy[key] = value[key]
  return ok(copy)
}

/** Reads an enum string from a response/event DTO, mapping unrecognized values to `'unknown'`. */
export function readEnumOrUnknown<T extends string>(
  value: unknown,
  known: readonly T[],
): T | 'unknown' {
  if (typeof value === 'string' && (known as readonly string[]).includes(value)) {
    return value as T
  }
  return 'unknown'
}

/** Strictly validates that `value` is a finite, acyclic JSON value (no bigint/function/symbol/cycles). */
export function validateJsonValue(
  value: unknown,
  label = 'value',
  ancestors: Set<object> = new Set(),
): ValidationResult<JsonValue> {
  if (value === null || typeof value === 'boolean') return ok(value)
  if (typeof value === 'string') {
    // Lone surrogates have no lossless UTF-8 form, so they would fail payload digesting after validation.
    return isWellFormedUnicode(value)
      ? ok(value)
      : fail(conductableError('INVALID', `${label} must be well-formed Unicode`))
  }
  if (typeof value === 'number') {
    return Number.isFinite(value)
      ? ok(value)
      : fail(conductableError('INVALID', `${label} must be a finite JSON number`))
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) return fail(conductableError('INVALID', `${label} contains a circular reference`))
    ancestors.add(value)
    try {
      const out: JsonValue[] = []
      for (let i = 0; i < value.length; i++) {
        if (!Object.hasOwn(value, i)) return fail(conductableError('INVALID', `${label}[${i}] must not be a hole`))
        const elem = validateJsonValue(value[i], `${label}[${i}]`, ancestors)
        if (!elem.ok) return elem
        out.push(elem.value)
      }
      return ok(out)
    } finally {
      ancestors.delete(value)
    }
  }
  if (!isPlainRecord(value)) {
    return fail(conductableError('INVALID', `${label} must be a JSON-serializable value`))
  }
  return validateJsonObject(value, label, ancestors)
}

/** Strictly validates that `value` is a plain, acyclic JSON object. */
export function validateJsonObject(
  value: unknown,
  label = 'object',
  ancestors: Set<object> = new Set(),
): ValidationResult<JsonObject> {
  if (!isPlainRecord(value)) {
    return fail(conductableError('INVALID', `${label} must be a plain JSON object`))
  }
  if (ancestors.has(value)) {
    return fail(conductableError('INVALID', `${label} contains a circular reference`))
  }
  ancestors.add(value)
  try {
    const out = Object.create(null) as Record<string, JsonValue>
    for (const key of Object.keys(value)) {
      if (!isWellFormedUnicode(key)) return fail(conductableError('INVALID', `${label} keys must be well-formed Unicode`))
      const member = validateJsonValue(value[key], `${label}.${key}`, ancestors)
      if (!member.ok) return member
      out[key] = member.value
    }
    return ok(out)
  } finally {
    ancestors.delete(value)
  }
}

/** Strictly validates a `PageQueryV1` request object. */
export function validatePageQuery(
  value: unknown,
  label = 'PageQueryV1',
): ValidationResult<PageQueryV1> {
  const obj = validateStrictObject(value, ['limit', 'cursor'], label)
  if (!obj.ok) return obj
  const out: { limit?: number; cursor?: Cursor } = {}
  const limit = obj.value['limit']
  if (limit !== undefined) {
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1) {
      return fail(conductableError('INVALID', `${label}.limit must be a positive integer`))
    }
    out.limit = limit
  }
  const cursor = obj.value['cursor']
  if (cursor !== undefined) {
    if (!isNonEmptyString(cursor)) {
      return fail(conductableError('INVALID', `${label}.cursor must be a non-empty string`))
    }
    out.cursor = cursor as Cursor
  }
  return ok(out)
}
