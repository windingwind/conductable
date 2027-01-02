import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { canonicalJson, computeActionDigest, isActionDigest, isPayloadDigest, payloadDigest } from './digest.js'
import { commandPayloadDigest } from './ledger.js'
import type { JsonValue } from './validation.js'

// Builds an array with holes (lint forbids sparse literals and `new Array(n)`).
function sparse(length: number, values: Readonly<Record<number, unknown>> = {}): unknown[] {
  const out: unknown[] = []
  out.length = length
  for (const [index, value] of Object.entries(values)) out[Number(index)] = value
  return out
}

function nodeSha256(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`
}

describe('canonicalJson', () => {
  it('sorts object keys by UTF-16 code units at every depth and emits no whitespace', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: true, y: null }], c: 'x' } })).toBe(
      '{"a":{"c":"x","d":[3,{"y":null,"z":true}]},"b":1}',
    )
    expect(canonicalJson({ 'é': 1, z: 2, Z: 3 })).toBe('{"Z":3,"z":2,"é":1}')
  })

  it('serializes numbers the ECMAScript way required by RFC 8785', () => {
    expect(canonicalJson([1e21, 1e-7, -0, 0.1, 100])).toBe('[1e+21,1e-7,0,0.1,100]')
  })

  it('is independent of key insertion order', () => {
    expect(canonicalJson({ x: 1, y: [1, 2] })).toBe(canonicalJson({ y: [1, 2], x: 1 }))
  })

  it('rejects values that have no canonical JSON form without echoing content', () => {
    const secret = 'SENTINEL_SECRET_VALUE_999'
    const cyclic: Record<string, unknown> = { secret }
    cyclic['self'] = cyclic
    const bad: unknown[] = [Number.NaN, Infinity, '\uD800' + secret, undefined, 1n, () => secret, new Date(), cyclic, { [secret]: '\uDC00' }]
    for (const value of bad) {
      let message = ''
      try {
        canonicalJson(value as JsonValue)
      } catch (err) {
        expect(err).toBeInstanceOf(RangeError)
        message = (err as RangeError).message
      }
      expect(message).not.toBe('')
      expect(message).not.toContain(secret)
    }
  })
})

describe('canonicalJson sparse arrays', () => {
  it('rejects holes at any depth instead of emitting a shorter array', () => {
    for (const value of [sparse(1), sparse(2), sparse(3, { 0: 1, 2: 3 }), { a: [sparse(2, { 1: 1 })] }]) {
      expect(() => canonicalJson(value as JsonValue)).toThrow(/holes/)
    }
    expect(canonicalJson([null, null])).toBe('[null,null]')
  })

  it('rejects a nested sparse command payload through commandPayloadDigest', async () => {
    await expect(commandPayloadDigest('send', { requestId: 'r1', attachments: sparse(2, { 1: { kind: 'text' } }) })).rejects.toThrow(RangeError)
  })
})

describe('payloadDigest', () => {
  it('hashes the UTF-8 canonical JSON with SHA-256 and formats sha256:<hex>', async () => {
    const value = { b: 'café 🚀', a: [1, 2.5, null] }
    const digest = await payloadDigest(value)
    expect(digest).toBe(nodeSha256(canonicalJson(value)))
    expect(isPayloadDigest(digest)).toBe(true)
  })

  it('gives equal digests for reordered keys and different digests for different payloads', async () => {
    expect(await payloadDigest({ a: 1, b: 2 })).toBe(await payloadDigest({ b: 2, a: 1 }))
    expect(await payloadDigest({ a: 1 })).not.toBe(await payloadDigest({ a: 2 }))
  })

  it('recognizes only the canonical digest form', () => {
    expect(isPayloadDigest(`sha256:${'a'.repeat(64)}`)).toBe(true)
    expect(isPayloadDigest(`sha256:${'A'.repeat(64)}`)).toBe(false)
    expect(isPayloadDigest('sha256:abc')).toBe(false)
    expect(isPayloadDigest(42)).toBe(false)
  })
})

describe('computeActionDigest (RFC 8785 vectors)', () => {
  it('matches RFC 8785 §3.2.3 UTF-16 code-unit key ordering (non-ASCII, surrogate pair before U+FB33, mixed case)', async () => {
    // Official RFC 8785 §3.2.3 sorting test vector:
    // '\r' (0x000D) < '1' (0x0031) < 'A' (0x0041) < 'a' (0x0061) < '\u0080' < '\u20ac' < '😀' (0xD83D 0xDE00) < '\ufb33' (0xFB33)
    const inputA: JsonValue = {
      '\ufb33': 'hebrew-presentation',
      '😀': 'grinning-face',
      '\u20ac': 'euro',
      '\u0080': 'control',
      a: 'lower',
      A: 'upper',
      '1': 'digit',
      '\r': 'cr',
    }
    const inputB: JsonValue = {
      '\r': 'cr',
      '1': 'digit',
      A: 'upper',
      a: 'lower',
      '\u0080': 'control',
      '\u20ac': 'euro',
      '😀': 'grinning-face',
      '\ufb33': 'hebrew-presentation',
    }

    const expectedCanonical =
      '{"\\r":"cr","1":"digit","A":"upper","a":"lower","\u0080":"control","\u20ac":"euro","😀":"grinning-face","\ufb33":"hebrew-presentation"}'
    expect(canonicalJson(inputA)).toBe(expectedCanonical)
    expect(canonicalJson(inputB)).toBe(expectedCanonical)

    const digestA = await computeActionDigest(inputA)
    const digestB = await computeActionDigest(inputB)
    expect(digestA).toBe(nodeSha256(expectedCanonical))
    expect(digestB).toBe(digestA)
    expect(digestA).toBe(await payloadDigest(inputA))
    expect(isActionDigest(digestA)).toBe(true)
  })

  it('matches RFC 8785 §3.2.2.3 number serialization and nested structures', async () => {
    const vectorA: JsonValue = {
      numbers: [Number('333333333.33333329'), 1e30, 4.5, 2e-3, 0.000000000000000000000000001, -0, 1e20, 1e21, 1e-6, 1e-7],
      nested: { Z: 'last-upper', z: 'last-lower', 'café': { b: false, a: true } },
    }
    const vectorB: JsonValue = {
      nested: { 'café': { a: true, b: false }, z: 'last-lower', Z: 'last-upper' },
      numbers: [333333333.3333333, 1e+30, 4.50, 0.002, 1e-27, 0, 100000000000000000000, 1e+21, 0.000001, 1e-7],
    }

    const expectedCanonical =
      '{"nested":{"Z":"last-upper","café":{"a":true,"b":false},"z":"last-lower"},"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27,0,100000000000000000000,1e+21,0.000001,1e-7]}'
    expect(canonicalJson(vectorA)).toBe(expectedCanonical)
    expect(await computeActionDigest(vectorA)).toBe(nodeSha256(expectedCanonical))
    expect(await computeActionDigest(vectorB)).toBe(await computeActionDigest(vectorA))
  })

  it('rejects non-finite numbers loudly (never silently nulling them) at top-level and nested depths', async () => {
    const nonFiniteCases: unknown[] = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      { action: 'exec', timeout: Number.NaN },
      { action: 'exec', retries: Number.POSITIVE_INFINITY },
      { action: 'exec', nested: [1, Number.NEGATIVE_INFINITY] },
    ]
    for (const bad of nonFiniteCases) {
      await expect(computeActionDigest(bad as JsonValue)).rejects.toThrow(RangeError)
    }
  })

  it('recognizes only the canonical sha256:<64 lowercase hex> ActionDigest form', () => {
    expect(isActionDigest(`sha256:${'f'.repeat(64)}`)).toBe(true)
    expect(isActionDigest(`sha256:${'F'.repeat(64)}`)).toBe(false)
    expect(isActionDigest(`sha256:${'a'.repeat(63)}`)).toBe(false)
    expect(isActionDigest(`sha512:${'a'.repeat(64)}`)).toBe(false)
    expect(isActionDigest(null)).toBe(false)
  })
})
