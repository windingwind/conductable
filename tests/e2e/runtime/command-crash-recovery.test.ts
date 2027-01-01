/**
 * M2 Integration Candidate joint gate (directive §10, L8):
 * (2) Simulated in-process command crash recovery at every ledger step over the composed real
 * packages (`session`, `organization`, `messaging`, `agent-tools`) with contract fake providers.
 *
 * Snapshots the persisted `SessionRepository` at each fault boundary BEFORE disposing the crashed
 * stack, boots a fresh stack from that independent snapshot, and asserts startup ledger recovery
 * (`in-doubt` or settled state) BEFORE re-registering the provider — proving recovery comes from
 * `CommandLedger.recoverUnresolved()` rather than provider disposal/re-registration, and never
 * triggers a duplicate provider side effect on replay.
 */
import { describe, expect, it } from 'vitest'
import { asRequestId, conductableError, type CommandReceiptV1 } from '../../../packages/api-v1/src/common/index.js'
import type {
  ProviderInstanceId,
  ResolvedToolAttachmentV1,
  RuntimeProviderV1,
  ToolAttachmentResolverV1,
} from '../../../packages/api-v1/src/session/index.js'
import {
  InMemorySessionRepository,
  type SessionRepository,
} from '../../../packages/session/src/infra/repository.js'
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

/**
 * Snapshot `source` into an independent `InMemorySessionRepository` at the exact fault boundary
 * so subsequent disposal of the old stack cannot mutate the crashed storage state.
 */
function snapshotCrashRepository(
  source: SessionRepository,
  providerIds: readonly ProviderInstanceId[],
): InMemorySessionRepository {
  const snapshot = new InMemorySessionRepository()
  for (const session of source.listSessions()) {
    snapshot.putSession(structuredClone(session))
  }
  for (const ledger of source.listLedger()) {
    snapshot.putLedger(structuredClone(ledger))
  }
  for (const pid of providerIds) {
    const gen = source.getProviderGeneration(pid)
    if (gen > 0) snapshot.setProviderGeneration(pid, gen)
  }
  return snapshot
}

/**
 * Simulate an abrupt host crash at the current boundary: freeze a repository snapshot first,
 * tear down the old stack (keeping `dataDir`), and boot a new stack directly from the snapshot.
 */
async function restartFromCrashSnapshot(
  crashed: ComposedM2Stack,
  providerIds: readonly ProviderInstanceId[],
  options?: { readonly includeAgentTools?: boolean },
): Promise<ComposedM2Stack> {
  const snapshot = snapshotCrashRepository(crashed.sessionRepo, providerIds)
  await crashed.dispose({ removeDataDir: false })
  return composeM2Stack({
    dataDir: crashed.dataDir,
    clock: crashed.clock,
    sessionRepository: snapshot,
    ...(options?.includeAgentTools !== undefined ? { includeAgentTools: options.includeAgentTools } : {}),
  })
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

      // Simulate abrupt crash: snapshot repository BEFORE cleanup, boot fresh stack from snapshot,
      // and verify startup recovery marks the reserved entry `in-doubt` BEFORE provider registration.
      restarted = await restartFromCrashSnapshot(stack, [prov.providerId], { includeAgentTools: false })
      disposeResolver()
      const restartedOwner = await restarted.authenticateOwner()

      const recovered = unwrapOk(
        await restartedOwner.session.query('commandStatus', { requestId: asRequestId('crash-after-reserve-1') }),
      )
      expect(recovered.state).toBe('in-doubt')
      expect(recovered.error?.code).toBe('IN_DOUBT')

      await restarted.registerProvider(prov.provider)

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

      // Snapshot at fault boundary before disposing crashed stack; assert recovery BEFORE provider registration.
      restarted = await restartFromCrashSnapshot(stack, [prov.providerId])
      const restartedOwner = await restarted.authenticateOwner()

      const status = unwrapOk(
        await restartedOwner.session.query('commandStatus', { requestId: asRequestId('crash-after-dispatch-1') }),
      )
      expect(status.state).toBe('in-doubt')

      await restarted.registerProvider(hangingProvider)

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

      // Snapshot at fault boundary before disposing crashed stack; assert recovery BEFORE provider registration.
      restarted = await restartFromCrashSnapshot(stack, [prov.providerId])
      const restartedOwner = await restarted.authenticateOwner()

      const recoveredBeforeReg = unwrapOk(
        await restartedOwner.session.query('commandStatus', { requestId: asRequestId('crash-after-effect-1') }),
      )
      expect(recoveredBeforeReg.state).toBe('in-doubt')

      await restarted.registerProvider(effectWithoutSettleProvider)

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

      // Snapshot settled ledger before cleanup; assert settled states BEFORE provider registration.
      restarted = await restartFromCrashSnapshot(stack, [prov.providerId])
      const restartedOwner = await restarted.authenticateOwner()

      expect(
        unwrapOk(await restartedOwner.session.query('commandStatus', { requestId: asRequestId('crash-settled-ok') })).state,
      ).toBe('completed')
      expect(
        unwrapOk(await restartedOwner.session.query('commandStatus', { requestId: asRequestId('crash-settled-fail') })).state,
      ).toBe('failed')

      await restarted.registerProvider(trackedProvider)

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
