import { describe, expect, it } from 'vitest'
import { validateJsonValue } from './validation.js'

// Builds an array with holes (lint forbids sparse literals and `new Array(n)`).
function sparse(length: number, values: Readonly<Record<number, unknown>> = {}): unknown[] {
  const out: unknown[] = []
  out.length = length
  for (const [index, value] of Object.entries(values)) out[Number(index)] = value
  return out
}

describe('validateJsonValue digestibility', () => {
  it('rejects lone surrogates in string values and keys without echoing them', () => {
    for (const value of ['\uD800', { a: 'x\uDC00' }, { ['k\uD800']: 1 }, ['ok', '\uDBFF']]) {
      const result = validateJsonValue(value)
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error.code).toBe('INVALID')
        expect(result.error.message).not.toMatch(/[\uD800-\uDFFF]/)
      }
    }
    expect(validateJsonValue({ emoji: '🚀' }).ok).toBe(true)
  })

  it('rejects array holes', () => {
    expect(validateJsonValue(sparse(3, { 0: 1, 2: 3 })).ok).toBe(false)
  })
})
