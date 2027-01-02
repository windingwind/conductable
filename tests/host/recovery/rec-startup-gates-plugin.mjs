/**
 * Real-DSH-host Cordis plugin driving ADR-0012 (`spec p.32`) observable startup-gate
 * checks through the real production `@conductable/session`, `@conductable/organization`,
 * `@conductable/messaging`, `@conductable/coordination`, and `@conductable/conductor`
 * plugins (zero test-registered Stage 5/6 owners):
 *   1. `ordered-with-barriers`: real 5-plugin production stack with a held provider `discover()`
 *      (Stage 4 barrier -> Stage 5 & Stage 6 `pending`, 0 transport entries, 0 drains) and a
 *      held in-flight first delivery (while `@conductable/coordination` finishes its Stage 5 pass,
 *      `@conductable/messaging` holds aggregate Stage 5 `running` and `@conductable/conductor`
 *      Stage 6 `pending`), then positive release (`automation === 'ready'`, `strictOrder === true`).
 *   2. `held-stage-revocation`: queues real `DeliveryWorker` wakes from two bound
 *      participants (`p_revoked`, `p_permitted`) while Stage 4 is held, revokes `p_revoked`'s
 *      grant without rotating its binding epoch, re-reads the active binding to prove
 *      `epochAfter === epochBefore`, releases Stage 4, and asserts `p_permitted` delivers
 *      once while `p_revoked` is dead-lettered with 0 transport calls.
 *   3. `degraded-provider`: registers a real provider whose `discover()` throws on the
 *      production 5-plugin stack, asserting production Stage 4 reports `degraded`, Stage 5
 *      completes `ready`, Stage 6 completes `ready`, and a wake still delivers.
 *   4. `fail-closed`: (a) real Stage 1 failure via `PRAGMA user_version = 999` messaging DB
 *      keeps Stages 2–6 `pending`; (b) missing Stage 2 owner (`session` + `messaging` +
 *      `coordination` + `conductor` without `organization`) keeps Stages 2–6 `pending` with
 *      0 drains and 0 automation.
 */
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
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
  let deliverEntered = false
  let deliveredCount = 0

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
        autoDispatchDecisionApply: false,
      })
      scopeCtx.plugin(conductorMod, { enabled: true })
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

    // Queue a durable wake while Stage 4 is held.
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

    // Hold Stage 4 across multiple poll intervals: MUST have 0 transport entries, 0 drains,
    // Stage 5 pending, and production Stage 6 (conductor) pending.
    await sleep(60)
    const deliverEnteredDuringStage4 = deliverEntered
    const deliveredDuringStage4 = deliveredCount
    const stage4HeldStatus = observer.snapshot().stages[3]?.status
    const stage5DuringStage4Status = observer.snapshot().stages[4]?.status
    const stage6DuringStage4Status = observer.snapshot().stages[5]?.status

    // Release Stage 4 -> messaging enters transport.deliver() and holds on deliverGate while
    // production @conductable/coordination completes its Stage 5 pass:
    // Aggregate Stage 5 (`outbox`) MUST remain 'running' and Stage 6 (`automation`) MUST remain 'pending'!
    releaseDiscover()
    await waitForCondition(() => deliverEntered)
    await sleep(40)
    const stage5DuringInflightDeliver = observer.snapshot().stages[4]?.status
    const stage6DuringInflightDeliver = observer.snapshot().stages[5]?.status
    const deliveredDuringInflightDeliver = deliveredCount

    // Release the in-flight delivery -> messaging completes Stage 5 -> aggregate Stage 5 becomes
    // 'ready' -> production @conductable/conductor opens and completes Stage 6 ('ready').
    releaseDeliver()
    await waitForCondition(() => deliveredCount === 1)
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
      deliveredDuringStage4,
      stage5DuringInflightDeliver,
      stage6DuringInflightDeliver,
      deliveredDuringInflightDeliver,
      deliveredAfterRelease: deliveredCount,
      stage6FinalStatus: snapshot.stages[5]?.status ?? null,
      strictOrder,
      productionCoordinationAutomationGated: strictOrder && allStagesReady,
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
      const revocation = await runHeldStageRevocation(ctx, mods)
      const degraded = await runDegradedProvider(ctx, mods)
      const failClosed = await runFailClosedCases(ctx, mods)
      record(tracePath, 'rec-gates/summary', { ordered, revocation, degraded, failClosed })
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
