import { describe, expect, it } from 'vitest'
import { ERROR_CODES, isConductableErrorCode } from './index.js'

describe('api-v1 common error codes', () => {
  it('keeps the stable v1 error code set from the spec', () => {
    expect([...ERROR_CODES]).toEqual([
      'INVALID', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'UNSUPPORTED', 'UNAVAILABLE', 'EXPIRED', 'IN_DOUBT',
    ])
  })
  it('rejects unknown codes', () => {
    expect(isConductableErrorCode('IN_DOUBT')).toBe(true)
    expect(isConductableErrorCode('TIMEOUT')).toBe(false)
  })
})
