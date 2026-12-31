/**
 * Unit tests for the command ledger (idempotency on (requestId, caller, operation), IN_DOUBT).
 */
import { describe, expect, it } from 'vitest'
import { asRequestId, conductableError, type CommandReceiptV1 } from '@conductable/api-v1/common'
import { asProviderInstanceId, asSessionId } from '@conductable/api-v1/session'
import { InMemorySessionRepository } from '../infra/repository.js'
import { CommandLedger } from './ledger.js'

const PROVIDER = asProviderInstanceId('fake:p1')
const SESSION = asSessionId('sess_v1_test')

describe('CommandLedger', () => {
  it('deduplicates on (requestId, caller, operation) without re-executing', async () => {
    const ledger = new CommandLedger(new InMemorySessionRepository())
    let calls = 0
    const execute = async (): Promise<CommandReceiptV1> => {
      calls += 1
      return { requestId: asRequestId('req-1'), status: 'accepted' }
    }

    const r1 = await ledger.run({ requestId: asRequestId('req-1'), caller: 'owner', operation: 'send', providerInstanceId: PROVIDER, sessionId: SESSION }, execute)
    const r2 = await ledger.run({ requestId: asRequestId('req-1'), caller: 'owner', operation: 'send', providerInstanceId: PROVIDER, sessionId: SESSION }, execute)

    expect(calls).toBe(1)
    expect(r1).toEqual(r2)
    expect(ledger.getStatus(asRequestId('req-1'))?.state).toBe('accepted')
  })

  it('keeps accepted distinct from completed until settled by an event', async () => {
    const ledger = new CommandLedger(new InMemorySessionRepository())
    await ledger.run(
      { requestId: asRequestId('req-2'), caller: 'owner', operation: 'send', providerInstanceId: PROVIDER, sessionId: SESSION },
      async () => ({ requestId: asRequestId('req-2'), status: 'accepted' }),
    )
    expect(ledger.getStatus(asRequestId('req-2'))?.state).toBe('accepted')

    ledger.settle(asRequestId('req-2'), 'completed')
    expect(ledger.getStatus(asRequestId('req-2'))?.state).toBe('completed')
  })

  it('reconciles a settlement event that arrives synchronously before dispatch resolves', async () => {
    const ledger = new CommandLedger(new InMemorySessionRepository())
    const reqId = asRequestId('req-early')
    await ledger.run(
      { requestId: reqId, caller: 'owner', operation: 'send', providerInstanceId: PROVIDER, sessionId: SESSION },
      async () => {
        ledger.settle(reqId, 'completed')
        return { requestId: reqId, status: 'accepted' }
      },
    )
    const status = ledger.getStatus(reqId)
    expect(status?.receiptStatus).toBe('accepted')
    expect(status?.state).toBe('completed')
  })

  it('records IN_DOUBT on uncertain transport failure and never re-sends on retry', async () => {
    const ledger = new CommandLedger(new InMemorySessionRepository())
    let calls = 0
    const execute = async (): Promise<CommandReceiptV1> => {
      calls += 1
      throw new TypeError('socket closed mid-flight')
    }

    const r1 = await ledger.run({ requestId: asRequestId('req-3'), caller: 'owner', operation: 'send', providerInstanceId: PROVIDER, sessionId: SESSION }, execute)
    expect(r1.status).toBe('in-doubt')
    expect(r1.error?.code).toBe('IN_DOUBT')
    expect(ledger.getStatus(asRequestId('req-3'))?.state).toBe('in-doubt')

    // Retrying the same requestId must return the recorded IN_DOUBT receipt without re-invoking execute.
    const r2 = await ledger.run({ requestId: asRequestId('req-3'), caller: 'owner', operation: 'send', providerInstanceId: PROVIDER, sessionId: SESSION }, execute)
    expect(calls).toBe(1)
    expect(r2.status).toBe('in-doubt')
  })

  it('rejects reusing the same requestId for a different caller or operation with CONFLICT', async () => {
    const ledger = new CommandLedger(new InMemorySessionRepository())
    await ledger.run(
      { requestId: asRequestId('req-4'), caller: 'owner', operation: 'send', providerInstanceId: PROVIDER, sessionId: SESSION },
      async () => ({ requestId: asRequestId('req-4'), status: 'accepted' }),
    )

    const conflict = await ledger.run(
      { requestId: asRequestId('req-4'), caller: 'other-caller', operation: 'send', providerInstanceId: PROVIDER, sessionId: SESSION },
      async () => ({ requestId: asRequestId('req-4'), status: 'rejected', error: conductableError('INVALID', 'unused') }),
    )
    expect(conflict.status).toBe('rejected')
    expect(conflict.error?.code).toBe('CONFLICT')
  })
})
