import { describe, expect, it } from 'vitest'
import { conductableError } from './errors.js'
import { toConductableError } from './boundary-error.js'
import { fail, ok } from './result.js'
import { isWellFormedUnicode } from './primitives.js'

describe('ResultV1', () => {
  it('constructs success and failure results', () => {
    expect(ok(3)).toEqual({ ok: true, value: 3 })
    expect(fail(conductableError('FORBIDDEN', 'no'))).toEqual({ ok: false, error: { code: 'FORBIDDEN', message: 'no' } })
  })

  it('copies plain v1 error DTOs and masks foreign errors without leaking their text', () => {
    const known = conductableError('NOT_FOUND', 'missing', { id: 'x' })
    expect(toConductableError(known)).toEqual(known)
    expect(toConductableError(JSON.parse(JSON.stringify(known)))).toEqual(known)
    const secret = 'SENTINEL_SECRET_VALUE_999'
    for (const thrown of [new Error(`SQLITE_BUSY ${secret}`), secret, { code: 'SQLITE_CONSTRAINT', message: secret }, undefined]) {
      const mapped = toConductableError(thrown)
      expect(mapped.code).toBe('UNAVAILABLE')
      expect(JSON.stringify(mapped)).not.toContain(secret)
    }
  })

  it('copies nested plain JSON detail and maps a cyclic detail to the fallback', () => {
    const detail = { path: ['a', 1], nested: { ok: true, n: null } }
    const mapped = toConductableError({ code: 'CONFLICT', message: 'dup', detail })
    expect(mapped).toEqual({ code: 'CONFLICT', message: 'dup', detail })
    expect(mapped.detail).not.toBe(detail)
    const cyclic: Record<string, unknown> = {}
    cyclic['self'] = cyclic
    expect(toConductableError({ code: 'CONFLICT', message: 'dup', detail: cyclic })).toEqual({ code: 'UNAVAILABLE', message: 'internal error' })
  })

  it('maps error instances and DTO look-alikes with a recognized code to the fixed fallback', () => {
    const secret = 'RPC_SENTINEL'
    const lookAlikes: unknown[] = [
      Object.assign(new Error(secret), { code: 'UNAVAILABLE', data: { raw: secret } }),
      Object.assign(new Error(secret), { code: 'CONFLICT', message: secret }),
      { code: 'CONFLICT', message: 'dup', data: { raw: secret } },
      { code: 'CONFLICT', message: 'dup', detail: new Error(secret) },
      { code: 'CONFLICT', message: 'dup', detail: [secret] },
      { code: 'UNAVAILABLE', message: 'failed', detail: { cause: Object.assign(new Error(secret), { data: { raw: secret } }) } },
      { code: 'CONFLICT', message: 'dup', detail: { size: 2n } },
      { code: 'CONFLICT', message: 'dup', detail: { nested: { at: new Date(), note: secret } } },
      { code: 'CONFLICT', message: 'dup', detail: { n: Number.NaN, note: secret } },
      Object.assign(Object.create({ inherited: secret }) as object, { code: 'CONFLICT', message: 'dup' }),
    ]
    for (const thrown of lookAlikes) {
      const mapped = toConductableError(thrown)
      expect(mapped).toEqual({ code: 'UNAVAILABLE', message: 'internal error' })
      expect(JSON.stringify(mapped)).not.toContain(secret)
    }
  })
})

describe('isWellFormedUnicode', () => {
  it('accepts surrogate pairs and rejects lone surrogates', () => {
    expect(isWellFormedUnicode('a🚀b')).toBe(true)
    expect(isWellFormedUnicode('\uD800')).toBe(false)
    expect(isWellFormedUnicode('\uDC00x')).toBe(false)
  })
})
