/**
 * M2 Integration Candidate joint gate (directive §10, L8):
 * (2) Command crash recovery at every ledger step over the composed real packages
 * (`session`, `organization`, `messaging`, `agent-tools`) with contract fake providers.
 *
 * Proves that a host crash and restart after reservation, after dispatch (pre-effect),
 * after provider effect (pre-settlement), or after settlement yields `in-doubt` or the
 * exact settled replay on retry — and NEVER causes a duplicate provider side effect.
 */
import { describe, expect, it } from 'vitest'
import { asRequestId, conductableError, type CommandReceiptV1 } from '../../../packages/api-v1/src/common/index.js'
import type {
  ResolvedToolAttachmentV1,
  RuntimeProviderV1,
  ToolAttachmentResolverV1,
} from '../../../packages/api-v1/src/session/index.js'
import {
  composeM2Stack,
  createE2eFakeProvider,
  unwrapErr,
  unwrapOk,
  type ComposedM2Stack,
} from '../support/compose.js'

function makeDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>(r => {
    resolve = r
  })
  return { promise, resolve }
}

describe('M2 runtime joint gate: command crash recovery', () => {
  it('recovers a crash after reservation (before dispatch) as in-doubt and never dispatches on replay', async () => {
    const stack: ComposedM2Stack = await composeM2Stack({
      dirPrefix: 'l8-crash-reserved',
      includeAgentTools: false,
    })
    const prov = createE2eFakeProvider({ id: 'fake:crash-res', harness: 'crash', clock: stack.clock })
    let restarted: ComposedM2Stack | undefined

    const resolveEntered = makeDeferred()
    const neverResolving = makeDeferred<ResolvedToolAttachmentV1 | undefined>()
    let blockSessionResolve = false

    const hangingResolver: ToolAttachmentResolverV1 = {
      async resolve(lookup) {
        if (lookup.kind === 'sessionRef' && blockSessionResolve) {
          resolveEntered.resolve()
          return neverResolving.promise
        }
        return undefined
      },
      async confirm() {
        throw conductableError('UNSUPPORTED', 'not used in reservation crash test')
      },
      async release() {},
    }

    try {
      const disposeResolver = stack.session.register('toolAttachmentResolver', hangingResolver)
      await stack.registerProvider(prov.provider)
      const owner = await stack.authenticateOwner()

      const created = unwrapOk(
        await owner.session.command('create', {
          providerInstanceId: prov.providerId,
          requestId: asRequestId('crash-res-create'),
          title: 'Crash-after-reserve session',
        }),
      )
      const sessionId = created.sessionId
      if (!sessionId) throw new Error('expected created sessionId')

      const sendDispatchesBefore = prov.dispatches.filter(d => d.op === 'send').length
      expect(sendDispatchesBefore).toBe(0)

      // Trigger a send that reserves `state: 'reserved'` in the ledger and hangs before `markDispatched()`.
      blockSessionResolve = true
      const crashedCall = owner.session.command('send', {
        sessionId,
        requestId: asRequestId('crash-after-reserve-1'),
        content: 'must not dispatch after crash',
      })
      await resolveEntered.promise

      // Confirm persisted ledger is strictly in `reserved` state and provider never received `execute`.
      const reservedRecords = stack.sessionRepo.listLedger().filter(r => r.record.requestId === 'crash-after-reserve-1')
      expect(reservedRecords).toHaveLength(1)
      expect(reservedRecords[0]?.record.state).toBe('reserved')
      expect(prov.dispatches.filter(d => d.op === 'send')).toHaveLength(0)

      // Simulate process crash and restart over the same persisted SessionRepository.
      disposeResolver()
      restarted = await stack.restart({ preserveSessionRepo: true })
      await restarted.registerProvider(prov.provider)
      const restartedOwner = await restarted.authenticateOwner()

      // Recovered ledger entry must be `in-doubt`.
      const recovered = unwrapOk(
        await restartedOwner.session.query('commandStatus', { requestId: asRequestId('crash-after-reserve-1') }),
      )
      expect(recovered.state).toBe('in-doubt')
      expect(recovered.error?.code).toBe('IN_DOUBT')

      // Replaying the exact same request returns the `in-doubt` replay and NEVER dispatches to the provider.
      const replayed = unwrapOk(
        await restartedOwner.session.command('send', {
          sessionId,
          requestId: asRequestId('crash-after-reserve-1'),
          content: 'must not dispatch after crash',
        }),
      )
      expect(replayed.replayed).toBe(true)
      expect(replayed.state).toBe('in-doubt')
      expect(prov.dispatches.filter(d => d.op === 'send')).toHaveLength(0)

      // Replaying the same requestId with a different payload returns CONFLICT and still never dispatches.
      const conflict = unwrapErr(
        await restartedOwner.session.command('send', {
          sessionId,
          requestId: asRequestId('crash-after-reserve-1'),
          content: 'different payload',
        }),
      )
      expect(conflict.code).toBe('CONFLICT')
      expect(prov.dispatches.filter(d => d.op === 'send')).toHaveLength(0)

      // Unblock dangling promise from the abandoned pre-crash runtime to avoid open handles.
      neverResolving.resolve(undefined)
      await crashedCall.catch(() => {})
    } finally {
      prov.dispose()
      if (restarted) {
        await restarted.dispose({ removeDataDir: true })
      } else {
        await stack.dispose({ removeDataDir: true })
      }
    }
  })

  it('recovers a crash after dispatch (before provider effect) as in-doubt without duplicate dispatch', async () => {
    const stack: ComposedM2Stack = await composeM2Stack({ dirPrefix: 'l8-crash-dispatched' })
    const prov = createE2eFakeProvider({ id: 'fake:crash-disp', harness: 'crash', clock: stack.clock })
    let restarted: ComposedM2Stack | undefined

    const executeEntered = makeDeferred()
    const hungExecute = makeDeferred<CommandReceiptV1>()
    let dispatchCount = 0
    let effectCount = 0

    const hangingProvider: RuntimeProviderV1 = {
      ...prov.provider,
      async execute(ref, cmd, opts): Promise<CommandReceiptV1> {
        if (cmd.kind === 'send') {
          dispatchCount += 1
          executeEntered.resolve()
          return hungExecute.promise
        }
        return prov.provider.execute(ref, cmd, opts)
      },
    }

    try {
      await stack.registerProvider(hangingProvider)
      const owner = await stack.authenticateOwner()

      const created = unwrapOk(
        await owner.session.command('create', {
          providerInstanceId: prov.providerId,
          requestId: asRequestId('crash-disp-create'),
          title: 'Crash-after-dispatch session',
        }),
      )
      const sessionId = created.sessionId
      if (!sessionId) throw new Error('expected created sessionId')

      // Dispatch enters provider.execute (`state: 'dispatched'`), then host crashes before effect completes.
      const crashedCall = owner.session.command('send', {
        sessionId,
        requestId: asRequestId('crash-after-dispatch-1'),
        content: 'hang in flight',
      })
      await executeEntered.promise

      const persisted = stack.sessionRepo.listLedger().filter(r => r.record.requestId === 'crash-after-dispatch-1')
      expect(persisted).toHaveLength(1)
      expect(persisted[0]?.record.state).toBe('dispatched')
      expect(dispatchCount).toBe(1)
      expect(effectCount).toBe(0)

      restarted = await stack.restart({ preserveSessionRepo: true })
      await restarted.registerProvider(hangingProvider)
      const restartedOwner = await restarted.authenticateOwner()

      const status = unwrapOk(
        await restartedOwner.session.query('commandStatus', { requestId: asRequestId('crash-after-dispatch-1') }),
      )
      expect(status.state).toBe('in-doubt')

      const replay = unwrapOk(
        await restartedOwner.session.command('send', {
          sessionId,
          requestId: asRequestId('crash-after-dispatch-1'),
          content: 'hang in flight',
        }),
      )
      expect(replay.replayed).toBe(true)
      expect(replay.state).toBe('in-doubt')
      expect(dispatchCount).toBe(1)
      expect(effectCount).toBe(0)

      hungExecute.resolve({ requestId: asRequestId('abandoned'), status: 'in-doubt' })
      await crashedCall.catch(() => {})
    } finally {
      prov.dispose()
      if (restarted) {
        await restarted.dispose({ removeDataDir: true })
      } else {
        await stack.dispose({ removeDataDir: true })
      }
    }
  })

  it('recovers a crash after provider effect (before settlement) as in-doubt and never repeats the effect', async () => {
    const stack: ComposedM2Stack = await composeM2Stack({ dirPrefix: 'l8-crash-effect' })
    const prov = createE2eFakeProvider({ id: 'fake:crash-eff', harness: 'crash', clock: stack.clock })
    let restarted: ComposedM2Stack | undefined

    let effectCount = 0
    const effectWithoutSettleProvider: RuntimeProviderV1 = {
      ...prov.provider,
      async execute(ref, cmd, opts): Promise<CommandReceiptV1> {
        if (cmd.kind === 'send') {
          // Provider applies the external side effect and accepts, but host crashes before command.settled arrives.
          effectCount += 1
          return { requestId: cmd.requestId, status: 'accepted' }
        }
        return prov.provider.execute(ref, cmd, opts)
      },
    }

    try {
      await stack.registerProvider(effectWithoutSettleProvider)
      const owner = await stack.authenticateOwner()

      const created = unwrapOk(
        await owner.session.command('create', {
          providerInstanceId: prov.providerId,
          requestId: asRequestId('crash-eff-create'),
          title: 'Crash-after-effect session',
        }),
      )
      const sessionId = created.sessionId
      if (!sessionId) throw new Error('expected created sessionId')

      const sendReceipt = unwrapOk(
        await owner.session.command('send', {
          sessionId,
          requestId: asRequestId('crash-after-effect-1'),
          content: 'apply effect then crash before settle',
        }),
      )
      expect(sendReceipt.state).toBe('dispatched')
      expect(effectCount).toBe(1)

      // Host crashes and restarts before command.settled is received.
      restarted = await stack.restart({ preserveSessionRepo: true })
      await restarted.registerProvider(effectWithoutSettleProvider)
      const restartedOwner = await restarted.authenticateOwner()

      // Persisted ownership is restored via restoreOwnership before reconcile.
      const obs = unwrapOk(await restartedOwner.session.query('get', { sessionId }))
      expect(obs.ownership).toBe('managed')

      // Replaying the same command returns `in-doubt` and MUST NOT repeat the provider effect.
      const replayed = unwrapOk(
        await restartedOwner.session.command('send', {
          sessionId,
          requestId: asRequestId('crash-after-effect-1'),
          content: 'apply effect then crash before settle',
        }),
      )
      expect(replayed.replayed).toBe(true)
      expect(replayed.state).toBe('in-doubt')
      expect(effectCount).toBe(1)
    } finally {
      prov.dispose()
      if (restarted) {
        await restarted.dispose({ removeDataDir: true })
      } else {
        await stack.dispose({ removeDataDir: true })
      }
    }
  })

  it('replays already-settled completed and failed commands across restart without re-executing provider', async () => {
    const stack: ComposedM2Stack = await composeM2Stack({ dirPrefix: 'l8-crash-settled' })
    const prov = createE2eFakeProvider({ id: 'fake:crash-settle', harness: 'crash', clock: stack.clock })
    let restarted: ComposedM2Stack | undefined

    let effectCount = 0
    let rejectNextSend = false
    const trackedProvider: RuntimeProviderV1 = {
      ...prov.provider,
      async execute(ref, cmd, opts): Promise<CommandReceiptV1> {
        if (cmd.kind === 'send') {
          effectCount += 1
          if (rejectNextSend) {
            rejectNextSend = false
            return {
              requestId: cmd.requestId,
              status: 'rejected',
              error: conductableError('UNAVAILABLE', 'simulated provider rejection'),
            }
          }
        }
        return prov.provider.execute(ref, cmd, opts)
      },
    }

    try {
      await stack.registerProvider(trackedProvider)
      const owner = await stack.authenticateOwner()

      const created = unwrapOk(
        await owner.session.command('create', {
          providerInstanceId: prov.providerId,
          requestId: asRequestId('crash-settled-create'),
          title: 'Crash-after-settle session',
        }),
      )
      const sessionId = created.sessionId
      if (!sessionId) throw new Error('expected created sessionId')

      const completed = unwrapOk(
        await owner.session.command('send', {
          sessionId,
          requestId: asRequestId('crash-settled-ok'),
          content: 'settled ok',
        }),
      )
      expect(completed.state).toBe('completed')
      expect(effectCount).toBe(1)

      rejectNextSend = true
      const failed = unwrapOk(
        await owner.session.command('send', {
          sessionId,
          requestId: asRequestId('crash-settled-fail'),
          content: 'settled fail',
        }),
      )
      expect(failed.state).toBe('failed')
      expect(effectCount).toBe(2)

      // Restart host over the same persisted ledger.
      restarted = await stack.restart({ preserveSessionRepo: true })
      await restarted.registerProvider(trackedProvider)
      const restartedOwner = await restarted.authenticateOwner()

      const replayedOk = unwrapOk(
        await restartedOwner.session.command('send', {
          sessionId,
          requestId: asRequestId('crash-settled-ok'),
          content: 'settled ok',
        }),
      )
      expect(replayedOk.replayed).toBe(true)
      expect(replayedOk.state).toBe('completed')

      const replayedFail = unwrapOk(
        await restartedOwner.session.command('send', {
          sessionId,
          requestId: asRequestId('crash-settled-fail'),
          content: 'settled fail',
        }),
      )
      expect(replayedFail.replayed).toBe(true)
      expect(replayedFail.state).toBe('failed')

      // Neither replay invoked the provider again.
      expect(effectCount).toBe(2)

      // Mismatched payload on a settled requestId still returns CONFLICT.
      const conflict = unwrapErr(
        await restartedOwner.session.command('send', {
          sessionId,
          requestId: asRequestId('crash-settled-ok'),
          content: 'tampered replay payload',
        }),
      )
      expect(conflict.code).toBe('CONFLICT')
      expect(effectCount).toBe(2)
    } finally {
      prov.dispose()
      if (restarted) {
        await restarted.dispose({ removeDataDir: true })
      } else {
        await stack.dispose({ removeDataDir: true })
      }
    }
  })
})
