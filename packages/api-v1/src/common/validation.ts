/**
 * Zero-dependency strict request validation and tolerant response/event enum readers (ADR-0004 §4).
 * Kept dependency-free so `@conductable/api-v1` preserves its zero-runtime-dependency boundary.
 */
import { conductableError, type ConductableErrorV1 } from './errors.js'
import { isNonEmptyString, type Cursor, type PageQueryV1 } from './primitives.js'

/** Discriminated validation outcome returned by v1 request validators. */
export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ConductableErrorV1 }

/** Constructs a successful `ValidationResult`. */
export function ok<T>(value: T): ValidationResult<T> {
  return { ok: true, value }
}

/** Constructs a failed `ValidationResult` carrying a `ConductableErrorV1`. */
export function fail<T = never>(error: ConductableErrorV1): ValidationResult<T> {
  return { ok: false, error }
}

/** Returns true when `value` is a non-null, non-array plain object. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Strictly validates that `value` is a plain object containing only keys in `allowedKeys`. */
export function validateStrictObject(
  value: unknown,
  allowedKeys: readonly string[],
  label = 'input',
): ValidationResult<Record<string, unknown>> {
  if (!isPlainRecord(value)) {
    return fail(conductableError('INVALID', `${label} must be a plain object`))
  }
  const allowed = new Set(allowedKeys)
  const unknownKeys = Object.keys(value).filter(k => !allowed.has(k))
  if (unknownKeys.length > 0) {
    return fail(
      conductableError('INVALID', `${label} contains unknown field(s): ${unknownKeys.join(', ')}`, {
        unknownKeys,
      }),
    )
  }
  return ok(value)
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
