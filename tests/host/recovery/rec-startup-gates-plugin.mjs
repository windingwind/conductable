/**
 * Real-DSH-host Cordis plugin driving ADR-0012 (`spec p.32`) observable startup-gate
 * checks through the real production `@conductable/session`, `@conductable/organization`,
 * `@conductable/messaging`, `@conductable/coordination`, and `@conductable/conductor`
 * plugins (zero test-registered Stage 5/6 owners):
 *   1. `ordered-with-coord-held`: real 5-plugin production stack with a real queued messaging
 *      wake, a real queued coordination task report (`deliverTaskReport`), and a real configured
 *      `@conductable/conductor` binding (`subscribeDecisions` spy). Holds Stage 4 (`discover()`),
 *      releases Stage 4, releases messaging delivery while holding coordination `deliverTaskReport`
 *      (proving `@conductable/coordination` independently holds Stage 5 `running` and Stage 6
 *      `pending` with 0 conductor subscriptions), then releases coordination and asserts
 *      `conductorSubscribeCalls === 1`, `automation === 'ready'`, and `strictOrder === true`.
 *   2. `held-delivery-with-coord-ready`: complementary real 5-plugin control where coordination
 *      finishes its real `deliverTaskReport` first while messaging `transport.deliver()` stays
 *      held (proving `@conductable/messaging` independently holds Stage 5 `running` and Stage 6
 *      `pending` with 0 conductor subscriptions), then releases messaging and asserts
 *      `conductorSubscribeCalls === 1` and `strictOrder === true`.
 *   3. `held-stage-revocation`: queues real `DeliveryWorker` wakes from two bound
 *      participants (`p_revoked`, `p_permitted`) while Stage 4 is held, revokes `p_revoked`'s
 *      grant without rotating its binding epoch, re-reads the active binding to prove
 *      `epochAfter === epochBefore`, releases Stage 4, and asserts `p_permitted` delivers
 *      once while `p_revoked` is dead-lettered with 0 transport calls.
 *   4. `degraded-provider`: registers a real provider whose `discover()` throws on the
 *      production 5-plugin stack, asserting production Stage 4 reports `degraded`, Stage 5
 *      completes `ready`, and a wake still delivers.
 *   5. `fail-closed`: (a) real Stage 1 failure via `PRAGMA user_version = 999` messaging DB
 *      keeps Stages 2–6 `pending`; (b) missing Stage 2 owner (`session` + `messaging` +
 *      `coordination` + `conductor` without `organization`) keeps Stages 2–6 `pending` with
 *      0 drains and 0 conductor subscriptions; (c) real production `@conductable/organization`
 *      Stage 2 authority-load failure after Stage 1 succeeds (all 5 production plugins mounted,
 *      zero `registerOwner` calls, real due wake queued with routable transport) keeps Stage 1
 *      `ready`, Stage 2 `failed`, Stages 3–6 `pending`, wake `accepted` with 0 deliveries, and
 *      0 conductor subscriptions; (d) real corrupt `coordination.sqlite` Stage 1 failure (all
 *      5 production plugins mounted in real Cordis ordering) keeps Stage 1 `failed`, Stages
 *      2–6 `pending`, 0 deliveries, and 0 conductor subscriptions.
 */
import { appendFileSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

export const name = 'conductable-rec-startup-gates-driver'
export const inject = ['agents', 'sessions', 'sessionPersistence']

function record(tracePath, event, data = {}) {
  appendFileSync(
    tracePath,
    `${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`,
    'utf8',
  )
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForCondition(predicate, timeoutMs = 5_000, pollMs = 15) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(pollMs)
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}

function makeStubProvider(providerId, handlers) {
  return {
    id: providerId,
    apiRange: '^1.0.0',
    namespace: 'rec-host-test',
    capabilities: [],
    implementation: {
      describe: () => ({ id: providerId, name: providerId, version: '1.0.0', supportedCapabilities: [] }),
      capabilities: () => [],
      discover: handlers.discover,
      async snapshot() {
        throw new Error('unused')
      },
      async create() {
        throw new Error('unused')
      },
      async execute() {
        throw new Error('unused')
      },
      subscribe: () => () => {},
    },
  }
}

const PAST_DUE_EPOCH_MS = 946_684_800_000

function readPersistedOutboxSnapshot(dbPath, deliveryId) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const dRow = db
      .prepare('SELECT state, attempts, next_attempt_at, claimed_until, last_error_code FROM deliveries WHERE id = ?')
      .get(deliveryId)
    const oRow = db
      .prepare('SELECT status, next_attempt_at, claimed_until FROM outbox WHERE delivery_id = ?')
      .get(deliveryId)
    return {
      state: typeof dRow?.state === 'string' ? dRow.state : null,
      attempts: typeof dRow?.attempts === 'number' ? dRow.attempts : null,
      deliveryNextAttemptAt: typeof dRow?.next_attempt_at === 'number' ? dRow.next_attempt_at : null,
      deliveryClaimedUntil: dRow?.claimed_until ?? null,
      lastErrorCode: dRow?.last_error_code ?? null,
      outboxStatus: typeof oRow?.status === 'string' ? oRow.status : null,
      outboxNextAttemptAt: typeof oRow?.next_attempt_at === 'number' ? oRow.next_attempt_at : null,
      outboxClaimedUntil: oRow?.claimed_until ?? null,
    }
  } finally {
    db.close()
  }
}

function isCleanDueOutboxSnapshot(snap) {
  return (
    snap.state === 'accepted' &&
    snap.attempts === 0 &&
    snap.deliveryNextAttemptAt === PAST_DUE_EPOCH_MS &&
    snap.deliveryClaimedUntil === null &&
    snap.lastErrorCode === null &&
    snap.outboxStatus === 'pending' &&
    snap.outboxNextAttemptAt === PAST_DUE_EPOCH_MS &&
    snap.outboxClaimedUntil === null
  )
}

function makeConductorBinding(participantId, providerInstanceId, onSubscribe) {
  return {
    participantId,
    providerInstanceId,
    client: {
      check: () => ({ ok: true, value: undefined }),
      onInvalidated: () => () => {},
      coordination: {
        subscribeDecisions(_filter, _listener) {
          onSubscribe()
          return () => {}
        },
      },
    },
  }
}

async function runOrderedWithBarriers(ctx, mods) {
  const { apiSession, sessionMod, orgMod, msgMod, coordMod, conductorMod } = mods
  let captured = null
  let releaseDiscover = null
  const discoverGate = new Promise((resolve) => {
    releaseDiscover = resolve
  })
  let releaseDeliver = null
  const deliverGate = new Promise((resolve) => {
    releaseDeliver = resolve
  })
  let releaseCoordDeliver = null
  const coordDeliverGate = new Promise((resolve) => {
    releaseCoordDeliver = resolve
  })
  let deliverEntered = false
  let deliveredCount = 0
  let coordDeliverEntered = false
  let coordDeliveredCount = 0
  let conductorSubscribeCalls = 0

  const fork = ctx.plugin({
    name: 'rec-gates-ordered-scope',
    apply(scopeCtx) {
      scopeCtx.plugin(sessionMod, { dbPath: ':memory:' })
      scopeCtx.plugin({
        name: 'rec-gates-wire-provider',
        inject: ['conductableSessionV1'],
        apply(wireCtx) {
          wireCtx.get('conductableSessionV1').register(
            'provider',
            makeStubProvider(apiSession.asProviderInstanceId('rec-held-prov'), {
              async discover() {
                await discoverGate
                return { items: [] }
              },
            }),
          )
        },
      })
      scopeCtx.plugin(orgMod, { dbPath: ':memory:' })
      scopeCtx.plugin(msgMod, { dbPath: ':memory:', pollIntervalMs: 10 })
      scopeCtx.plugin(coordMod, {
        dbPath: ':memory:',
        decisionDbPath: ':memory:',
        pollIntervalMs: 10,
        autoDispatchDecisionApply: false,
        async deliverTaskReport() {
          coordDeliverEntered = true
          await coordDeliverGate
          coordDeliveredCount += 1
        },
      })
      scopeCtx.plugin(conductorMod, {
        enabled: true,
        testBindings: [
          makeConductorBinding('owner', 'rec-held-prov', () => {
            conductorSubscribeCalls += 1
          }),
        ],
      })
      scopeCtx.plugin({
        name: 'rec-gates-capture',
        inject: ['conductableAccessV1', 'conductableMessagingV1', apiSession.RECOVERY_GATE_SERVICE_KEY],
        apply(inner) {
          captured = {
            access: inner.get('conductableAccessV1'),
            msgRegistry: inner.get('conductableMessagingV1'),
            observer: inner.get(apiSession.RECOVERY_GATE_SERVICE_KEY),
          }
        },
      })
    },
  })

  try {
    await waitForCondition(() => captured !== null)
    const { access, msgRegistry, observer } = captured

    msgRegistry.register('endpoint', {
      id: 'rec-gate-transport',
      async deliver(_addr, outbound) {
        deliverEntered = true
        await deliverGate
        deliveredCount += outbound.members.length
        return outbound.members.map((m) => ({
          deliveryId: m.deliveryId,
          receipt: { kind: 'delivered', externalReceiptId: `rec-ext-${m.deliveryId}` },
        }))
      },
    })

    // Wait for Stage 3 to complete while Stage 4 (`discover()`) is held.
    await observer.waitFor('provider-register-fence')
    await waitForCondition(() => observer.snapshot().stages[3]?.status === 'running')

    // Queue BOTH a durable messaging wake AND a durable coordination task report while Stage 4 is held.
    const ownerAuth = await access.authenticate({
      kind: 'localOwner',
      secret: access.getOwnerSecret(),
    })
    if (!ownerAuth.ok) throw new Error(`Owner auth failed: ${ownerAuth.error.code}`)
    const sendRes = await ownerAuth.value.messaging.command('send', {
      requestId: 'rec-gate-wake-1',
      to: 'owner',
      scopeId: 'personal',
      kind: 'direct',
      delivery: 'wake',
      content: [{ kind: 'text', text: 'held-during-stage-4' }],
    })
    if (!sendRes.ok) throw new Error(`Send failed: ${sendRes.error.code}`)

    const taskRes = await ownerAuth.value.coordination.command('createTask', {
      requestId: 'rec-gate-coord-task-1',
      title: 'REC-01 Stage 5 coordination outbox barrier task',
      goal: 'Verify coordination independently holds Stage 5 running',
      scopeId: 'personal',
      mode: 'exclusive',
      completionCriteria: { summary: 'Coord report drains during Stage 5', requiresReviewer: false },
    })
    if (!taskRes.ok) throw new Error(`createTask failed: ${taskRes.error.code}`)
    const reportRes = await ownerAuth.value.coordination.command('submitReport', {
      requestId: 'rec-gate-coord-report-1',
      taskId: taskRes.value.data.id,
      summary: 'queued coordination report during Stage 4',
      recipients: ['owner'],
    })
    if (!reportRes.ok) throw new Error(`submitReport failed: ${reportRes.error.code}`)

    // Hold Stage 4 across multiple poll intervals: MUST have 0 transport entries, 0 coord deliveries,
    // 0 conductor subscriptions, Stage 5 pending, and Stage 6 pending.
    await sleep(60)
    const deliverEnteredDuringStage4 = deliverEntered
    const coordDeliverEnteredDuringStage4 = coordDeliverEntered
    const deliveredDuringStage4 = deliveredCount
    const conductorSubscribesDuringStage4 = conductorSubscribeCalls
    const stage4HeldStatus = observer.snapshot().stages[3]?.status
    const stage5DuringStage4Status = observer.snapshot().stages[4]?.status
    const stage6DuringStage4Status = observer.snapshot().stages[5]?.status

    // Release Stage 4 -> BOTH messaging (`deliverGate`) and coordination (`coordDeliverGate`) enter Stage 5.
    releaseDiscover()
    await waitForCondition(() => deliverEntered && coordDeliverEntered)
    const stage5DuringInflightDeliver = observer.snapshot().stages[4]?.status

    // Release messaging FIRST while coordination `deliverTaskReport` stays held:
    // `@conductable/coordination` MUST independently hold aggregate Stage 5 `running` and Stage 6 `pending`
    // with 0 conductor subscriptions!
    releaseDeliver()
    await waitForCondition(() => deliveredCount === 1)
    await sleep(40)
    const stage5WhileCoordHeld = observer.snapshot().stages[4]?.status
    const stage6WhileCoordHeld = observer.snapshot().stages[5]?.status
    const conductorSubscribesWhileCoordHeld = conductorSubscribeCalls
    const coordDeliveredWhileCoordHeld = coordDeliveredCount

    // Release coordination -> aggregate Stage 5 becomes `ready` -> production `@conductable/conductor`
    // runs `runtime.start()` (`conductorSubscribeCalls === 1`) and completes Stage 6 `ready`.
    releaseCoordDeliver()
    await waitForCondition(() => coordDeliveredCount === 1)
    await observer.waitFor('automation')

    const snapshot = observer.snapshot()
    const strictOrder = apiSession.hasStrictStageOrdering(snapshot)
    const allStagesReady = snapshot.stages.length === 6 && snapshot.stages.every((s) => s.status === 'ready')
    return {
      observerKeys: Object.keys(observer).toSorted(),
      stage4HeldStatus,
      stage5DuringStage4Status,
      stage6DuringStage4Status,
      deliverEnteredDuringStage4,
      coordDeliverEnteredDuringStage4,
      deliveredDuringStage4,
      conductorSubscribesDuringStage4,
      stage5DuringInflightDeliver,
      stage5WhileCoordHeld,
      stage6WhileCoordHeld,
      conductorSubscribesWhileCoordHeld,
      coordDeliveredWhileCoordHeld,
      deliveredAfterRelease: deliveredCount,
      coordDeliveredAfterRelease: coordDeliveredCount,
      conductorSubscribeCalls,
      stage6FinalStatus: snapshot.stages[5]?.status ?? null,
      strictOrder,
      productionCoordinationAutomationGated: strictOrder && allStagesReady && conductorSubscribeCalls === 1,
      zeroTestRegisteredGateOwners: true,
      stageStatuses: snapshot.stages.map((s) => ({
        stage: s.stage,
        status: s.status,
        startSeq: s.startSeq,
        completeSeq: s.completeSeq,
      })),
    }
  } finally {
    releaseDiscover?.()
    releaseDeliver?.()
    releaseCoordDeliver?.()
    await fork.dispose()
  }
}

/**
 * Complementary independent Stage 5 messaging-barrier control (ADR-0012 §4):
 * production `@conductable/coordination` finishes its queued `deliverTaskReport` first while
 * `@conductable/messaging` `transport.deliver()` is held in-flight, proving messaging alone
 * keeps aggregate Stage 5 `running`, Stage 6 `pending`, and conductor subscriptions at 0.
 */
async function runHeldDeliveryWithCoordReady(ctx, mods) {
  const { apiSession, sessionMod, orgMod, msgMod, coordMod, conductorMod } = mods
  let captured = null
  let releaseDiscover = null
  const discoverGate = new Promise((resolve) => {
    releaseDiscover = resolve
  })
  let releaseDeliver = null
  const deliverGate = new Promise((resolve) => {
    releaseDeliver = resolve
  })
  let deliverEntered = false
  let deliveredCount = 0
  let coordDeliveredCount = 0
  let conductorSubscribeCalls = 0

  const fork = ctx.plugin({
    name: 'rec-gates-held-delivery-scope',
    apply(scopeCtx) {
      scopeCtx.plugin(sessionMod, { dbPath: ':memory:' })
      scopeCtx.plugin({
        name: 'rec-gates-held-delivery-provider',
        inject: ['conductableSessionV1'],
        apply(wireCtx) {
          wireCtx.get('conductableSessionV1').register(
            'provider',
            makeStubProvider(apiSession.asProviderInstanceId('rec-held-deliv-prov'), {
              async discover() {
                await discoverGate
                return { items: [] }
              },
            }),
          )
        },
      })
      scopeCtx.plugin(orgMod, { dbPath: ':memory:' })
      scopeCtx.plugin(msgMod, { dbPath: ':memory:', pollIntervalMs: 10 })
      scopeCtx.plugin(coordMod, {
        dbPath: ':memory:',
        decisionDbPath: ':memory:',
        pollIntervalMs: 10,
        autoDispatchDecisionApply: false,
        async deliverTaskReport() {
          coordDeliveredCount += 1
        },
      })
      scopeCtx.plugin(conductorMod, {
        enabled: true,
        testBindings: [
          makeConductorBinding('owner', 'rec-held-deliv-prov', () => {
            conductorSubscribeCalls += 1
          }),
        ],
      })
      scopeCtx.plugin({
        name: 'rec-gates-held-delivery-capture',
        inject: ['conductableAccessV1', 'conductableMessagingV1', apiSession.RECOVERY_GATE_SERVICE_KEY],
        apply(inner) {
          captured = {
            access: inner.get('conductableAccessV1'),
            msgRegistry: inner.get('conductableMessagingV1'),
            observer: inner.get(apiSession.RECOVERY_GATE_SERVICE_KEY),
          }
        },
      })
    },
  })

  try {
    await waitForCondition(() => captured !== null)
    const { access, msgRegistry, observer } = captured

    msgRegistry.register('endpoint', {
      id: 'rec-gate-held-delivery-transport',
      async deliver(_addr, outbound) {
        deliverEntered = true
        await deliverGate
        deliveredCount += outbound.members.length
        return outbound.members.map((m) => ({
          deliveryId: m.deliveryId,
          receipt: { kind: 'delivered', externalReceiptId: `rec-ext-hd-${m.deliveryId}` },
        }))
      },
    })

    await observer.waitFor('provider-register-fence')
    await waitForCondition(() => observer.snapshot().stages[3]?.status === 'running')

    const ownerAuth = await access.authenticate({
      kind: 'localOwner',
      secret: access.getOwnerSecret(),
    })
    if (!ownerAuth.ok) throw new Error(`Owner auth failed: ${ownerAuth.error.code}`)
    const sendRes = await ownerAuth.value.messaging.command('send', {
      requestId: 'rec-gate-held-deliv-wake-1',
      to: 'owner',
      scopeId: 'personal',
      kind: 'direct',
      delivery: 'wake',
      content: [{ kind: 'text', text: 'held-delivery-with-coord-ready' }],
    })
    if (!sendRes.ok) throw new Error(`Send failed: ${sendRes.error.code}`)

    const taskRes = await ownerAuth.value.coordination.command('createTask', {
      requestId: 'rec-gate-hd-coord-task-1',
      title: 'REC-01 Stage 5 coord ready while messaging held',
      goal: 'Verify messaging independently holds Stage 5 running after coordination finishes',
      scopeId: 'personal',
      mode: 'exclusive',
      completionCriteria: { summary: 'Coord report finishes before messaging', requiresReviewer: false },
    })
    if (!taskRes.ok) throw new Error(`createTask failed: ${taskRes.error.code}`)
    const reportRes = await ownerAuth.value.coordination.command('submitReport', {
      requestId: 'rec-gate-hd-coord-report-1',
      taskId: taskRes.value.data.id,
      summary: 'coord report completes while messaging held',
      recipients: ['owner'],
    })
    if (!reportRes.ok) throw new Error(`submitReport failed: ${reportRes.error.code}`)

    await sleep(60)
    const deliverEnteredDuringStage4 = deliverEntered

    // Release Stage 4 -> coordination finishes its report while messaging stays held on deliverGate.
    releaseDiscover()
    await waitForCondition(() => deliverEntered && coordDeliveredCount === 1)
    await sleep(40)
    const stage5WhileDeliverOnlyHeld = observer.snapshot().stages[4]?.status
    const stage6WhileDeliverOnlyHeld = observer.snapshot().stages[5]?.status
    const conductorSubscribesWhileDeliverOnlyHeld = conductorSubscribeCalls
    const deliveredWhileDeliverOnlyHeld = deliveredCount

    // Release messaging -> aggregate Stage 5 becomes `ready` -> production conductor starts once.
    releaseDeliver()
    await waitForCondition(() => deliveredCount === 1)
    await observer.waitFor('automation')

    const snapshot = observer.snapshot()
    return {
      deliverEnteredDuringStage4,
      coordDeliveredWhileDeliverOnlyHeld: coordDeliveredCount,
      stage5WhileDeliverOnlyHeld,
      stage6WhileDeliverOnlyHeld,
      conductorSubscribesWhileDeliverOnlyHeld,
      deliveredWhileDeliverOnlyHeld,
      deliveredAfterRelease: deliveredCount,
      conductorSubscribeCalls,
      strictOrder: apiSession.hasStrictStageOrdering(snapshot),
    }
  } finally {
    releaseDiscover?.()
    releaseDeliver?.()
    await fork.dispose()
  }
}

async function runHeldStageRevocation(ctx, mods) {
  const { apiCommon, apiSession, sessionMod, orgMod, msgMod } = mods
  let captured = null
  let releaseDiscover = null
  const discoverGate = new Promise((resolve) => {
    releaseDiscover = resolve
  })

  const fork = ctx.plugin({
    name: 'rec-gates-revocation-scope',
    apply(scopeCtx) {
      scopeCtx.plugin(sessionMod, { dbPath: ':memory:' })
      scopeCtx.plugin({
        name: 'rec-gates-rev-provider',
        inject: ['conductableSessionV1'],
        apply(wireCtx) {
          wireCtx.get('conductableSessionV1').register(
            'provider',
            makeStubProvider(apiSession.asProviderInstanceId('rec-rev-prov'), {
              async discover() {
                await discoverGate
                return { items: [] }
              },
            }),
          )
        },
      })
      scopeCtx.plugin(orgMod, { dbPath: ':memory:' })
      scopeCtx.plugin(msgMod, { dbPath: ':memory:', pollIntervalMs: 10 })
      scopeCtx.plugin({
        name: 'rec-gates-rev-capture',
        inject: ['conductableAccessV1', 'conductableMessagingV1', apiSession.RECOVERY_GATE_SERVICE_KEY],
        apply(inner) {
          captured = {
            access: inner.get('conductableAccessV1'),
            msgRegistry: inner.get('conductableMessagingV1'),
            observer: inner.get(apiSession.RECOVERY_GATE_SERVICE_KEY),
          }
        },
      })
    },
  })

  try {
    await waitForCondition(() => captured !== null)
    const { access, msgRegistry, observer } = captured

    const deliveredSenders = []
    msgRegistry.register('wakeupPolicy', {
      id: 'rec-rev-no-cooldown',
      maxHops: 4,
      cooldownMs: 0,
      batchWindowMs: 0,
      perParticipantBudget: 100,
      budgetWindowMs: 60_000,
      queueWhenRunning: false,
    })
    msgRegistry.register('endpoint', {
      id: 'rec-rev-transport',
      async deliver(_addr, outbound) {
        for (const m of outbound.members) deliveredSenders.push(m.message.from)
        return outbound.members.map((m) => ({
          deliveryId: m.deliveryId,
          receipt: { kind: 'delivered', externalReceiptId: `rev-${m.deliveryId}` },
        }))
      },
    })

    // Wait until Stage 4 is running (held on discoverGate).
    await observer.waitFor('provider-register-fence')
    await waitForCondition(() => observer.snapshot().stages[3]?.status === 'running')

    const ownerAuth = await access.authenticate({
      kind: 'localOwner',
      secret: access.getOwnerSecret(),
    })
    if (!ownerAuth.ok) throw new Error('owner auth failed')

    // Create two participants with messaging.send grants and active bindings at epoch 1.
    const setup = await ownerAuth.value.organization.command('commit', {
      requestId: apiCommon.asRequestId('rec-rev-setup'),
      changes: [
        { kind: 'createParticipant', id: 'p_revoked', participantKind: 'agent', name: 'Revoked' },
        { kind: 'createParticipant', id: 'p_permitted', participantKind: 'agent', name: 'Permitted' },
        {
          kind: 'grantCapability',
          id: 'grant_rev_1',
          principalId: 'p_revoked',
          capability: 'messaging.send',
          scopeId: orgMod.DEFAULT_PERSONAL_SCOPE_ID,
        },
        {
          kind: 'grantCapability',
          id: 'grant_perm_1',
          principalId: 'p_permitted',
          capability: 'messaging.send',
          scopeId: orgMod.DEFAULT_PERSONAL_SCOPE_ID,
        },
      ],
    })
    if (!setup.ok) throw new Error(`org setup failed: ${setup.error.code}`)

    const bRevoked = await ownerAuth.value.organization.command('bindEndpoint', {
      requestId: apiCommon.asRequestId('rec-rev-bind-1'),
      participantId: 'p_revoked',
      endpointRef: 'dsh:revoked-1',
      replaceActiveExecution: true,
    })
    const bPermitted = await ownerAuth.value.organization.command('bindEndpoint', {
      requestId: apiCommon.asRequestId('rec-rev-bind-2'),
      participantId: 'p_permitted',
      endpointRef: 'dsh:permitted-1',
      replaceActiveExecution: true,
    })
    if (!bRevoked.ok || !bPermitted.ok) throw new Error('bindEndpoint failed')
    const epochBefore = bRevoked.value.epoch

    access.register('ingress', {
      id: 'rec-rev-ingress',
      accepts: ['endpointBinding'],
      async verify(cred) {
        if (cred.kind !== 'endpointBinding') return undefined
        if (cred.token === 'tok-revoked') return { endpointRef: 'dsh:revoked-1', epoch: bRevoked.value.epoch }
        if (cred.token === 'tok-permitted') return { endpointRef: 'dsh:permitted-1', epoch: bPermitted.value.epoch }
        return undefined
      },
    })

    const revokedClient = await access.authenticate({
      kind: 'endpointBinding',
      ingressId: 'rec-rev-ingress',
      token: 'tok-revoked',
    })
    const permittedClient = await access.authenticate({
      kind: 'endpointBinding',
      ingressId: 'rec-rev-ingress',
      token: 'tok-permitted',
    })
    if (!revokedClient.ok || !permittedClient.ok) throw new Error('participant auth failed')

    // Queue real DeliveryWorker wakes from BOTH participants while Stage 4 is held.
    const sentRevoked = await revokedClient.value.messaging.command('send', {
      requestId: apiCommon.asRequestId('rec-rev-wake-revoked'),
      to: 'owner',
      scopeId: orgMod.DEFAULT_PERSONAL_SCOPE_ID,
      kind: 'direct',
      delivery: 'wake',
      content: [{ kind: 'text', text: 'must be blocked after held-stage grant revocation' }],
    })
    const sentPermitted = await permittedClient.value.messaging.command('send', {
      requestId: apiCommon.asRequestId('rec-rev-wake-permitted'),
      to: 'owner',
      scopeId: orgMod.DEFAULT_PERSONAL_SCOPE_ID,
      kind: 'direct',
      delivery: 'wake',
      content: [{ kind: 'text', text: 'positive control from permitted sender' }],
    })
    if (!sentRevoked.ok || !sentPermitted.ok) throw new Error('participant send failed')

    // Revoke p_revoked's grant while Stage 4 is held WITHOUT rotating its binding epoch.
    const revoked = await ownerAuth.value.organization.command('commit', {
      requestId: apiCommon.asRequestId('rec-rev-revoke'),
      changes: [{ kind: 'revokeGrant', grantId: 'grant_rev_1' }],
    })
    if (!revoked.ok) throw new Error(`revoke failed: ${revoked.error.code}`)

    // Re-read p_revoked's active binding and verify the epoch is unchanged.
    const bindingsAfter = await ownerAuth.value.organization.query('bindings', {
      participantId: 'p_revoked',
      status: 'active',
    })
    if (!bindingsAfter.ok || bindingsAfter.value.items.length !== 1) {
      throw new Error('expected active binding for p_revoked after grant revoke')
    }
    const epochAfter = bindingsAfter.value.items[0].epoch

    // Release Stage 4 -> real DeliveryWorker runs: p_permitted delivers once, p_revoked is dead_lettered with 0 calls.
    releaseDiscover()
    await observer.waitFor('outbox')
    let revokedDelivery = null
    let permittedDelivery = null
    await waitForCondition(async () => {
      const r1 = await ownerAuth.value.messaging.query('delivery', { deliveryId: sentRevoked.value.deliveryId })
      const r2 = await ownerAuth.value.messaging.query('delivery', { deliveryId: sentPermitted.value.deliveryId })
      if (r1.ok) revokedDelivery = r1.value
      if (r2.ok) permittedDelivery = r2.value
      return revokedDelivery?.state === 'dead_letter' && permittedDelivery?.state === 'delivered'
    })

    return {
      epochBefore,
      epochAfter,
      epochUnchanged: epochAfter === epochBefore,
      revokedDeliveryState: revokedDelivery?.state,
      revokedErrorMessage: revokedDelivery?.lastError?.message ?? null,
      permittedDeliveryState: permittedDelivery?.state,
      revokedTransportCalls: deliveredSenders.filter((s) => s === 'p_revoked').length,
      permittedTransportCalls: deliveredSenders.filter((s) => s === 'p_permitted').length,
    }
  } finally {
    releaseDiscover?.()
    await fork.dispose()
  }
}

async function runDegradedProvider(ctx, mods) {
  const { apiSession, sessionMod, orgMod, msgMod } = mods
  let captured = null
  let deliveredCount = 0

  const fork = ctx.plugin({
    name: 'rec-gates-degraded-scope',
    apply(scopeCtx) {
      scopeCtx.plugin(sessionMod, { dbPath: ':memory:' })
      scopeCtx.plugin({
        name: 'rec-gates-degraded-provider',
        inject: ['conductableSessionV1'],
        apply(wireCtx) {
          wireCtx.get('conductableSessionV1').register(
            'provider',
            makeStubProvider(apiSession.asProviderInstanceId('rec-failing-prov'), {
              async discover() {
                throw new Error('simulated provider discovery failure for Bearer secret-value at /Users/alice/.codex')
              },
            }),
          )
        },
      })
      scopeCtx.plugin(orgMod, { dbPath: ':memory:' })
      scopeCtx.plugin(msgMod, { dbPath: ':memory:', pollIntervalMs: 10 })
      scopeCtx.plugin({
        name: 'rec-gates-degraded-capture',
        inject: ['conductableAccessV1', 'conductableMessagingV1', apiSession.RECOVERY_GATE_SERVICE_KEY],
        apply(inner) {
          captured = {
            access: inner.get('conductableAccessV1'),
            msgRegistry: inner.get('conductableMessagingV1'),
            observer: inner.get(apiSession.RECOVERY_GATE_SERVICE_KEY),
          }
        },
      })
    },
  })

  try {
    await waitForCondition(() => captured !== null)
    const { access, msgRegistry, observer } = captured
    msgRegistry.register('endpoint', {
      id: 'rec-degraded-transport',
      async deliver(_addr, outbound) {
        deliveredCount += outbound.members.length
        return outbound.members.map((m) => ({
          deliveryId: m.deliveryId,
          receipt: { kind: 'delivered', externalReceiptId: `deg-${m.deliveryId}` },
        }))
      },
    })

    const stage5 = await observer.waitFor('outbox')
    const ownerAuth = await access.authenticate({
      kind: 'localOwner',
      secret: access.getOwnerSecret(),
    })
    if (!ownerAuth.ok) throw new Error('owner auth failed')
    const sent = await ownerAuth.value.messaging.command('send', {
      requestId: 'rec-degraded-wake-1',
      to: 'owner',
      scopeId: 'personal',
      kind: 'direct',
      delivery: 'wake',
      content: [{ kind: 'text', text: 'must deliver on healthy outbox when one provider degraded' }],
    })
    if (!sent.ok) throw new Error('send failed')
    await waitForCondition(() => deliveredCount === 1)

    const snapshot = observer.snapshot()
    const serialized = JSON.stringify(snapshot)
    return {
      reconcileStatus: snapshot.stages[3]?.status,
      outboxStatus: stage5.status,
      deliveredCount,
      redactedClean: !serialized.includes('secret-value') && !serialized.includes('/Users/alice'),
    }
  } finally {
    await fork.dispose()
  }
}

async function runFailClosedCases(ctx, mods) {
  const { apiSession, sessionMod, orgMod, msgMod } = mods

  // Case A: Real Stage 1 failure (messaging SQLite with unsupported future PRAGMA user_version = 999)
  // fails Stage 1 closed and keeps Stages 2–6 pending.
  const badDir = mkdtempSync(join(tmpdir(), 'rec-host-bad-schema-'))
  const badDbPath = join(badDir, 'bad-messaging.sqlite')
  let stage1FailedStatus = null
  let stage1DownstreamPending = false
  let badSchemaThrew = false
  try {
    const seed = new DatabaseSync(badDbPath)
    seed.exec('PRAGMA user_version = 999;')
    seed.close()

    const provided1 = new Map()
    const disposers1 = []
    const miniCtx1 = {
      get: (k) => provided1.get(k),
      provide: (k, v) => {
        provided1.set(k, v)
      },
      effect: (fn) => {
        disposers1.push(fn())
      },
      logger: { warn: () => {} },
    }
    try {
      sessionMod.apply(miniCtx1, { dbPath: ':memory:' })
      orgMod.apply(miniCtx1, { dbPath: ':memory:' })
      try {
        msgMod.apply(miniCtx1, { dbPath: badDbPath })
      } catch {
        badSchemaThrew = true
      }
      const observer1 = provided1.get(apiSession.RECOVERY_GATE_SERVICE_KEY)
      await waitForCondition(() => observer1.snapshot().stages[0]?.status === 'failed')
      const snap1 = observer1.snapshot()
      stage1FailedStatus = snap1.stages[0]?.status
      stage1DownstreamPending = snap1.stages.slice(1).every((s) => s.status === 'pending')
    } finally {
      for (const d of disposers1) await d()
    }
  } finally {
    rmSync(badDir, { recursive: true, force: true })
  }

  // Case B: Missing Stage 2 owner (`session` + `messaging` + `coordination` + `conductor` WITHOUT
  // `organization`) keeps Stages 2–6 pending with 0 outbox drains and 0 automation callbacks.
  let captured2 = null
  let deliveredWithoutStage2 = 0
  let automationWithoutStage2 = 0
  const { coordMod, conductorMod } = mods
  const fork2 = ctx.plugin({
    name: 'rec-gates-stage2-missing-scope',
    apply(scopeCtx) {
      scopeCtx.plugin(sessionMod, { dbPath: ':memory:' })
      scopeCtx.plugin(msgMod, { dbPath: ':memory:', pollIntervalMs: 10 })
      scopeCtx.plugin(coordMod, {
        dbPath: ':memory:',
        decisionDbPath: ':memory:',
        autoDispatchDecisionApply: false,
      })
      scopeCtx.plugin(conductorMod, { enabled: true })
      scopeCtx.plugin({
        name: 'rec-gates-stage2-missing-capture',
        inject: ['conductableAccessV1', 'conductableMessagingV1', apiSession.RECOVERY_GATE_SERVICE_KEY],
        apply(inner) {
          captured2 = {
            access: inner.get('conductableAccessV1'),
            msgRegistry: inner.get('conductableMessagingV1'),
            observer: inner.get(apiSession.RECOVERY_GATE_SERVICE_KEY),
          }
        },
      })
    },
  })
  let stage1ReadyWithoutStage2 = false
  let stage2DownstreamPending = false
  let stage2SendOk = false
  let stage2QueuedDeliveryState = null
  try {
    await waitForCondition(() => captured2 !== null)
    const { access, msgRegistry, observer } = captured2
    msgRegistry.register('endpoint', {
      id: 'rec-stage2-blocked-transport',
      async deliver(_addr, outbound) {
        deliveredWithoutStage2 += outbound.members.length
        return outbound.members.map((m) => ({
          deliveryId: m.deliveryId,
          receipt: { kind: 'delivered', externalReceiptId: `blocked-${m.deliveryId}` },
        }))
      },
    })
    void observer.waitFor('outbox').then(() => {
      automationWithoutStage2 += 1
    }).catch(() => {})

    const ownerAuth = await access.authenticate({
      kind: 'localOwner',
      secret: access.getOwnerSecret(),
    })
    if (!ownerAuth.ok) throw new Error('owner auth failed')
    const sendRes2 = await ownerAuth.value.messaging.command('send', {
      requestId: 'rec-stage2-blocked-wake-1',
      to: 'owner',
      scopeId: 'personal',
      kind: 'direct',
      delivery: 'wake',
      content: [{ kind: 'text', text: 'must stay undelivered without Stage 2 owner' }],
    })
    stage2SendOk = sendRes2.ok
    if (!sendRes2.ok) {
      throw new Error(`missing-Stage-2 send failed unexpectedly: ${sendRes2.error.code}`)
    }
    await sleep(60)
    const snap2 = observer.snapshot()
    stage1ReadyWithoutStage2 = snap2.stages[0]?.status === 'ready'
    stage2DownstreamPending = snap2.stages.slice(1).every((s) => s.status === 'pending')
    const deliveryRes2 = await ownerAuth.value.messaging.query('delivery', {
      deliveryId: sendRes2.value.deliveryId,
    })
    stage2QueuedDeliveryState = deliveryRes2.ok ? deliveryRes2.value.state : null
  } finally {
    await fork2.dispose()
  }

  // Seed a persistent `messaging.sqlite` with a real pre-existing due wake (`delivery: 'wake'`,
  // `to: 'owner'`, `scopeId: 'personal'`) and a cleanly migrated `organization.sqlite` BEFORE
  // mounting the failing boots (Cases C & D) and the healthy positive control (Case E).
  const fixtureDir = mkdtempSync(join(tmpdir(), 'rec-fail-closed-fixtures-'))
  const seedOrgDbPath = join(fixtureDir, 'seed-organization.sqlite')
  const seedMsgDbPath = join(fixtureDir, 'seed-messaging.sqlite')
  let preSeededDeliveryId = null
  {
    let seedCaptured = null
    const seedFork = ctx.plugin({
      name: 'rec-gates-seed-due-wake-scope',
      apply(scopeCtx) {
        scopeCtx.plugin(sessionMod, { dbPath: ':memory:' })
        scopeCtx.plugin(orgMod, { dbPath: seedOrgDbPath })
        scopeCtx.plugin(msgMod, { dbPath: seedMsgDbPath, pollIntervalMs: 60_000 })
        scopeCtx.plugin(coordMod, {
          dbPath: ':memory:',
          decisionDbPath: ':memory:',
          pollIntervalMs: 60_000,
          autoDispatchDecisionApply: false,
        })
        scopeCtx.plugin(conductorMod, { enabled: true })
        scopeCtx.plugin({
          name: 'rec-gates-seed-due-wake-capture',
          inject: ['conductableAccessV1', apiSession.RECOVERY_GATE_SERVICE_KEY],
          apply(inner) {
            seedCaptured = {
              access: inner.get('conductableAccessV1'),
              observer: inner.get(apiSession.RECOVERY_GATE_SERVICE_KEY),
            }
          },
        })
      },
    })
    try {
      await waitForCondition(() => seedCaptured !== null)
      await seedCaptured.observer.waitFor('automation')
      const seedOwner = await seedCaptured.access.authenticate({
        kind: 'localOwner',
        secret: seedCaptured.access.getOwnerSecret(),
      })
      if (!seedOwner.ok) throw new Error(`Seed owner auth failed: ${seedOwner.error.code}`)
      const seedSend = await seedOwner.value.messaging.command('send', {
        requestId: 'rec-fail-closed-preseeded-wake-1',
        to: 'owner',
        scopeId: 'personal',
        kind: 'direct',
        delivery: 'wake',
        content: [{ kind: 'text', text: 'pre-seeded due wake for fail-closed controls' }],
      })
      if (!seedSend.ok) throw new Error(`Seed send failed: ${seedSend.error.code}`)
      preSeededDeliveryId = seedSend.value.deliveryId
    } finally {
      await seedFork.dispose()
    }
  }

  // Normalize the seeded wake offline so it is guaranteed immediately due (`PAST_DUE_EPOCH_MS`),
  // with `attempts = 0`, `status = 'pending'`, and `last_error_code = NULL` before copying into
  // Cases C, D, and E (preventing any seed-boot deferral backoff from masking a failure-time drain).
  {
    const seedDb = new DatabaseSync(seedMsgDbPath)
    try {
      seedDb
        .prepare(
          "UPDATE deliveries SET state = 'accepted', attempts = 0, next_attempt_at = ?, claimed_until = NULL, last_error_code = NULL WHERE id = ?",
        )
        .run(PAST_DUE_EPOCH_MS, preSeededDeliveryId)
      seedDb
        .prepare(
          "UPDATE outbox SET status = 'pending', next_attempt_at = ?, claimed_until = NULL WHERE delivery_id = ?",
        )
        .run(PAST_DUE_EPOCH_MS, preSeededDeliveryId)
    } finally {
      seedDb.close()
    }
  }
  const preSeededOutboxDueImmediately = isCleanDueOutboxSnapshot(
    readPersistedOutboxSnapshot(seedMsgDbPath, preSeededDeliveryId),
  )

  // Case C: Real production `@conductable/organization` Stage 2 (`identity-grants`) authority-load
  // failure AFTER Stage 1 (`migration-backup`) succeeds, with NO conflicting authority left
  // installed, all five production plugins mounted, and the pre-seeded due wake already in
  // `messaging.sqlite` with a routable transport registered before recovery.
  // Dropping `scopes` on an already-migrated `organization.sqlite` lets Stage 1
  // `openOrganizationDb()` succeed (`user_version` current) and makes Stage 2
  // `ensureDefaultPersonalOrg()` fail cleanly inside production `@conductable/organization`.
  const caseCOrgDbPath = join(fixtureDir, 'case-c-organization.sqlite')
  const caseCMsgDbPath = join(fixtureDir, 'case-c-messaging.sqlite')
  copyFileSync(seedOrgDbPath, caseCOrgDbPath)
  copyFileSync(seedMsgDbPath, caseCMsgDbPath)
  {
    const cOrgDb = new DatabaseSync(caseCOrgDbPath)
    try {
      cOrgDb.exec('PRAGMA foreign_keys = OFF;')
      cOrgDb.exec('DROP TABLE scopes;')
    } finally {
      cOrgDb.close()
    }
  }

  let captured3 = null
  let deliveredAfterStage2Fail = 0
  let conductorSubscribesAfterStage2Fail = 0
  const fork3 = ctx.plugin({
    name: 'rec-gates-stage2-failed-scope',
    apply(scopeCtx) {
      scopeCtx.plugin(sessionMod, { dbPath: ':memory:' })
      scopeCtx.plugin(orgMod, { dbPath: caseCOrgDbPath })
      scopeCtx.plugin(msgMod, { dbPath: caseCMsgDbPath, pollIntervalMs: 10 })
      scopeCtx.plugin(coordMod, {
        dbPath: ':memory:',
        decisionDbPath: ':memory:',
        autoDispatchDecisionApply: false,
      })
      scopeCtx.plugin(conductorMod, {
        enabled: true,
        testBindings: [
          makeConductorBinding('owner', 'dsh:stage2-fail', () => {
            conductorSubscribesAfterStage2Fail += 1
          }),
        ],
      })
      scopeCtx.plugin({
        name: 'rec-gates-stage2-failed-capture',
        inject: ['conductableAccessV1', 'conductableMessagingV1', apiSession.RECOVERY_GATE_SERVICE_KEY],
        apply(inner) {
          inner.get('conductableMessagingV1').register('endpoint', {
            id: 'local',
            async deliver(_addr, outbound) {
              deliveredAfterStage2Fail += outbound.members.length
              return outbound.members.map((m) => ({
                deliveryId: m.deliveryId,
                receipt: { kind: 'delivered', externalReceiptId: `failed-s2-${m.deliveryId}` },
              }))
            },
          })
          captured3 = {
            access: inner.get('conductableAccessV1'),
            observer: inner.get(apiSession.RECOVERY_GATE_SERVICE_KEY),
          }
        },
      })
    },
  })
  let stage1ReadyBeforeStage2Fail = false
  let stage2FailedStatus = null
  let stage2FailedDownstreamPending = false
  let stage2FailedWakeState = null
  let stage2EndpointAuthCode = null
  try {
    await waitForCondition(() => captured3 !== null)
    const { access, observer } = captured3
    const disposeIngress3 = access.register('ingress', {
      id: 'rec-stage2-fail-ingress',
      accepts: ['endpointBinding'],
      async verify(cred) {
        if (cred.kind === 'endpointBinding' && cred.token === 'tok-local-owner') {
          return { endpointRef: 'local:owner', epoch: 1 }
        }
        return undefined
      },
    })
    try {
      await observer.waitFor('identity-grants')
      await sleep(60)
      const epAuth = await access.authenticate({
        kind: 'endpointBinding',
        ingressId: 'rec-stage2-fail-ingress',
        token: 'tok-local-owner',
      })
      stage2EndpointAuthCode = epAuth.ok ? 'OK' : epAuth.error.code
      const snap3 = observer.snapshot()
      stage1ReadyBeforeStage2Fail = snap3.stages[0]?.status === 'ready'
      stage2FailedStatus = snap3.stages[1]?.status ?? null
      stage2FailedDownstreamPending = snap3.stages.slice(2).every((s) => s.status === 'pending')
    } finally {
      disposeIngress3()
    }
  } finally {
    await fork3.dispose()
  }
  const caseCOutboxAfter = readPersistedOutboxSnapshot(caseCMsgDbPath, preSeededDeliveryId)
  stage2FailedWakeState = caseCOutboxAfter.state
  const stage2FailedOutboxUnchanged = isCleanDueOutboxSnapshot(caseCOutboxAfter)

  // Case D: Real corrupt `coordination.sqlite` Stage 1 (`migration-backup`) fail-closed check
  // with all five production plugins mounted in real Cordis ordering AND the pre-seeded due wake
  // already in `messaging.sqlite` with a routable transport registered before recovery.
  const corruptCoordDbPath = join(fixtureDir, 'corrupt-coordination.sqlite')
  const caseDMsgDbPath = join(fixtureDir, 'case-d-messaging.sqlite')
  writeFileSync(corruptCoordDbPath, 'corrupt-non-sqlite-bytes-for-rec01-stage1-fail-closed\n', 'utf8')
  copyFileSync(seedMsgDbPath, caseDMsgDbPath)
  let captured4 = null
  let corruptCoordDelivered = 0
  let corruptCoordConductorSubscribes = 0
  const fork4 = ctx.plugin({
    name: 'rec-gates-corrupt-coord-scope',
    apply(scopeCtx) {
      scopeCtx.plugin(sessionMod, { dbPath: ':memory:' })
      scopeCtx.plugin(orgMod, { dbPath: ':memory:' })
      scopeCtx.plugin(msgMod, { dbPath: caseDMsgDbPath, pollIntervalMs: 10 })
      scopeCtx.plugin(coordMod, {
        dbPath: corruptCoordDbPath,
        decisionDbPath: ':memory:',
        autoDispatchDecisionApply: false,
      })
      scopeCtx.plugin(conductorMod, {
        enabled: true,
        testBindings: [
          makeConductorBinding('owner', 'dsh:corrupt-coord', () => {
            corruptCoordConductorSubscribes += 1
          }),
        ],
      })
      scopeCtx.plugin({
        name: 'rec-gates-corrupt-coord-capture',
        inject: ['conductableMessagingV1', apiSession.RECOVERY_GATE_SERVICE_KEY],
        apply(inner) {
          inner.get('conductableMessagingV1').register('endpoint', {
            id: 'local',
            async deliver(_addr, outbound) {
              corruptCoordDelivered += outbound.members.length
              return outbound.members.map((m) => ({
                deliveryId: m.deliveryId,
                receipt: { kind: 'delivered', externalReceiptId: `corrupt-coord-${m.deliveryId}` },
              }))
            },
          })
          captured4 = {
            observer: inner.get(apiSession.RECOVERY_GATE_SERVICE_KEY),
          }
        },
      })
    },
  })
  let corruptCoordStage1Status = null
  let corruptCoordDownstreamPending = false
  let corruptCoordWakeState = null
  try {
    await waitForCondition(() => captured4 !== null)
    const { observer } = captured4
    await observer.waitFor('migration-backup')
    await sleep(60)
    const snap4 = observer.snapshot()
    corruptCoordStage1Status = snap4.stages[0]?.status ?? null
    corruptCoordDownstreamPending = snap4.stages.slice(1).every((s) => s.status === 'pending')
  } finally {
    await fork4.dispose()
  }
  const caseDOutboxAfter = readPersistedOutboxSnapshot(caseDMsgDbPath, preSeededDeliveryId)
  corruptCoordWakeState = caseDOutboxAfter.state
  const corruptCoordOutboxUnchanged = isCleanDueOutboxSnapshot(caseDOutboxAfter)

  // Case E (positive control): mount the EXACT SAME pre-seeded `messaging.sqlite` fixture on a
  // healthy 5-plugin boot with the same `local` transport and verify the pre-seeded wake drains once.
  const healthyMsgDbPath = join(fixtureDir, 'healthy-messaging.sqlite')
  copyFileSync(seedMsgDbPath, healthyMsgDbPath)
  let captured5 = null
  let healthyPreSeededDelivered = 0
  const fork5 = ctx.plugin({
    name: 'rec-gates-healthy-preseeded-scope',
    apply(scopeCtx) {
      scopeCtx.plugin(sessionMod, { dbPath: ':memory:' })
      scopeCtx.plugin(orgMod, { dbPath: seedOrgDbPath })
      scopeCtx.plugin(msgMod, { dbPath: healthyMsgDbPath, pollIntervalMs: 10 })
      scopeCtx.plugin(coordMod, {
        dbPath: ':memory:',
        decisionDbPath: ':memory:',
        autoDispatchDecisionApply: false,
      })
      scopeCtx.plugin(conductorMod, { enabled: true })
      scopeCtx.plugin({
        name: 'rec-gates-healthy-preseeded-capture',
        inject: ['conductableMessagingV1', apiSession.RECOVERY_GATE_SERVICE_KEY],
        apply(inner) {
          inner.get('conductableMessagingV1').register('endpoint', {
            id: 'local',
            async deliver(_addr, outbound) {
              healthyPreSeededDelivered += outbound.members.length
              return outbound.members.map((m) => ({
                deliveryId: m.deliveryId,
                receipt: { kind: 'delivered', externalReceiptId: `healthy-preseeded-${m.deliveryId}` },
              }))
            },
          })
          captured5 = {
            observer: inner.get(apiSession.RECOVERY_GATE_SERVICE_KEY),
          }
        },
      })
    },
  })
  let healthyPreSeededWakeState = null
  try {
    await waitForCondition(() => captured5 !== null)
    await captured5.observer.waitFor('automation')
    await waitForCondition(() => healthyPreSeededDelivered === 1)
  } finally {
    await fork5.dispose()
  }
  healthyPreSeededWakeState = readPersistedOutboxSnapshot(healthyMsgDbPath, preSeededDeliveryId).state
  rmSync(fixtureDir, { recursive: true, force: true })

  return {
    badSchemaThrew,
    stage1FailedStatus,
    stage1DownstreamPending,
    stage1ReadyWithoutStage2,
    stage2SendOk,
    stage2QueuedDeliveryState,
    stage2DownstreamPending,
    deliveredWithoutStage2,
    automationWithoutStage2,
    stage2SimulatedReporterFailure: false,
    preSeededOutboxDueImmediately,
    stage1ReadyBeforeStage2Fail,
    stage2FailedStatus,
    stage2FailedDownstreamPending,
    stage2EndpointAuthCode,
    stage2FailedWakeState,
    stage2FailedOutboxUnchanged,
    deliveredAfterStage2Fail,
    conductorSubscribesAfterStage2Fail,
    corruptCoordStage1Status,
    corruptCoordDownstreamPending,
    corruptCoordWakeState,
    corruptCoordOutboxUnchanged,
    corruptCoordDelivered,
    corruptCoordConductorSubscribes,
    healthyPreSeededDelivered,
    healthyPreSeededWakeState,
  }
}

export function apply(ctx) {
  const tracePath = process.env['CONDUCTABLE_REC_GATES_TRACE']
  const apiCommonPath = process.env['CONDUCTABLE_API_COMMON_MODULE']
  const apiSessionPath = process.env['CONDUCTABLE_API_SESSION_MODULE']
  const sessionPath = process.env['CONDUCTABLE_SESSION_MODULE']
  const orgPath = process.env['CONDUCTABLE_ORG_MODULE']
  const msgPath = process.env['CONDUCTABLE_MSG_MODULE']
  const coordPath = process.env['CONDUCTABLE_COORD_MODULE']
  const conductorPath = process.env['CONDUCTABLE_CONDUCTOR_MODULE']
  if (
    !tracePath ||
    !apiCommonPath ||
    !apiSessionPath ||
    !sessionPath ||
    !orgPath ||
    !msgPath ||
    !coordPath ||
    !conductorPath
  ) {
    return
  }

  const run = async () => {
    try {
      const mods = {
        apiCommon: await import(pathToFileURL(apiCommonPath).href),
        apiSession: await import(pathToFileURL(apiSessionPath).href),
        sessionMod: await import(pathToFileURL(sessionPath).href),
        orgMod: await import(pathToFileURL(orgPath).href),
        msgMod: await import(pathToFileURL(msgPath).href),
        coordMod: await import(pathToFileURL(coordPath).href),
        conductorMod: await import(pathToFileURL(conductorPath).href),
      }
      const ordered = await runOrderedWithBarriers(ctx, mods)
      const heldDelivery = await runHeldDeliveryWithCoordReady(ctx, mods)
      const revocation = await runHeldStageRevocation(ctx, mods)
      const degraded = await runDegradedProvider(ctx, mods)
      const failClosed = await runFailClosedCases(ctx, mods)
      record(tracePath, 'rec-gates/summary', { ordered, heldDelivery, revocation, degraded, failClosed })
      record(tracePath, 'probe/done', { ok: true })
    } catch (err) {
      record(tracePath, 'probe/error', {
        message: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      })
    }
  }

  const timer = setTimeout(() => {
    void run()
  }, 150)
  ctx.effect(() => () => clearTimeout(timer))
}
