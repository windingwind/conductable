/**
 * Stable v1 error codes and plain-object error DTO helpers (spec p.16).
 * Errors are plain JSON-serializable records rather than class instances so clients never depend
 * on implementation class identity or error text.
 */

/** Exhaustive list of stable v1 error codes; `detail` may grow, codes stay fixed within v1. */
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

/** Union of all stable v1 error codes. */
export type ConductableErrorCode = (typeof ERROR_CODES)[number]

/** Structured, JSON-serializable error payload returned in receipts and rejected calls. */
export interface ConductableErrorV1 {
  /** Stable machine-readable error code. */
  readonly code: ConductableErrorCode
  /** Human-readable diagnostic message; clients must not branch on this text. */
  readonly message: string
  /** Optional structured context; keys may be added without breaking v1. */
  readonly detail?: Readonly<Record<string, unknown>>
}

/** Returns true when `value` is a recognized v1 error code. */
export function isConductableErrorCode(value: unknown): value is ConductableErrorCode {
  return typeof value === 'string' && (ERROR_CODES as readonly string[]).includes(value)
}

/** Returns true when `value` matches the `ConductableErrorV1` shape. */
export function isConductableErrorV1(value: unknown): value is ConductableErrorV1 {
  if (typeof value !== 'object' || value === null) return false
  const rec = value as Record<string, unknown>
  if (!isConductableErrorCode(rec['code']) || typeof rec['message'] !== 'string') return false
  const detail = rec['detail']
  if (detail === undefined) return true
  return typeof detail === 'object' && detail !== null && !Array.isArray(detail)
}

/** Constructs a plain `ConductableErrorV1` object, omitting `detail` when undefined. */
export function conductableError(
  code: ConductableErrorCode,
  message: string,
  detail?: Readonly<Record<string, unknown>>,
): ConductableErrorV1 {
  return detail !== undefined ? { code, message, detail } : { code, message }
}
