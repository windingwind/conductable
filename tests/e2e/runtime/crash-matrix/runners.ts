/**
 * Operation runners for the R08 crash-injection matrix (`tests/e2e/runtime/crash-matrix/`).
 *
 * Exercises real `@conductable/organization`, `@conductable/messaging`, `@conductable/session`,
 * and `@conductable/agent-tools` packages across deterministic crash points before/after durable
 * commits, around external messaging delivery, and around native approval answers.
 */
import { expect } from 'vitest'
import { asRequestId, type CommandReceiptV1 } from '../../../../packages/api-v1/src/common/index.js'
import type {
  DeliveryId,
  DeliveryReceiptV1,
  EndpointTransportV1,
  MemberReceiptV1,
  WakeupPolicyV1,
} from '../../../../packages/api-v1/src/messaging/index.js'
import type { RuntimeProviderV1 } from '../../../../packages/api-v1/src/session/index.js'
import { AGENT_TOOLS_DSH_INGRESS_ID } from '../../../../packages/agent-tools/src/index.js'
import { DEFAULT_PERSONAL_SCOPE_ID } from '../../../../packages/organization/src/index.js'
import {
  composeM2Stack,
  createE2eFakeProvider,
  unwrapErr,
  unwrapOk,
  type ComposedM2Stack,
} from '../../support/compose.js'
import {
  FaultInjectingSessionRepository,
  SimulatedCrashError,
  makeDeferred,
  restartFromCrashSnapshot,
} from './harness.js'

const IMMEDIATE_POLICY: WakeupPolicyV1 = {
  id: 'cm-immediate',
  maxHops: 10,
  cooldownMs: 0,
  batchWindowMs: 0,
  perParticipantBudget: 20,
  budgetWindowMs: 60_000,
  queueWhenRunning: false,
}

async function seedMessagingAgents(stack: ComposedM2Stack): Promise<void> {
  const owner = await stack.authenticateOwner()
  unwrapOk(
    await owner.organization.command('commit', {
      requestId: asRequestId('cm-seed-org'),
      changes: [
        { kind: 'createParticipant', id: 'p_sender', participantKind: 'agent', name: 'Sender' },
        { kind: 'createParticipant', id: 'p_target', participantKind: 'agent', name: 'Target' },
        { kind: 'grantCapability', principalId: 'p_sender', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
        { kind: 'grantCapability', principalId: 'p_target', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
      ],
    }),
  )
  unwrapOk(
    await owner.organization.command('bindEndpoint', {
      requestId: asRequestId('cm-bind-sender'),
      participantId: 'p_sender',
      endpointRef: 'dsh:sender',
      primary: true,
    }),
  )
  unwrapOk(
    await owner.organization.command('bindEndpoint', {
      requestId: asRequestId('cm-bind-target'),
      participantId: 'p_target',
      endpointRef: 'dsh:target',
      primary: true,
    }),
  )
}

async function authDshAgent(stack: ComposedM2Stack, agent: string) {
  return unwrapOk(
    await stack.access.authenticate({
      kind: 'hostCall',
      ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
      context: { agent },
    }),
  )
}

/** Runs an `org.commit` crash-matrix row (before or after durable SQLite commit). */
export async function runOrgCommitCase(
  crashPoint: 'before-durable-commit' | 'after-durable-commit',
): Promise<void> {
  const stack = await composeM2Stack({ dirPrefix: `l8-cm-org-${crashPoint}` })
  let restarted: ComposedM2Stack | undefined
  try {
    const owner = await stack.authenticateOwner()

    if (crashPoint === 'before-durable-commit') {
      // Mid-transaction failure aborts before SQLite commit -> zero partial mutations persisted.
      const err = unwrapErr(
        await owner.organization.command('commit', {
          requestId: asRequestId('cm-org-abort'),
          changes: [
            { kind: 'createParticipant', id: 'p_atomic', participantKind: 'agent', name: 'Atomic' },
            { kind: 'createParticipant', id: 'p_atomic', participantKind: 'agent', name: 'Duplicate Triggers Rollback' },
          ],
        }),
      )
      expect(err.code).toBe('CONFLICT')

      restarted = await stack.restart()
      const owner2 = await restarted.authenticateOwner()
      const beforeRetry = unwrapOk(await owner2.organization.query('participants', {}))
      expect(beforeRetry.items.some(p => p.id === 'p_atomic')).toBe(false)

      // Retrying cleanly after restart commits exactly once.
      unwrapOk(
        await owner2.organization.command('commit', {
          requestId: asRequestId('cm-org-retry-ok'),
          changes: [{ kind: 'createParticipant', id: 'p_atomic', participantKind: 'agent', name: 'Atomic' }],
        }),
      )
      const afterRetry = unwrapOk(await owner2.organization.query('participants', {}))
      expect(afterRetry.items.filter(p => p.id === 'p_atomic')).toHaveLength(1)
      return
    }

    // after-durable-commit: commit persists in SQLite, host restarts before caller observes receipt.
    unwrapOk(
      await owner.organization.command('commit', {
        requestId: asRequestId('cm-org-committed'),
        changes: [{ kind: 'createParticipant', id: 'p_once', participantKind: 'agent', name: 'Once' }],
      }),
    )
    restarted = await stack.restart()
    const owner2 = await restarted.authenticateOwner()
    const replay = unwrapOk(
      await owner2.organization.command('commit', {
        requestId: asRequestId('cm-org-committed'),
        changes: [{ kind: 'createParticipant', id: 'p_once', participantKind: 'agent', name: 'Once' }],
      }),
    )
    expect(replay.replayed).toBe(true)
    const participants = unwrapOk(await owner2.organization.query('participants', {}))
    expect(participants.items.filter(p => p.id === 'p_once')).toHaveLength(1)
  } finally {
    if (restarted) await restarted.dispose({ removeDataDir: true })
    else await stack.dispose({ removeDataDir: true })
  }
}

/** Runs a `messaging.send` or `messaging.deliver` crash-matrix row around durable commits & external I/O. */
export async function runMessagingCase(
  mode:
    | 'after-send-commit-before-transport'
    | 'before-external-send'
    | 'after-external-send-before-receipt-commit'
    | 'mid-batch-peer-settle-rollback'
    | 'after-receipt-commit-before-ack',
): Promise<void> {
  let crashMidBatch = mode === 'mid-batch-peer-settle-rollback'
  const stack = await composeM2Stack({
    dirPrefix: `l8-cm-msg-${mode.slice(0, 12)}`,
    messaging: {
      retryDelayMs: 0,
      ...(crashMidBatch
        ? {
            onBeforeBatchPeerSettle: () => {
              if (crashMidBatch) {
                crashMidBatch = false
                throw new SimulatedCrashError('mid-batch-peer-settle')
              }
            },
          }
        : {}),
    },
  })
  let restarted: ComposedM2Stack | undefined
  let deliverCalls = 0
  let externalEffects = 0
  const statesAtDeliverEntry: Array<ReadonlyArray<string | undefined>> = []
  const reconcileMap = new Map<DeliveryId, DeliveryReceiptV1>()

  const makeTransport = (
    repoForProbe: ComposedM2Stack['msgRepo'],
    opts: { readonly throwBeforeEffect?: boolean; readonly throwAfterEffect?: boolean },
  ): EndpointTransportV1 => ({
    id: 'dsh',
    async deliver(_addr, batch): Promise<readonly MemberReceiptV1[]> {
      // Capture persisted state BEFORE any remote effect or throw to prove IN_DOUBT precedes external I/O.
      statesAtDeliverEntry.push(batch.members.map(m => repoForProbe.deliveryStatus(m.deliveryId)?.state))
      deliverCalls += 1
      if (opts.throwBeforeEffect) {
        throw new SimulatedCrashError('before-external-send')
      }
      externalEffects += batch.members.length
      if (opts.throwAfterEffect) {
        throw new SimulatedCrashError('after-external-send-before-receipt-commit')
      }
      return batch.members.map(m => ({
        deliveryId: m.deliveryId,
        receipt: { kind: 'delivered', externalReceiptId: `ext-${m.deliveryId}` },
      }))
    },
    async reconcile(deliveryId): Promise<DeliveryReceiptV1> {
      return reconcileMap.get(deliveryId) ?? { kind: 'in_doubt', reason: 'unknown' }
    },
  })

  try {
    await seedMessagingAgents(stack)
    const sender = await authDshAgent(stack, 'sender')
    const deliveryMode = mode === 'mid-batch-peer-settle-rollback' ? 'batch' : 'wake'

    const s1 = unwrapOk(
      await sender.messaging.command('send', {
        requestId: asRequestId(`cm-msg-1-${mode}`),
        to: 'p_target',
        scopeId: DEFAULT_PERSONAL_SCOPE_ID,
        kind: 'direct',
        content: [{ kind: 'text', text: 'payload 1' }],
        delivery: deliveryMode,
      }),
    )

    if (mode === 'after-send-commit-before-transport') {
      restarted = await stack.restart({ messaging: { retryDelayMs: 0 } })
      const sender2 = await authDshAgent(restarted, 'sender')
      const replay = unwrapOk(
        await sender2.messaging.command('send', {
          requestId: asRequestId(`cm-msg-1-${mode}`),
          to: 'p_target',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          kind: 'direct',
          content: [{ kind: 'text', text: 'payload 1' }],
          delivery: deliveryMode,
        }),
      )
      expect(replay.replayed).toBe(true)
      expect(replay.deliveryId).toBe(s1.deliveryId)
      expect(unwrapOk(await sender2.messaging.query('delivery', { deliveryId: s1.deliveryId })).state).toBe('accepted')

      restarted.msgRuntime.registry.register('wakeupPolicy', IMMEDIATE_POLICY)
      restarted.msgRuntime.registry.register('endpoint', makeTransport(restarted.msgRepo, {}))
      expect((await restarted.msgRuntime.worker.processOnce()).kind).toBe('delivered')
      expect(statesAtDeliverEntry).toEqual([['IN_DOUBT']])
      expect(deliverCalls).toBe(1)
      expect(externalEffects).toBe(1)
      expect(unwrapOk(await sender2.messaging.query('delivery', { deliveryId: s1.deliveryId })).state).toBe('delivered')
      return
    }

    let s2Id: DeliveryId | undefined
    if (mode === 'mid-batch-peer-settle-rollback') {
      const s2 = unwrapOk(
        await sender.messaging.command('send', {
          requestId: asRequestId(`cm-msg-2-${mode}`),
          to: 'p_target',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          kind: 'direct',
          content: [{ kind: 'text', text: 'payload 2' }],
          delivery: 'batch',
        }),
      )
      s2Id = s2.deliveryId
    }

    stack.msgRuntime.registry.register('wakeupPolicy', IMMEDIATE_POLICY)
    stack.msgRuntime.registry.register(
      'endpoint',
      makeTransport(stack.msgRepo, {
        throwBeforeEffect: mode === 'before-external-send',
        throwAfterEffect: mode === 'after-external-send-before-receipt-commit',
      }),
    )

    if (mode === 'mid-batch-peer-settle-rollback') {
      await expect(stack.msgRuntime.worker.processOnce()).rejects.toThrow(SimulatedCrashError)
    } else {
      await stack.msgRuntime.worker.processOnce()
    }

    // Prove every batch member was persisted IN_DOUBT BEFORE external transport I/O.
    expect(statesAtDeliverEntry).toHaveLength(1)
    expect(statesAtDeliverEntry[0]).toEqual(s2Id ? ['IN_DOUBT', 'IN_DOUBT'] : ['IN_DOUBT'])

    // Restart over the exact same SQLite DB.
    restarted = await stack.restart({ messaging: { retryDelayMs: 0 } })
    restarted.msgRuntime.registry.register('wakeupPolicy', IMMEDIATE_POLICY)
    restarted.msgRuntime.registry.register('endpoint', makeTransport(restarted.msgRepo, {}))
    const sender2 = await authDshAgent(restarted, 'sender')
    const target2 = await authDshAgent(restarted, 'target')

    if (mode === 'after-receipt-commit-before-ack') {
      expect(unwrapOk(await sender2.messaging.query('delivery', { deliveryId: s1.deliveryId })).state).toBe('delivered')
      expect((await restarted.msgRuntime.worker.processOnce()).kind).toBe('idle')
      expect(deliverCalls).toBe(1)
      expect(externalEffects).toBe(1)

      unwrapOk(await target2.messaging.command('ack', { requestId: asRequestId('cm-ack-1'), deliveryId: s1.deliveryId }))
      const ackReplay = unwrapOk(
        await target2.messaging.command('ack', { requestId: asRequestId('cm-ack-1'), deliveryId: s1.deliveryId }),
      )
      expect(ackReplay.replayed).toBe(true)
      expect(unwrapOk(await target2.messaging.query('delivery', { deliveryId: s1.deliveryId })).state).toBe('processed')
      return
    }

    // All uncertain external-send crashes persist IN_DOUBT and NEVER blindly resend on worker tick.
    expect(unwrapOk(await sender2.messaging.query('delivery', { deliveryId: s1.deliveryId })).state).toBe('IN_DOUBT')
    if (s2Id) {
      expect(unwrapOk(await sender2.messaging.query('delivery', { deliveryId: s2Id })).state).toBe('IN_DOUBT')
    }
    expect((await restarted.msgRuntime.worker.processOnce()).kind).toBe('idle')
    expect(deliverCalls).toBe(1)

    if (mode === 'before-external-send') {
      expect(externalEffects).toBe(0)
      // Uncertain retryable failure stays IN_DOUBT (never blindly resends); non-retryable settles to dead_letter.
      reconcileMap.set(s1.deliveryId, { kind: 'failed', retryable: true, errorCode: 'still-uncertain' })
      expect(await restarted.msgRuntime.worker.reconcileInDoubt()).toBe(0)
      expect(unwrapOk(await sender2.messaging.query('delivery', { deliveryId: s1.deliveryId })).state).toBe('IN_DOUBT')

      reconcileMap.set(s1.deliveryId, { kind: 'failed', retryable: false, errorCode: 'not-received-by-peer' })
      expect(await restarted.msgRuntime.worker.reconcileInDoubt()).toBe(1)
      expect(unwrapOk(await sender2.messaging.query('delivery', { deliveryId: s1.deliveryId })).state).toBe('dead_letter')
      expect(deliverCalls).toBe(1)
      expect(externalEffects).toBe(0)
      return
    }

    // Remote already applied the effect: reconcile settles to delivered without any duplicate send.
    const expectedRemote = s2Id ? 2 : 1
    expect(externalEffects).toBe(expectedRemote)
    reconcileMap.set(s1.deliveryId, { kind: 'delivered', externalReceiptId: 'ext-reconciled-1' })
    if (s2Id) reconcileMap.set(s2Id, { kind: 'delivered', externalReceiptId: 'ext-reconciled-2' })
    expect(await restarted.msgRuntime.worker.reconcileInDoubt()).toBe(expectedRemote)
    expect(unwrapOk(await sender2.messaging.query('delivery', { deliveryId: s1.deliveryId })).state).toBe('delivered')
    if (s2Id) {
      expect(unwrapOk(await sender2.messaging.query('delivery', { deliveryId: s2Id })).state).toBe('delivered')
    }
    expect(deliverCalls).toBe(1)
    expect(externalEffects).toBe(expectedRemote)
  } finally {
    if (restarted) await restarted.dispose({ removeDataDir: true })
    else await stack.dispose({ removeDataDir: true })
  }
}

/** Runs a `session.resolveRequest` or `session.send` crash-matrix row with snapshot-isolated recovery. */
export async function runSessionCommandCase(
  op: 'resolveRequest' | 'send',
  crashPoint:
    | 'after-reserve-before-dispatch'
    | 'after-dispatch-before-effect'
    | 'after-effect-before-settlement'
    | 'after-settlement',
): Promise<void> {
  const faultRepo = new FaultInjectingSessionRepository()
  const stack = await composeM2Stack({
    dirPrefix: `l8-cm-${op}-${crashPoint.slice(0, 12)}`,
    sessionRepository: faultRepo,
  })
  const prov = createE2eFakeProvider({ id: `fake:cm-${op}`, harness: 'cm', clock: stack.clock })
  let restarted: ComposedM2Stack | undefined

  const entered = makeDeferred()
  const hung = makeDeferred<CommandReceiptV1>()
  let dispatchCalls = 0
  let providerEffects = 0

  const wrappedProvider: RuntimeProviderV1 = {
    ...prov.provider,
    async execute(ref, cmd, opts): Promise<CommandReceiptV1> {
      if (cmd.kind === op) {
        dispatchCalls += 1
        if (crashPoint === 'after-dispatch-before-effect') {
          entered.resolve()
          return hung.promise
        }
        providerEffects += 1
        if (crashPoint === 'after-effect-before-settlement') {
          return { requestId: cmd.requestId, status: 'accepted' }
        }
      }
      return prov.provider.execute(ref, cmd, opts)
    },
  }

  try {
    await stack.registerProvider(wrappedProvider)
    const owner = await stack.authenticateOwner()

    const created = unwrapOk(
      await owner.session.command('create', {
        providerInstanceId: prov.providerId,
        requestId: asRequestId(`cm-create-${op}-${crashPoint}`),
        title: `Crash matrix ${op}`,
      }),
    )
    const ref = created.created?.sessionRef
    if (!ref) throw new Error('expected created sessionRef')

    const reqId = asRequestId(`cm-${op}-${crashPoint}`)
    const pendingReq =
      op === 'resolveRequest'
        ? prov.triggerPendingRequest(ref, {
            nativeRequestId: `nat-${crashPoint}`,
            actionDigest: `sha256:cm-${crashPoint}`,
            summary: 'Crash-matrix approval',
          })
        : undefined

    const invoke = (client: typeof owner, overrideReqId = reqId, deny = false) => {
      if (op === 'resolveRequest') {
        if (!pendingReq) throw new Error('expected pendingReq for resolveRequest')
        return client.session.command('resolveRequest', {
          sessionId: ref.id,
          requestId: overrideReqId,
          nativeRequestId: pendingReq.nativeRequestId,
          actionDigest: pendingReq.actionDigest,
          generation: pendingReq.generation,
          decision: { action: deny ? 'deny' : 'approve' },
        })
      }
      return client.session.command('send', {
        sessionId: ref.id,
        requestId: overrideReqId,
        content: deny ? 'different payload' : 'original payload',
      })
    }

    let danglingCall: Promise<unknown> | undefined
    if (crashPoint === 'after-reserve-before-dispatch') {
      faultRepo.armCrashBeforeWrite(crashPoint, r => r.record.requestId === reqId && r.record.state === 'dispatched')
      await expect(invoke(owner)).rejects.toThrow(SimulatedCrashError)
      expect(dispatchCalls).toBe(0)
      expect(providerEffects).toBe(0)
      expect(faultRepo.listLedger().find(r => r.record.requestId === reqId)?.record.state).toBe('reserved')
    } else if (crashPoint === 'after-dispatch-before-effect') {
      danglingCall = invoke(owner)
      await entered.promise
      expect(dispatchCalls).toBe(1)
      expect(providerEffects).toBe(0)
      expect(faultRepo.listLedger().find(r => r.record.requestId === reqId)?.record.state).toBe('dispatched')
    } else if (crashPoint === 'after-effect-before-settlement') {
      const res = unwrapOk(await invoke(owner))
      expect(res.state).toBe('dispatched')
      expect(providerEffects).toBe(1)
    } else {
      const res = unwrapOk(await invoke(owner))
      expect(res.state).toBe('completed')
      expect(providerEffects).toBe(1)
    }

    // Snapshot repository BEFORE cleanup so startup CommandLedger.recoverUnresolved() is tested
    // independently of provider disposal/re-registration, and assert status BEFORE registering provider.
    faultRepo.disarm()
    restarted = await restartFromCrashSnapshot(stack, [prov.providerId])
    const owner2 = await restarted.authenticateOwner()

    const expectedState = crashPoint === 'after-settlement' ? 'completed' : 'in-doubt'
    const expectedEffects =
      crashPoint === 'after-reserve-before-dispatch' || crashPoint === 'after-dispatch-before-effect' ? 0 : 1
    const expectedDispatches = crashPoint === 'after-reserve-before-dispatch' ? 0 : 1

    const status = unwrapOk(await owner2.session.query('commandStatus', { requestId: reqId }))
    expect(status.state).toBe(expectedState)

    // Simulate provider restart clearing volatile native pending requests and bumping generation.
    prov.bumpGeneration()
    await restarted.registerProvider(wrappedProvider)

    // Replaying exact same requestId + payload returns replay without re-executing provider.
    const replay = unwrapOk(await invoke(owner2))
    expect(replay.replayed).toBe(true)
    expect(replay.state).toBe(expectedState)
    expect(dispatchCalls).toBe(expectedDispatches)
    expect(providerEffects).toBe(expectedEffects)

    // Replaying same requestId with altered payload returns CONFLICT without re-executing provider.
    const conflict = unwrapErr(await invoke(owner2, reqId, true))
    expect(conflict.code).toBe('CONFLICT')
    expect(dispatchCalls).toBe(expectedDispatches)
    expect(providerEffects).toBe(expectedEffects)

    // Volatile native approval requests never survive restart: a fresh requestId is EXPIRED before dispatch.
    if (op === 'resolveRequest') {
      const freshAttempt = unwrapErr(await invoke(owner2, asRequestId(`${reqId}-fresh`)))
      expect(freshAttempt.code).toBe('EXPIRED')
      expect(dispatchCalls).toBe(expectedDispatches)
    }

    if (danglingCall) {
      hung.resolve({ requestId: asRequestId('abandoned'), status: 'in-doubt' })
      await danglingCall.catch(() => {})
    }
  } finally {
    prov.dispose()
    if (restarted) await restarted.dispose({ removeDataDir: true })
    else await stack.dispose({ removeDataDir: true })
  }
}
