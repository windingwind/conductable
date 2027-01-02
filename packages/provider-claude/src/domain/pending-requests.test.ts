/**
 * Unit tests for PendingRequestGate: digest binding, generation fencing, volatile expiry on
 * crash/reload, and sentinel-secret non-leakage in errors.
 */
import { describe, expect, it } from 'vitest'
import {
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
} from '@conductable/api-v1/session'
import { PendingRequestGate } from './pending-requests.js'

function makeRef(nativeId = 'sess-1') {
  return makeSessionRef(asProviderInstanceId('claude:local'), asNativeSessionId(nativeId))
}

describe('PendingRequestGate', () => {
  it('resolves a live request only when session, digest, and generation match', async () => {
    const gate = new PendingRequestGate()
    const ref = makeRef()
    const ac = new AbortController()
    const opened = await gate.openLive(
      ref,
      {
        requestId: 'req-1',
        toolUseId: 'toolu-1',
        toolName: 'Write',
        input: { file_path: '/tmp/a.txt', content: 'ok' },
        signal: ac.signal,
      },
      2,
    )
    expect(opened).not.toBeNull()
    const { request, promise } = opened!

    const badDigest = gate.resolveLive(ref, 'req-1', `${request.actionDigest}-bad`, 2, { action: 'approve' })
    expect(badDigest.ok).toBe(false)
    if (!badDigest.ok) expect(badDigest.error.code).toBe('CONFLICT')

    const badGen = gate.resolveLive(ref, 'req-1', request.actionDigest, 1, { action: 'approve' })
    expect(badGen.ok).toBe(false)
    if (!badGen.ok) expect(badGen.error.code).toBe('EXPIRED')

    const ok = gate.resolveLive(ref, 'req-1', request.actionDigest, 2, { action: 'approve' })
    expect(ok.ok).toBe(true)
    await expect(promise).resolves.toEqual({ kind: 'allow' })
    expect(gate.listPending()).toHaveLength(0)
  })

  it('expires volatile live requests on reload/crash and rejects stale approvals without leaking payloads', async () => {
    const gate = new PendingRequestGate()
    const ref = makeRef()
    const sentinelSecret = 'SENTINEL_SECRET_DO_NOT_ECHO_999'
    const ac = new AbortController()
    const opened = await gate.openLive(
      ref,
      {
        requestId: 'req-volatile',
        toolUseId: 'toolu-v',
        toolName: 'Bash',
        input: { command: `echo ${sentinelSecret}` },
        signal: ac.signal,
      },
      1,
    )
    expect(opened).not.toBeNull()
    const { request, promise } = opened!

    const expired = gate.expireLive()
    expect(expired).toHaveLength(1)
    expect(expired[0]?.status).toBe('expired')
    await expect(promise).resolves.toMatchObject({ kind: 'deny' })

    const stale = gate.resolveLive(ref, 'req-volatile', request.actionDigest, 1, { action: 'approve' })
    expect(stale.ok).toBe(false)
    if (!stale.ok) {
      expect(stale.error.code).toBe('EXPIRED')
      expect(JSON.stringify(stale.error)).not.toContain(sentinelSecret)
    }
  })

  it('rejects non-canonicalizable NaN input with RangeError without registering a live entry', async () => {
    const gate = new PendingRequestGate()
    const ref = makeRef()
    const ac = new AbortController()
    await expect(
      gate.openLive(
        ref,
        {
          requestId: 'req-nan',
          toolUseId: 'toolu-nan',
          toolName: 'Write',
          input: { retries: Number.NaN },
          signal: ac.signal,
        },
        1,
      ),
    ).rejects.toThrow(RangeError)
    expect(gate.listPending()).toHaveLength(0)
  })
})
