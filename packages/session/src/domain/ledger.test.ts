/**
 * Unit tests for the namespace-isolated `CommandLedger` (ADR-0007 §7, M2/M3).
 */
import { describe, expect, it } from 'vitest'
import {
  asRequestId,
  commandPayloadDigest,
  conductableError,
  type IdentityNamespace,
} from '@conductable/api-v1/common'
import { asProviderInstanceId, asSessionId } from '@conductable/api-v1/session'
import { InMemorySessionRepository } from '../infra/repository.js'
import { CommandLedger, deriveCorrelationId } from './ledger.js'

const PROVIDER = asProviderInstanceId('fake:p1')
const SESSION = asSessionId('sess_v1_test')
const SESSION_B = asSessionId('sess_v1_other')
const NS_OWNER = 'ns_local_owner' as IdentityNamespace
const NS_A = 'ns_p_agent_a' as IdentityNamespace
const NS_B = 'ns_p_agent_b' as IdentityNamespace

describe('CommandLedger (ADR-0007 §7)', () => {
  it('isolates identical requestIds across different namespaces and detects same-namespace payload conflicts', async () => {
    const ledger = new CommandLedger(new InMemorySessionRepository())
    const d1 = await commandPayloadDigest('create', { requestId: 'req-1', title: 'same' })
    const d2 = await commandPayloadDigest('create', { requestId: 'req-1', title: 'other' })

    const cA = ledger.reserve({ namespace: NS_A, requestId: asRequestId('req-1'), operation: 'create', providerInstanceId: PROVIDER, dispatchEpoch: 1, payloadDigest: d1 })
    const cB = ledger.reserve({ namespace: NS_B, requestId: asRequestId('req-1'), operation: 'create', providerInstanceId: PROVIDER, dispatchEpoch: 1, payloadDigest: d1 })
    if (cA.kind !== 'reserved' || cB.kind !== 'reserved') throw new TypeError('expected reserved')
    expect(cA.handle.correlationId).not.toBe(cB.handle.correlationId)
    cA.handle.finishAccepted()
    cB.handle.finishAccepted()

    const replayA = await ledger.lookup({ namespace: NS_A, requestId: asRequestId('req-1'), payloadDigest: d1 })
    expect(replayA?.ok && replayA.value.replayed).toBe(true)

    const conflictA = await ledger.lookup({ namespace: NS_A, requestId: asRequestId('req-1'), payloadDigest: d2 })
    expect(conflictA && !conflictA.ok && conflictA.error.code === 'CONFLICT').toBe(true)
  })

  it('persists reserved before dispatch, handles concurrent lookup, and recovers unresolved entries as in-doubt', async () => {
    const repo = new InMemorySessionRepository()
    const ledger = new CommandLedger(repo)
    const d = await commandPayloadDigest('send', { requestId: 'req-2', content: 'hi' })

    const claim = ledger.reserve({ namespace: NS_OWNER, requestId: asRequestId('req-2'), operation: 'send', providerInstanceId: PROVIDER, dispatchEpoch: 1, payloadDigest: d, sessionId: SESSION })
    if (claim.kind !== 'reserved') throw new TypeError('expected reserved')
    const handle = claim.handle
    expect(repo.getLedger(NS_OWNER, asRequestId('req-2'))?.record.state).toBe('reserved')

    // Concurrent lookup awaits the shared promise and marks replayed: true.
    const dupPromise = ledger.lookup({ namespace: NS_OWNER, requestId: asRequestId('req-2'), payloadDigest: d })
    ledger.markUnsettledInDoubt(PROVIDER)
    handle.finishAccepted()
    const dup = await dupPromise
    expect(dup?.ok && dup.value.replayed && dup.value.state === 'in-doubt').toBe(true)

    // Crash leaving a reserved record in repo -> recovered as in-doubt on restart.
    const crashRepo = new InMemorySessionRepository()
    const crashLedger = new CommandLedger(crashRepo)
    crashLedger.reserve({ namespace: NS_OWNER, requestId: asRequestId('req-crash'), operation: 'send', providerInstanceId: PROVIDER, dispatchEpoch: 1, payloadDigest: d, sessionId: SESSION })
    const recovered = new CommandLedger(crashRepo)
    expect(recovered.getRecord(NS_OWNER, asRequestId('req-crash'))?.state).toBe('in-doubt')
  })

  it('accepts settlement only for matching (provider, epoch, session) reservations and ignores unknown IDs', async () => {
    const ledger = new CommandLedger(new InMemorySessionRepository())
    const reqId = asRequestId('req-m3')
    const d = await commandPayloadDigest('send', { requestId: reqId, content: 'hi' })
    const futureCorr = deriveCorrelationId(NS_OWNER, reqId)

    // Pre-command unknown ID is ignored.
    expect(ledger.settle(futureCorr, PROVIDER, 1, SESSION, 'completed')).toBeUndefined()

    const claim = ledger.reserve({ namespace: NS_OWNER, requestId: reqId, operation: 'send', providerInstanceId: PROVIDER, dispatchEpoch: 1, payloadDigest: d, sessionId: SESSION })
    if (claim.kind !== 'reserved') throw new TypeError('expected reserved')
    const handle = claim.handle
    expect(handle.markDispatched()).toBe(true)

    // Wrong session, wrong epoch, wrong provider are all ignored.
    expect(ledger.settle(handle.correlationId, PROVIDER, 1, SESSION_B, 'completed')).toBeUndefined()
    expect(ledger.settle(handle.correlationId, PROVIDER, 2, SESSION, 'completed')).toBeUndefined()
    expect(ledger.settle(handle.correlationId, asProviderInstanceId('fake:attacker'), 1, SESSION, 'completed')).toBeUndefined()

    handle.finishAccepted()
    expect(ledger.getRecord(NS_OWNER, reqId)?.state).toBe('dispatched')

    // Matching (provider, epoch, session) settles cleanly; contradictory later settlement on terminal record is rejected.
    const settled = ledger.settle(handle.correlationId, PROVIDER, 1, SESSION, 'completed')
    expect(settled?.record.state).toBe('completed')
    expect(settled?.callerRequestId).toBe(reqId)
    expect(ledger.settle(handle.correlationId, PROVIDER, 1, SESSION, 'failed', conductableError('UNAVAILABLE', 'late'))).toBeUndefined()
    expect(ledger.getRecord(NS_OWNER, reqId)?.state).toBe('completed')

    // Failure error stored cleanly.
    const failClaim = ledger.reserve({ namespace: NS_OWNER, requestId: asRequestId('req-fail'), operation: 'send', providerInstanceId: PROVIDER, dispatchEpoch: 1, payloadDigest: d, sessionId: SESSION })
    if (failClaim.kind !== 'reserved') throw new TypeError('expected reserved')
    failClaim.handle.finishFailed(conductableError('FORBIDDEN', 'denied'))
    expect(ledger.getRecord(NS_OWNER, asRequestId('req-fail'))?.state).toBe('failed')
  })
})
