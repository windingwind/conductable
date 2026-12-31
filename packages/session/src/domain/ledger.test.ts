/**
 * Unit tests for the command ledger (idempotency on caller/operation/provider/session/payloadDigest,
 * concurrent reservation, cross-provider settle protection, and late-receipt reload IN_DOUBT).
 */
import { describe, expect, it } from 'vitest'
import { asRequestId, conductableError, type CommandReceiptV1 } from '@conductable/api-v1/common'
import { asProviderInstanceId, asSessionId } from '@conductable/api-v1/session'
import { InMemorySessionRepository } from '../infra/repository.js'
import { CommandLedger, computePayloadDigest } from './ledger.js'

const PROVIDER = asProviderInstanceId('fake:p1')
const SESSION = asSessionId('sess_v1_test')
const DIGEST_A = computePayloadDigest({ content: 'hello' })
const DIGEST_B = computePayloadDigest({ content: 'different' })
function noop(): void {}

describe('CommandLedger', () => {
  it('deduplicates on (requestId, caller, operation, payloadDigest) without re-executing', async () => {
    const ledger = new CommandLedger(new InMemorySessionRepository())
    let calls = 0
    const execute = async (): Promise<CommandReceiptV1> => {
      calls += 1
      return { requestId: asRequestId('req-1'), status: 'accepted' }
    }

    const meta = { requestId: asRequestId('req-1'), caller: 'owner', operation: 'send' as const, providerInstanceId: PROVIDER, payloadDigest: DIGEST_A, sessionId: SESSION }
    const r1 = await ledger.run(meta, execute)
    const r2 = await ledger.run(meta, execute)

    expect(calls).toBe(1)
    expect(r1).toEqual(r2)
    expect(ledger.getStatus(asRequestId('req-1'))?.state).toBe('accepted')
  })

  it('keeps accepted distinct from completed until settled by an event', async () => {
    const ledger = new CommandLedger(new InMemorySessionRepository())
    await ledger.run(
      { requestId: asRequestId('req-2'), caller: 'owner', operation: 'send', providerInstanceId: PROVIDER, payloadDigest: DIGEST_A, sessionId: SESSION },
      async () => ({ requestId: asRequestId('req-2'), status: 'accepted' }),
    )
    expect(ledger.getStatus(asRequestId('req-2'))?.state).toBe('accepted')

    ledger.settle(asRequestId('req-2'), PROVIDER, 'completed')
    expect(ledger.getStatus(asRequestId('req-2'))?.state).toBe('completed')
  })

  it('reconciles a settlement event that arrives synchronously before dispatch resolves', async () => {
    const ledger = new CommandLedger(new InMemorySessionRepository())
    const reqId = asRequestId('req-early')
    await ledger.run(
      { requestId: reqId, caller: 'owner', operation: 'send', providerInstanceId: PROVIDER, payloadDigest: DIGEST_A, sessionId: SESSION },
      async () => {
        ledger.settle(reqId, PROVIDER, 'completed')
        return { requestId: reqId, status: 'accepted' }
      },
    )
    const status = ledger.getStatus(reqId)
    expect(status?.receiptStatus).toBe('accepted')
    expect(status?.state).toBe('completed')
  })

  it('ignores cross-provider settlement attempts (M3)', async () => {
    const ledger = new CommandLedger(new InMemorySessionRepository())
    const reqId = asRequestId('req-owner-check')
    await ledger.run(
      { requestId: reqId, caller: 'owner', operation: 'send', providerInstanceId: PROVIDER, payloadDigest: DIGEST_A, sessionId: SESSION },
      async () => ({ requestId: reqId, status: 'accepted' }),
    )
    ledger.settle(reqId, asProviderInstanceId('fake:attacker'), 'failed')
    expect(ledger.getStatus(reqId)?.state).toBe('accepted')
  })

  it('records IN_DOUBT on uncertain transport failure and never re-sends on retry', async () => {
    const ledger = new CommandLedger(new InMemorySessionRepository())
    let calls = 0
    const execute = async (): Promise<CommandReceiptV1> => {
      calls += 1
      throw new TypeError('socket closed mid-flight')
    }
    const meta = { requestId: asRequestId('req-3'), caller: 'owner', operation: 'send' as const, providerInstanceId: PROVIDER, payloadDigest: DIGEST_A, sessionId: SESSION }
    const r1 = await ledger.run(meta, execute)
    expect(r1.status).toBe('in-doubt')
    expect(r1.error?.code).toBe('IN_DOUBT')

    const r2 = await ledger.run(meta, execute)
    expect(calls).toBe(1)
    expect(r2.status).toBe('in-doubt')
  })

  it('rejects reusing the same requestId for a different caller, provider, or payload with CONFLICT', async () => {
    const ledger = new CommandLedger(new InMemorySessionRepository())
    await ledger.run(
      { requestId: asRequestId('req-4'), caller: 'owner', operation: 'send', providerInstanceId: PROVIDER, payloadDigest: DIGEST_A, sessionId: SESSION },
      async () => ({ requestId: asRequestId('req-4'), status: 'accepted' }),
    )

    const conflictCaller = await ledger.run(
      { requestId: asRequestId('req-4'), caller: 'other-caller', operation: 'send', providerInstanceId: PROVIDER, payloadDigest: DIGEST_A, sessionId: SESSION },
      async () => ({ requestId: asRequestId('req-4'), status: 'rejected', error: conductableError('INVALID', 'unused') }),
    )
    expect(conflictCaller.error?.code).toBe('CONFLICT')

    const conflictProvider = await ledger.run(
      { requestId: asRequestId('req-4'), caller: 'owner', operation: 'send', providerInstanceId: asProviderInstanceId('fake:p2'), payloadDigest: DIGEST_A, sessionId: SESSION },
      async () => ({ requestId: asRequestId('req-4'), status: 'accepted' }),
    )
    expect(conflictProvider.error?.code).toBe('CONFLICT')

    const conflictPayload = await ledger.run(
      { requestId: asRequestId('req-4'), caller: 'owner', operation: 'send', providerInstanceId: PROVIDER, payloadDigest: DIGEST_B, sessionId: SESSION },
      async () => ({ requestId: asRequestId('req-4'), status: 'accepted' }),
    )
    expect(conflictPayload.error?.code).toBe('CONFLICT')
  })

  it('deduplicates concurrent identical in-flight requests and transitions late accepted receipts to IN_DOUBT on reload', async () => {
    const ledger = new CommandLedger(new InMemorySessionRepository())
    let calls = 0
    let release: () => void = noop
    const gate = new Promise<void>(r => { release = r })
    const dispatch = async (): Promise<CommandReceiptV1> => {
      calls += 1
      await gate
      return { requestId: asRequestId('req-concurrent'), status: 'accepted' }
    }

    const meta = { requestId: asRequestId('req-concurrent'), caller: 'owner', operation: 'send' as const, providerInstanceId: PROVIDER, payloadDigest: DIGEST_A, sessionId: SESSION }
    const p1 = ledger.run(meta, dispatch)
    const p2 = ledger.run(meta, dispatch)
    const pMismatch = ledger.run({ ...meta, payloadDigest: DIGEST_B }, dispatch)

    // Reload happens while dispatch is still in flight.
    ledger.markAcceptedInDoubt(PROVIDER)
    release()

    const [r1, r2, rMis] = await Promise.all([p1, p2, pMismatch])
    expect(calls).toBe(1)
    expect(r1).toEqual(r2)
    expect(rMis.error?.code).toBe('CONFLICT')
    expect(ledger.getStatus(asRequestId('req-concurrent'))?.state).toBe('in-doubt')
  })
})
