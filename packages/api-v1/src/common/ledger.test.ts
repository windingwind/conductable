import { describe, expect, it } from 'vitest'
import { commandPayloadDigest, ledgerConflictError, matchLedgerKey, type LedgerKeyV1 } from './ledger.js'
import type { PayloadDigest } from './digest.js'
import type { IdentityNamespace, RequestId } from './primitives.js'

function key(namespace: string, requestId: string, digest: string): LedgerKeyV1 {
  return { namespace: namespace as IdentityNamespace, requestId: requestId as RequestId, payloadDigest: digest as PayloadDigest }
}

describe('command ledger keys', () => {
  it('excludes requestId from the payload digest but includes the command name', async () => {
    const a = await commandPayloadDigest('send', { requestId: 'r1', content: 'hi', sessionId: 's' })
    const b = await commandPayloadDigest('send', { sessionId: 's', content: 'hi', requestId: 'r2' })
    expect(a).toBe(b)
    expect(await commandPayloadDigest('steer', { requestId: 'r1', content: 'hi', sessionId: 's' })).not.toBe(a)
    expect(await commandPayloadDigest('send', { requestId: 'r1', content: 'other', sessionId: 's' })).not.toBe(a)
  })

  it('accepts typed command DTOs and rejects non-JSON inputs', async () => {
    const input: { readonly requestId: RequestId; readonly sessionId: string; readonly at?: string } = { requestId: 'r1' as RequestId, sessionId: 's' }
    expect(await commandPayloadDigest('detach', input)).toMatch(/^sha256:[0-9a-f]{64}$/)
    await expect(commandPayloadDigest('send', { requestId: 'r1', when: new Date() } as { readonly requestId: string })).rejects.toThrow(RangeError)
  })

  it('classifies same key and digest as replay, same key with another digest as conflict', () => {
    expect(matchLedgerKey(key('n1', 'r1', 'd1'), key('n1', 'r1', 'd1'))).toBe('replay')
    expect(matchLedgerKey(key('n1', 'r1', 'd1'), key('n1', 'r1', 'd2'))).toBe('conflict')
  })

  it('never relates records of another identity namespace or requestId', () => {
    expect(matchLedgerKey(key('n1', 'r1', 'd1'), key('n2', 'r1', 'd1'))).toBe('unrelated')
    expect(matchLedgerKey(key('n1', 'r1', 'd1'), key('n1', 'r2', 'd1'))).toBe('unrelated')
  })

  it('builds a CONFLICT error naming only the requestId', () => {
    expect(ledgerConflictError('r1' as RequestId)).toEqual({
      code: 'CONFLICT',
      message: 'requestId was already used with a different payload',
      detail: { requestId: 'r1' },
    })
  })
})
