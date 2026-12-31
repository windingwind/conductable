import { describe, expect, it } from 'vitest'
import {
  COMMAND_RECEIPT_STATUSES,
  CONDUCTABLE_API_MAJOR,
  ERROR_CODES,
  asCursor,
  asRequestId,
  asRevision,
  conductableError,
  isCommandReceiptStatus,
  isConductableErrorCode,
  isConductableErrorV1,
  isIsoTimestamp,
  isRevision,
  satisfiesApiRange,
  validatePageQuery,
  validateStrictObject,
} from './index.js'

describe('api-v1 common error codes', () => {
  it('keeps the stable v1 error code set and API major from the spec', () => {
    expect(CONDUCTABLE_API_MAJOR).toBe(1)
    expect([...ERROR_CODES]).toEqual([
      'INVALID', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'UNSUPPORTED', 'UNAVAILABLE', 'EXPIRED', 'IN_DOUBT',
    ])
  })

  it('rejects unknown codes and validates ConductableErrorV1 payloads', () => {
    expect(isConductableErrorCode('IN_DOUBT')).toBe(true)
    expect(isConductableErrorCode('TIMEOUT')).toBe(false)
    expect(isConductableErrorV1(conductableError('CONFLICT', 'dup', { key: 'a' }))).toBe(true)
    expect(isConductableErrorV1({ code: 'TIMEOUT', message: 'bad' })).toBe(false)
  })

  it('constructs structured ConductableErrorV1 values', () => {
    expect(conductableError('CONFLICT', 'duplicate key', { key: 'a' })).toEqual({
      code: 'CONFLICT',
      message: 'duplicate key',
      detail: { key: 'a' },
    })
    const bare = conductableError('NOT_FOUND', 'missing')
    expect(bare).toEqual({ code: 'NOT_FOUND', message: 'missing' })
    expect('detail' in bare).toBe(false)
  })
})

describe('api-v1 common primitives', () => {
  it('brands non-empty RequestId and Cursor values and rejects empty strings', () => {
    expect(asRequestId('req-1')).toBe('req-1')
    expect(asCursor('cur-1')).toBe('cur-1')
    expect(() => asRequestId('')).toThrow(RangeError)
    expect(() => asRequestId('   ')).toThrow(RangeError)
    expect(() => asCursor('')).toThrow(RangeError)
  })

  it('validates non-negative integer revisions', () => {
    expect(asRevision(0)).toBe(0)
    expect(asRevision(42)).toBe(42)
    expect(isRevision(0)).toBe(true)
    expect(isRevision(-1)).toBe(false)
    expect(isRevision(1.5)).toBe(false)
    expect(() => asRevision(-1)).toThrow(RangeError)
  })

  it('validates ISO-8601 timestamps', () => {
    expect(isIsoTimestamp('2026-12-31T12:00:00.000Z')).toBe(true)
    expect(isIsoTimestamp('not-a-date')).toBe(false)
    expect(isIsoTimestamp(12345)).toBe(false)
  })

  it('recognizes CommandReceiptStatus values', () => {
    expect([...COMMAND_RECEIPT_STATUSES]).toEqual(['accepted', 'rejected', 'in-doubt'])
    expect(isCommandReceiptStatus('accepted')).toBe(true)
    expect(isCommandReceiptStatus('in-doubt')).toBe(true)
    expect(isCommandReceiptStatus('completed')).toBe(false)
  })

  it('strictly validates objects and rejects unknown keys on requests', () => {
    expect(validateStrictObject({ limit: 10 }, ['limit', 'cursor']).ok).toBe(true)
    const bad = validateStrictObject({ limit: 10, extra: true }, ['limit', 'cursor'])
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.error.code).toBe('INVALID')
  })

  it('validates PageQueryV1 strictly', () => {
    expect(validatePageQuery({}).ok).toBe(true)
    expect(validatePageQuery({ limit: 25, cursor: 'abc' }).ok).toBe(true)
    expect(validatePageQuery({ limit: 0 }).ok).toBe(false)
    expect(validatePageQuery({ limit: 1.5 }).ok).toBe(false)
    expect(validatePageQuery({ cursor: '' }).ok).toBe(false)
    expect(validatePageQuery({ unknownField: 1 }).ok).toBe(false)
  })

  it('evaluates v1 semver apiRange compatibility', () => {
    expect(satisfiesApiRange('1.0.0', '^1.0.0')).toBe(true)
    expect(satisfiesApiRange('1.3.2', '^1.0.0')).toBe(true)
    expect(satisfiesApiRange('1.0.0', '^1.2.0')).toBe(false)
    expect(satisfiesApiRange('2.0.0', '^1.0.0')).toBe(false)
    expect(satisfiesApiRange('1.1.0', '>=1.0.0 <2.0.0')).toBe(true)
    expect(satisfiesApiRange('1.0.0', '1.0.0')).toBe(true)
    expect(satisfiesApiRange('1.0.0', 'invalid')).toBe(false)
  })
})
