/**
 * Maps whatever an SPI or internal layer threw into a boundary-safe `ConductableErrorV1`
 * (directive §8, ADR-0007 §10: no raw SQLite/RPC errors or secrets across the boundary).
 * Only a plain v1 error DTO whose `detail` is plain JSON all the way down survives, as a copy.
 */
import { conductableError, isConductableErrorCode, type ConductableErrorV1 } from './errors.js'
import { isPlainRecord, validateJsonObject } from './validation.js'

const DTO_KEYS: ReadonlySet<string> = new Set(['code', 'message', 'detail'])

const FALLBACK_ERROR: ConductableErrorV1 = Object.freeze(conductableError('UNAVAILABLE', 'internal error'))

/**
 * Returns a copy of `thrown` when it is a plain object with exactly `code` / `message` / optional
 * `detail`, a recognized code, a string message and a `detail` that is plain, acyclic JSON at every
 * depth. Anything else (Error instances, RPC errors carrying a recognized code, nested class
 * instances, cycles, bigint or other non-JSON values) becomes the fixed `UNAVAILABLE` fallback.
 */
export function toConductableError(thrown: unknown): ConductableErrorV1 {
  if (!isPlainRecord(thrown) || Object.keys(thrown).some(k => !DTO_KEYS.has(k))) return FALLBACK_ERROR
  const { code, message, detail } = thrown
  if (!isConductableErrorCode(code) || typeof message !== 'string') return FALLBACK_ERROR
  if (detail === undefined) return conductableError(code, message)
  const json = validateJsonObject(detail, 'detail')
  return json.ok ? conductableError(code, message, { ...json.value }) : FALLBACK_ERROR
}
