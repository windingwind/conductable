/**
 * Unit tests for the caller-namespaced command ledger (pre-dispatch reservation, re-entrant dedup,
 * crash reservation recovery, reservation-matched settlement, and two-caller isolation).
 */
import { describe, expect, it } from 'vitest'
import { asRequestId, conductableError, type CommandReceiptV1 } from '@conductable/api-v1/common'
import { asProviderInstanceId, asSessionId } from '@conductable/api-v1/session'
import { InMemorySessionRepository } from '../infra/repository.js'
import { CommandLedger, computePayloadDigest, deriveDispatchRequestId } from './ledger.js'

const PROVIDER = asProviderInstanceId('fake:p1')
const SESSION = asSessionId('sess_v1_test')
const SESSION_B = asSessionId('sess_v1_other')
const DIGEST_A = computePayloadDigest({ content: 'hello' })
const DIGEST_B = computePayloadDigest({ content: 'different' })
function noop(): void {}

describe('CommandLedger', () => {
  it('deduplicates on (caller, requestId, operation, payloadDigest) without re-executing', async () => {
    const ledger = new CommandLedger(new InMemorySessionRepository())
    let calls = 0
    const execute = async (): Promise<CommandReceiptV1> => {
      calls += 1
      return { requestId: asRequestId('req-1'), status: 'accepted' }
    }

    const meta = {
      requestId: asRequestId('req-1'),
      caller: 'owner',
      operation: 'send' as const,
      providerInstanceId: PROVIDER,
      dispatchEpoch: 1,
      payloadDigest: DIGEST_A,
      sessionId: SESSION,
    }
    const r1 = await ledger.run(meta, execute)
    const r2 = await ledger.run(meta, execute)

    expect(calls).toBe(1)
    expect(r1).toEqual(r2)
    expect(ledger.getStatus('owner', asRequestId('req-1'))?.state).toBe('accepted')
  })

  it('isolates identical requestIds across different caller namespaces', async () => {
    const ledger = new CommandLedger(new InMemorySessionRepository())
    const seenDispatchIds: string[] = []
    const rA = await ledger.run(
      { requestId: asRequestId('req-shared'), caller: 'agent-a', operation: 'create', providerInstanceId: PROVIDER, dispatchEpoch: 1, payloadDigest: DIGEST_A },
      async dispatchId => {
        seenDispatchIds.push(dispatchId)
        return { requestId: dispatchId, status: 'accepted' }
      },
    )
    const rB = await ledger.run(
      { requestId: asRequestId('req-shared'), caller: 'agent-b', operation: 'create', providerInstanceId: PROVIDER, dispatchEpoch: 1, payloadDigest: DIGEST_A },
      async dispatchId => {
        seenDispatchIds.push(dispatchId)
        return { requestId: dispatchId, status: 'accepted' }
      },
    )
    expect(rA.status).toBe('accepted')
    expect(rB.status).toBe('accepted')
    expect(rA.requestId).toBe('req-shared')
    expect(rB.requestId).toBe('req-shared')
    expect(seenDispatchIds[0]).not.toBe(seenDispatchIds[1])
  })

  it('reserves before entering dispatch (handles synchronous re-entrancy, synchronous reload, and restart recovery)', async () => {
    const repo = new InMemorySessionRepository()
    const ledger = new CommandLedger(repo)
    let calls = 0
    const meta = {
      requestId: asRequestId('req-reentrant'),
      caller: 'owner',
      operation: 'send' as const,
      providerInstanceId: PROVIDER,
      dispatchEpoch: 1,
      payloadDigest: DIGEST_A,
      sessionId: SESSION,
    }
    let innerPromise: Promise<CommandReceiptV1> | undefined
    const outer = ledger.run(meta, async dispatchId => {
      calls += 1
      // Repository already holds a reservation before provider code executes.
      expect(repo.getLedger('owner', meta.requestId)?.reserved).toBe(true)
      // Re-entrant synchronous call with identical key shares the in-flight promise.
      innerPromise = ledger.run(meta, async () => {
        calls += 1
        return { requestId: dispatchId, status: 'accepted' }
      })
      // Synchronous reload during dispatch marks the in-flight entry as reloaded.
      ledger.markAcceptedInDoubt(PROVIDER)
      return { requestId: dispatchId, status: 'accepted' }
    })

    const rOuter = await outer
    const rInner = await innerPromise
    expect(calls).toBe(1)
    expect(rOuter).toEqual(rInner)
    expect(ledger.getStatus('owner', meta.requestId)?.state).toBe('in-doubt')

    // Simulate crash leaving an unresolved reservation in repo -> recovered as IN_DOUBT on restart.
    const crashRepo = new InMemorySessionRepository()
    const crashLedger = new CommandLedger(crashRepo)
    void crashLedger.run(meta, () => new Promise<CommandReceiptV1>(() => {}))
    expect(crashRepo.getLedger('owner', meta.requestId)?.reserved).toBe(true)

    const recovered = new CommandLedger(crashRepo)
    expect(recovered.getStatus('owner', meta.requestId)?.state).toBe('in-doubt')
    expect(recovered.getRecord('owner', meta.requestId)?.reserved).toBe(false)
  })

  it('accepts early settlement only for matching (provider, epoch, session) reservations and ignores unknown IDs', async () => {
    const ledger = new CommandLedger(new InMemorySessionRepository())
    const reqId = asRequestId('req-m3')
    const futureDispatchId = deriveDispatchRequestId('owner', reqId)

    // Pre-settling an unknown dispatch ID before any reservation must be ignored.
    expect(ledger.settle(futureDispatchId, PROVIDER, 1, SESSION, 'completed')).toBeUndefined()

    await ledger.run(
      { requestId: reqId, caller: 'owner', operation: 'send', providerInstanceId: PROVIDER, dispatchEpoch: 1, payloadDigest: DIGEST_A, sessionId: SESSION },
      async dispatchId => {
        // Different session on the same provider must not settle this command.
        expect(ledger.settle(dispatchId, PROVIDER, 1, SESSION_B, 'completed')).toBeUndefined()
        // Wrong epoch must not settle this command.
        expect(ledger.settle(dispatchId, PROVIDER, 2, SESSION, 'completed')).toBeUndefined()
        // Wrong provider must not settle this command.
        expect(ledger.settle(dispatchId, asProviderInstanceId('fake:attacker'), 1, SESSION, 'completed')).toBeUndefined()
        return { requestId: dispatchId, status: 'accepted' }
      },
    )
    expect(ledger.getStatus('owner', reqId)?.state).toBe('accepted')

    // Matching (provider, epoch, session) settles cleanly.
    expect(ledger.settle(futureDispatchId, PROVIDER, 1, SESSION, 'completed')?.status.state).toBe('completed')
  })

  it('rejects same-caller reuse with a different provider, operation, or payload with CONFLICT', async () => {
    const ledger = new CommandLedger(new InMemorySessionRepository())
    const meta = {
      requestId: asRequestId('req-4'),
      caller: 'owner',
      operation: 'send' as const,
      providerInstanceId: PROVIDER,
      dispatchEpoch: 1,
      payloadDigest: DIGEST_A,
      sessionId: SESSION,
    }
    await ledger.run(meta, async id => ({ requestId: id, status: 'accepted' }))

    const conflictProvider = await ledger.run(
      { ...meta, providerInstanceId: asProviderInstanceId('fake:p2') },
      async id => ({ requestId: id, status: 'accepted' }),
    )
    expect(conflictProvider.error?.code).toBe('CONFLICT')

    const conflictPayload = await ledger.run(
      { ...meta, payloadDigest: DIGEST_B },
      async id => ({ requestId: id, status: 'rejected', error: conductableError('INVALID', 'unused') }),
    )
    expect(conflictPayload.error?.code).toBe('CONFLICT')
  })

  it('records IN_DOUBT on transport throw and never re-sends on retry', async () => {
    const ledger = new CommandLedger(new InMemorySessionRepository())
    let calls = 0
    let release: () => void = noop
    const gate = new Promise<void>(r => { release = r })
    const meta = {
      requestId: asRequestId('req-throw'),
      caller: 'owner',
      operation: 'send' as const,
      providerInstanceId: PROVIDER,
      dispatchEpoch: 1,
      payloadDigest: DIGEST_A,
      sessionId: SESSION,
    }
    const p1 = ledger.run(meta, async () => {
      calls += 1
      await gate
      throw new TypeError('socket closed')
    })
    const p2 = ledger.run(meta, async () => {
      calls += 1
      return { requestId: meta.requestId, status: 'accepted' }
    })
    release()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(calls).toBe(1)
    expect(r1.status).toBe('in-doubt')
    expect(r2).toEqual(r1)
  })
})
