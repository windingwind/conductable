/**
 * Uniform outcome of every public bound-client call (ADR-0007 §10, directive §8).
 * Expected failures are values, not rejections, so browser and IPC consumers handle them without
 * relying on exception identity. Plugin SPIs (providers, transports, resolvers) may instead reject
 * with a `ConductableErrorV1`; the hosting service maps that into a `ResultV1` with `toConductableError`.
 */
import { conductableError, isConductableErrorCode, type ConductableErrorV1 } from './errors.js'

/** Success with `value`, or an expected failure carrying a structured `ConductableErrorV1`. */
export type ResultV1<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ConductableErrorV1 }

/** Constructs a successful `ResultV1`. */
export function ok<T>(value: T): ResultV1<T> {
  return { ok: true, value }
}

/** Constructs a failed `ResultV1` carrying a `ConductableErrorV1`. */
export function fail<T = never>(error: ConductableErrorV1): ResultV1<T> {
  return { ok: false, error }
}

const DTO_KEYS: ReadonlySet<string> = new Set(['code', 'message', 'detail'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Maps any thrown value to a boundary-safe `ConductableErrorV1`.
 * Only a plain v1 error DTO (plain object, exactly `code` / `message` / optional plain `detail`)
 * is kept, and it is copied. Everything else, including `Error` instances or RPC errors that carry a
 * recognized `code`, becomes `UNAVAILABLE` with a fixed message, so foreign text never crosses the boundary.
 */
export function toConductableError(thrown: unknown): ConductableErrorV1 {
  if (!isPlainObject(thrown) || Object.keys(thrown).some(k => !DTO_KEYS.has(k))) return FALLBACK_ERROR
  const { code, message, detail } = thrown
  if (!isConductableErrorCode(code) || typeof message !== 'string') return FALLBACK_ERROR
  if (detail === undefined) return conductableError(code, message)
  return isPlainObject(detail) ? conductableError(code, message, { ...detail }) : FALLBACK_ERROR
}

const FALLBACK_ERROR: ConductableErrorV1 = Object.freeze(conductableError('UNAVAILABLE', 'internal error'))
