/**
 * Shared strict validation primitives for `@conductable/api-v1/coordination` (R04 tasks & R05 decisions).
 *
 * Reused across coordination contract slices so tasks and decisions share one validator module:
 * branded ID checks, RFC 3339 timestamps, strict-key objects, well-formed Unicode text, and safe ints.
 * Browser-safe: zero Node built-ins.
 */
import {
  conductableError,
  fail,
  isIsoTimestamp,
  isNonEmptyString,
  ok,
  validateStrictObject,
  type IsoTimestamp,
  type ResultV1,
} from '../common/index.js'

/** Returns true when `value` is a string with no lone UTF-16 surrogates and no NUL bytes. */
export function isWellFormedUnicodeString(value: unknown): value is string {
  if (typeof value !== 'string') return false
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code === 0) return false
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) return false
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false
    }
  }
  return true
}

/** Validates that `value` is a plain object containing only keys in `allowedKeys`. */
export function validateStrictKeys(
  value: unknown,
  allowedKeys: readonly string[],
  label: string,
): ResultV1<Readonly<Record<string, unknown>>> {
  return validateStrictObject(value, allowedKeys, label)
}

/** Validates a non-empty, well-formed Unicode string suitable for branded coordination IDs. */
export function validateBrandedId<T extends string = string>(value: unknown, label: string): ResultV1<T> {
  if (!isNonEmptyString(value) || !isWellFormedUnicodeString(value)) {
    return fail(conductableError('INVALID', `${label} must be a non-empty well-formed Unicode string`))
  }
  return ok(value as T)
}

/** Validates non-empty, well-formed Unicode text (rejects empty/whitespace, NUL bytes, and lone surrogates). */
export function validateUnicodeText(value: unknown, label: string): ResultV1<string> {
  if (!isNonEmptyString(value) || !isWellFormedUnicodeString(value)) {
    return fail(conductableError('INVALID', `${label} must be non-empty well-formed Unicode text`))
  }
  return ok(value)
}

/** Validates an RFC 3339 timestamp with in-range calendar and clock fields. */
export function validateRfc3339Timestamp(value: unknown, label: string): ResultV1<IsoTimestamp> {
  if (!isIsoTimestamp(value)) {
    return fail(conductableError('INVALID', `${label} must be a valid RFC 3339 timestamp`))
  }
  return ok(value)
}

/** Validates a positive safe integer (`>= 1`). */
export function validatePositiveSafeInt(value: unknown, label: string): ResultV1<number> {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    return fail(conductableError('INVALID', `${label} must be a positive safe integer`))
  }
  return ok(value)
}

/** Validates a non-negative safe integer (`>= 0`). */
export function validateNonNegativeSafeInt(value: unknown, label: string): ResultV1<number> {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return fail(conductableError('INVALID', `${label} must be a non-negative safe integer`))
  }
  return ok(value)
}
