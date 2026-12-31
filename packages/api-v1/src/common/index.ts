/**
 * Shared v1 contract primitives. Only semantics that are actually reused across services belong
 * here (schema, error, id, lifecycle). Do not add base classes or a generic dispatcher (spec p.17).
 */

/** Semantic version of the public API contract implemented by this package build. */
export const CONDUCTABLE_API_MAJOR = 1 as const

/**
 * Stable error codes (spec p.16). Codes are part of the public contract; `detail` may grow.
 * Clients must not depend on error text or implementation class identity.
 */
export const ERROR_CODES = [
  'INVALID',
  'NOT_FOUND',
  'FORBIDDEN',
  'CONFLICT',
  'UNSUPPORTED',
  'UNAVAILABLE',
  'EXPIRED',
  'IN_DOUBT',
] as const

export type ConductableErrorCode = (typeof ERROR_CODES)[number]

export interface ConductableErrorV1 {
  readonly code: ConductableErrorCode
  readonly message: string
  readonly detail?: Readonly<Record<string, unknown>>
}

export function isConductableErrorCode(value: unknown): value is ConductableErrorCode {
  return typeof value === 'string' && (ERROR_CODES as readonly string[]).includes(value)
}

/** Returned by every registration / subscription; disposal is idempotent. */
export type Disposer = () => void
