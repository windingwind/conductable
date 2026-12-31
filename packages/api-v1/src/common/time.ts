/**
 * Public timestamp format: ISO-8601 / RFC 3339 strings in every v1 DTO (ADR-0007 §10).
 * Validation checks calendar ranges itself because `Date.parse` silently rolls invalid days
 * (e.g. 02-30) over into the next month on some engines.
 */
import type { Brand } from './primitives.js'

/** ISO-8601 / RFC 3339 timestamp string with an explicit `Z` or `±hh:mm` offset (UTC recommended). */
export type IsoTimestamp = Brand<string, 'IsoTimestamp'>

const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

function inRange(value: string | undefined, min: number, max: number): boolean {
  if (value === undefined) return true
  const n = Number(value)
  return n >= min && n <= max
}

/** Returns true when `value` is an RFC 3339 timestamp with in-range calendar and clock fields. */
export function isIsoTimestamp(value: unknown): value is IsoTimestamp {
  if (typeof value !== 'string') return false
  const m = ISO_TIMESTAMP_RE.exec(value)
  if (!m) return false
  const [, year, month, day, hour, minute, second, offH, offM] = m
  const y = Number(year)
  const mo = Number(month)
  return (
    inRange(month, 1, 12) &&
    inRange(day, 1, daysInMonth(y, mo)) &&
    inRange(hour, 0, 23) &&
    inRange(minute, 0, 59) &&
    inRange(second, 0, 59) &&
    inRange(offH, 0, 23) &&
    inRange(offM, 0, 59)
  )
}

/** Brands a valid RFC 3339 string as `IsoTimestamp`; throws `RangeError` (without echoing the value) otherwise. */
export function asIsoTimestamp(value: string): IsoTimestamp {
  if (!isIsoTimestamp(value)) throw new RangeError('IsoTimestamp must be an RFC 3339 timestamp')
  return value
}

/** Formats epoch milliseconds as a UTC `IsoTimestamp`; throws `RangeError` for non-finite or out-of-range input. */
export function toIsoTimestamp(epochMs: number): IsoTimestamp {
  const date = new Date(epochMs)
  if (Number.isNaN(date.getTime())) throw new RangeError('epochMs must be a representable time value')
  return date.toISOString() as IsoTimestamp
}

/** Returns the current wall-clock time formatted as an `IsoTimestamp`. */
export function nowIsoTimestamp(): IsoTimestamp {
  return new Date().toISOString() as IsoTimestamp
}
