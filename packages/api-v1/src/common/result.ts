/**
 * Uniform outcome of every public bound-client call (ADR-0007 §10, directive §8).
 * Expected failures are values, not rejections, so browser and IPC consumers handle them without
 * relying on exception identity. Plugin SPIs (providers, transports, resolvers) may instead reject
 * with a `ConductableErrorV1`; the hosting service maps that into a `ResultV1` with `toConductableError`.
 */
import { conductableError, isConductableErrorV1, type ConductableErrorV1 } from './errors.js'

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

/**
 * Maps any thrown value to a boundary-safe `ConductableErrorV1`.
 * A `ConductableErrorV1` passes through unchanged; anything else (raw SQLite, RPC or `Error` values)
 * becomes `UNAVAILABLE` with a fixed message, so foreign error text and secrets never cross the boundary.
 */
export function toConductableError(thrown: unknown): ConductableErrorV1 {
  if (isConductableErrorV1(thrown)) return thrown
  return conductableError('UNAVAILABLE', 'internal error')
}
