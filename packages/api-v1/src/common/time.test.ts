import { describe, expect, it } from 'vitest'
import { asIsoTimestamp, isIsoTimestamp, nowIsoTimestamp, toIsoTimestamp } from './time.js'

describe('IsoTimestamp', () => {
  it('accepts RFC 3339 timestamps with Z or numeric offsets and fractional seconds', () => {
    for (const value of ['2026-12-31T23:59:59Z', '2026-12-31T23:59:59.123456789Z', '2024-02-29T00:00:00+05:30', '2026-01-01T00:00:00-12:00']) {
      expect(isIsoTimestamp(value)).toBe(true)
    }
  })

  it('rejects out-of-range calendar and clock fields that Date.parse may roll over', () => {
    for (const value of ['2026-02-29T00:00:00Z', '2026-02-30T00:00:00Z', '2026-13-01T00:00:00Z', '2026-04-31T00:00:00Z', '2026-01-01T24:00:00Z', '2026-01-01T00:60:00Z', '2026-01-01T00:00:60Z', '2026-01-01T00:00:00+24:00']) {
      expect(isIsoTimestamp(value)).toBe(false)
    }
  })

  it('rejects missing offsets, date-only strings and non-strings', () => {
    for (const value of ['2026-01-01T00:00:00', '2026-01-01', 'not-a-date', 1_700_000_000_000, null]) {
      expect(isIsoTimestamp(value)).toBe(false)
    }
  })

  it('asIsoTimestamp brands valid input and throws RangeError without echoing invalid input', () => {
    expect(asIsoTimestamp('2026-12-31T12:00:00Z')).toBe('2026-12-31T12:00:00Z')
    expect(() => asIsoTimestamp('SENTINEL_SECRET_VALUE_999')).toThrow(RangeError)
    expect(() => asIsoTimestamp('SENTINEL_SECRET_VALUE_999')).not.toThrow(/SENTINEL/)
  })

  it('toIsoTimestamp converts epoch milliseconds to UTC and rejects non-finite input', () => {
    expect(toIsoTimestamp(0)).toBe('1970-01-01T00:00:00.000Z')
    expect(isIsoTimestamp(toIsoTimestamp(Date.UTC(2026, 11, 31)))).toBe(true)
    expect(() => toIsoTimestamp(Number.NaN)).toThrow(RangeError)
  })

  it('applies the Gregorian leap rule to every four-digit year including 0000', () => {
    expect(isIsoTimestamp('0000-02-29T00:00:00Z')).toBe(true)
    expect(isIsoTimestamp('2000-02-29T00:00:00Z')).toBe(true)
    expect(isIsoTimestamp('1900-02-29T00:00:00Z')).toBe(false)
    expect(isIsoTimestamp('0100-02-29T00:00:00Z')).toBe(false)
  })

  it('toIsoTimestamp emits only four-digit years and rejects times outside 0000-9999', () => {
    expect(toIsoTimestamp(Date.UTC(9999, 11, 31, 23, 59, 59, 999))).toBe('9999-12-31T23:59:59.999Z')
    expect(isIsoTimestamp(toIsoTimestamp(-62167219200000))).toBe(true)
    expect(() => toIsoTimestamp(Date.UTC(10000, 0, 1))).toThrow(RangeError)
    expect(() => toIsoTimestamp(-62167219200001)).toThrow(RangeError)
  })

  it('nowIsoTimestamp returns a valid timestamp', () => {
    expect(isIsoTimestamp(nowIsoTimestamp())).toBe(true)
  })
})
