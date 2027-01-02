import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { canonicalJson, isPayloadDigest, payloadDigest } from './digest.js'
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
