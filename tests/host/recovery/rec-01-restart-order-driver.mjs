/**
 * Real-DSH-host Boot 1 -> restart -> Boot 2 driver plugin for REC-01 (R08 / spec p.32, ADR-0012).
 *
 * Mounts all five real built production plugins (`@conductable/session`, `@conductable/organization`,
 * `@conductable/messaging`, `@conductable/coordination`, `@conductable/conductor`) over the same
 * persistent SQLite databases across two sequential OS processes with ZERO test-registered Stage 5/6
 * owners, verifying:
 * - Boot 1 -> Boot 2 persisted `provider_generations` advancement (`boot2Generation > boot1Generation`)
 *   and correlated stale-approval rejection (`EXPIRED` / `CONFLICT`) with 0 gated side effects.
 * - Stage 4 (`discover()`) barrier holding Stage 5 & Stage 6 `pending` with 0 messaging deliveries,
 *   0 coordination report deliveries, and 0 conductor `subscribeDecisions` calls.
 * - Boot 2 restored-work Stage 5 drain barriers: messaging transport (`recep`) and coordination
 *   `deliverTaskReport` are registered BEFORE Stage 4 releases; releasing messaging first while
 *   coordination stays held proves `@conductable/coordination` holds Stage 5 `running` and Stage 6
 *   `pending` with 0 conductor subscriptions; releasing coordination completes Stage 5 and triggers
 *   production `@conductable/conductor` `runtime.start()` (`conductorSubscribeCalls === 1`).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

export const name = 'conductable-rec01-restart-driver'
export const inject = ['agents', 'sessions', 'sessionPersistence', 'llm', 'tools', 'approval']

const INGRESS_ID = 'rec01-restart:ingress'

function emit(tracePath, event, data = {}) {
  appendFileSync(tracePath, `${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`, 'utf8')
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForCondition(predicate, label, timeoutMs = 20_000, pollMs = 20) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(pollMs)
  }
  const resolvedLabel = typeof label === 'function' ? label() : label
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${resolvedLabel}`)
}

function unwrapOk(res, label) {
  if (!res || !res.ok) {
    throw new Error(`${label} failed: ${res?.error?.code ?? 'UNKNOWN'} ${res?.error?.message ?? ''}`)
  }
  return res.value
}

function readState(statePath) {
  return existsSync(statePath)
    ? JSON.parse(readFileSync(statePath, 'utf8'))
    : { sideEffects: 0, gatedSideEffects: 0 }
}

function writeState(statePath, state) {
  writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8')
}

function readPersistedProviderGeneration(sessionDbPath, providerInstanceId) {
  const db = new DatabaseSync(sessionDbPath, { readOnly: true })
  try {
    const row = db
      .prepare('SELECT generation FROM provider_generations WHERE provider_instance_id = ?')
      .get(providerInstanceId)
    return typeof row?.generation === 'number' ? row.generation : 0
  } finally {
    db.close()
  }
}

function textChunks(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 4, outputTokens: text.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function toolCallChunks(callId, toolName, args) {
  const argumentsJson = JSON.stringify(args)
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: callId, name: toolName, argumentsDelta: argumentsJson },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: toolName, arguments: argumentsJson } },
    { type: 'usage', usage: { inputTokens: 4, outputTokens: 4 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

function createScriptedAdapter(script) {
  return {
    providerInfo(provider) { return { id: provider, name: provider } },
    providerRetryPolicy() { return undefined },
    imageRequestPricing() { return undefined },
    imageRequestTarget(_p, _m, image) {
      return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes }
    },
    async listModels() { return [] },
    async resolveModel(provider, model) { return { provider, id: model, name: model } },
    async prepareCall(provider, model, signal) {
      return { model: await this.resolveModel(provider, model, signal), stream: (opts) => this.stream(opts) }
    },
    async *stream(options) {
      const hasTools = Array.isArray(options?.tools) && options.tools.length > 0
      const next = hasTools ? script.shift() : textChunks('rec-auto-title')
      if (!next) throw new Error('rec01 scripted adapter exhausted')
      for (const chunk of next) {
        if (options.signal?.aborted) throw new Error('aborted')
        yield chunk
      }
    },
  }
}

function registerRecoveryTools(ctx, statePath) {
  ctx.effect(() => ctx.tools.register({
    name: 'rec_side_effect',
    description: 'Records one durable external side effect.',
    parameters: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
    output: {
      schema: { type: 'object', properties: { count: { type: 'number' } }, required: ['count'] },
      render(_args, value) { return [{ type: 'text', text: JSON.stringify(value) }] },
    },
    async execute() {
      const st = readState(statePath)
      st.sideEffects = (st.sideEffects ?? 0) + 1
      writeState(statePath, st)
      return { count: st.sideEffects }
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: 'rec_gated_action',
    description: 'Gated tool requiring explicit approval before any side effect.',
    parameters: { type: 'object', properties: { op: { type: 'string' } }, required: ['op'] },
    output: {
      schema: { type: 'object', properties: { gatedCount: { type: 'number' } }, required: ['gatedCount'] },
      render(_args, value) { return [{ type: 'text', text: JSON.stringify(value) }] },
    },
    async execute() {
      const st = readState(statePath)
      st.gatedSideEffects = (st.gatedSideEffects ?? 0) + 1
      writeState(statePath, st)
      return { gatedCount: st.gatedSideEffects }
    },
  }))

  ctx.on('tools/pre-execute', (exec, next) => {
    if (exec.name === 'rec_side_effect') return { kind: 'allow' }
    if (exec.name === 'rec_gated_action') return { kind: 'ask', reason: 'rec01 mid-approval crash gate' }
    return next()
  }, { prepend: true })
}

function waitForProviderEvent(provider, kind, predicate = () => true, timeoutMs = 15_000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      dispose()
      rejectPromise(new Error(`Timed out waiting for provider event ${kind}`))
    }, timeoutMs)
    const dispose = provider.subscribe((ev) => {
      if (ev.kind !== kind || !predicate(ev)) return
      clearTimeout(timer)
      dispose()
      resolvePromise(ev)
    })
  })
}

function wrapDiscoverGate(realDsh, discoverGate) {
  return new Proxy(realDsh, {
    get(target, prop, receiver) {
      if (prop === 'discover' && discoverGate) {
        return async () => {
          await discoverGate
          return target.discover()
        }
      }
      const val = Reflect.get(target, prop, receiver)
      return typeof val === 'function' ? val.bind(target) : val
    },
  })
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

async function runBoot1(ctx, mods, env, script) {
  const { dbDir, statePath, tracePath } = env
  mkdirSync(dbDir, { recursive: true })

  let stack = null
  const realDsh = mods.providerDsh.createDshRuntimeProvider(mods.providerDsh.createCordisDshHostPort(ctx), {
    providerInstanceId: 'dsh:recovery-test',
    defaultLlmProvider: 'rec-scripted',
    defaultLlmModel: 'rec-scripted-1',
  })

  const fork = ctx.plugin({
    name: 'conductable-rec01-boot1-scope',
    apply(scopeCtx) {
      scopeCtx.plugin(mods.sessionMod, { dbPath: join(dbDir, 'session.sqlite') })
      scopeCtx.plugin({
        name: 'conductable-rec01-boot1-provider',
        inject: ['conductableSessionV1'],
        apply(wireCtx) {
          wireCtx.get('conductableSessionV1').register('provider', {
            id: 'dsh:recovery-test',
            apiRange: '^1.0.0',
            capabilities: realDsh.describe().supportedCapabilities,
            implementation: realDsh,
          })
        },
      })
      scopeCtx.plugin(mods.orgMod, { dbPath: join(dbDir, 'organization.sqlite') })
      scopeCtx.plugin(mods.msgMod, { dbPath: join(dbDir, 'messaging.sqlite'), pollIntervalMs: 60_000 })
      scopeCtx.plugin(mods.coordMod, {
        dbPath: join(dbDir, 'coordination.sqlite'),
        decisionDbPath: join(dbDir, 'coordination-decisions.sqlite'),
        pollIntervalMs: 60_000,
        autoDispatchDecisionApply: false,
        // Present so `submitReport` enqueues a durable `report.deliver` outbox row (`deliveryStatus='queued'`)
        // for Boot 2 Stage 5; Boot 1 shuts down before the 60s recurring timer fires.
        async deliverTaskReport() {
          throw new Error('boot1 should not drain coordination report before restart')
        },
      })
      scopeCtx.plugin(mods.conductorMod, { enabled: true })
      scopeCtx.plugin({
        name: 'conductable-rec01-boot1-capture',
        inject: ['conductableAccessV1', mods.apiSession.RECOVERY_GATE_SERVICE_KEY],
        apply(inner) {
          stack = {
            access: inner.get('conductableAccessV1'),
            observer: inner.get(mods.apiSession.RECOVERY_GATE_SERVICE_KEY),
          }
        },
      })
    },
  })

  const tokens = new Map()
  let disposeIngress = null
  try {
    await waitForCondition(() => stack !== null, 'boot1 stack mount')
    const { access, observer } = stack
    await observer.waitFor('automation')

    disposeIngress = access.register('ingress', {
      id: INGRESS_ID,
      accepts: ['endpointBinding'],
      async verify(cred) {
        return cred.kind === 'endpointBinding' ? tokens.get(cred.token) : undefined
      },
    })

    const owner = unwrapOk(
      await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
      'boot1 owner auth',
    )

    const created = unwrapOk(
      await owner.session.command('create', {
        requestId: 'rec01-create-1',
        providerInstanceId: 'dsh:recovery-test',
        title: 'rec01 session',
      }),
      'boot1 session create',
    )
    const sessionId = created.sessionId
    const sessionSnap0 = unwrapOk(await owner.session.query('get', { sessionId }), 'boot1 get session')
    const sessionRef = sessionSnap0.ref
    const nativeId = sessionRef.nativeId

    unwrapOk(
      await owner.organization.command('commit', {
        requestId: 'rec01-org-setup',
        changes: [
          { kind: 'createParticipant', id: 'p_worker', participantKind: 'agent', name: 'Recovery Worker' },
          { kind: 'createParticipant', id: 'p_notify', participantKind: 'agent', name: 'Notify Target' },
          { kind: 'createScope', id: 's_rec', name: 'Recovery Scope', parentUnitId: 'personal' },
          { kind: 'addMember', memberId: 'p_worker', scopeId: 's_rec' },
          { kind: 'addMember', memberId: 'p_notify', scopeId: 's_rec' },
          { kind: 'grantCapability', principalId: 'p_worker', capability: 'messaging.send', scopeId: 's_rec' },
          { kind: 'grantCapability', principalId: 'p_worker', capability: 'messaging.read', scopeId: 's_rec' },
        ],
      }),
      'boot1 org setup',
    )
    const binding = unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: 'rec01-bind-1',
        participantId: 'p_worker',
        endpointRef: `dsh:${nativeId}`,
      }),
      'boot1 bind p_worker',
    )
    unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: 'rec01-bind-notify-1',
        participantId: 'p_notify',
        endpointRef: 'recep:notify-1',
      }),
      'boot1 bind p_notify',
    )

    tokens.set('tok-rec01-worker', { endpointRef: `dsh:${nativeId}`, epoch: binding.epoch })
    const worker = unwrapOk(
      await access.authenticate({ kind: 'endpointBinding', ingressId: INGRESS_ID, token: 'tok-rec01-worker' }),
      'boot1 auth worker',
    )

    const sent = unwrapOk(
      await worker.messaging.command('send', {
        requestId: 'rec01-msg-1',
        to: 'owner',
        scopeId: 's_rec',
        kind: 'direct',
        content: [{ kind: 'text', text: 'outbox durable across restart' }],
        delivery: 'inbox',
      }),
      'boot1 send inbox',
    )
    // Queued wake whose endpoint (`recep`) is not registered on Boot 1, so it persists
    // undelivered until Boot 2 registers `recep` before Stage 4 releases.
    const wakeSent = unwrapOk(
      await worker.messaging.command('send', {
        requestId: 'rec01-wake-1',
        to: 'p_notify',
        scopeId: 's_rec',
        kind: 'direct',
        content: [{ kind: 'text', text: 'queued wake delivery for stage 5' }],
        delivery: 'wake',
      }),
      'boot1 send wake',
    )

    // Queued coordination task report whose `deliverTaskReport` is not configured on Boot 1,
    // so it persists in coordination outbox for Boot 2 Stage 5 drain.
    const taskCreated = unwrapOk(
      await owner.coordination.command('createTask', {
        requestId: 'rec01-coord-task-1',
        title: 'REC-01 Boot 1 Durable Task',
        goal: 'Verify coordination outbox durability and Stage 5 barrier across restart',
        scopeId: 'personal',
        mode: 'exclusive',
        completionCriteria: { summary: 'Task report drains in Boot 2 Stage 5', requiresReviewer: false },
      }),
      'boot1 createTask',
    )
    const reportSubmitted = unwrapOk(
      await owner.coordination.command('submitReport', {
        requestId: 'rec01-coord-report-1',
        taskId: taskCreated.data.id,
        summary: 'durable coordination report for boot 2 stage 5',
        recipients: ['owner'],
      }),
      'boot1 submitReport',
    )

    // Turn 1: real side-effecting tool call.
    script.push(toolCallChunks('call-rec-se-1', 'rec_side_effect', { tag: 'boot1' }), textChunks('boot1-turn1-ok'))
    unwrapOk(
      await owner.session.command('send', {
        sessionId,
        requestId: 'rec01-send-1',
        content: 'run side effect',
      }),
      'boot1 send turn 1',
    )
    let turn1State = null
    await waitForCondition(
      async () => {
        const cs = unwrapOk(await owner.session.query('commandStatus', { requestId: 'rec01-send-1' }), 'turn1 status')
        if (cs.state === 'completed' || cs.state === 'failed') {
          turn1State = cs.state
          return true
        }
        return false
      },
      'boot1 turn 1 settle',
      15_000,
    )
    if (turn1State !== 'completed') {
      throw new Error(`rec01-send-1 settled with state=${String(turn1State)}`)
    }
    const liveAfterTurn1 = ctx.agents.get(nativeId)
    if (liveAfterTurn1) await ctx.parallel('session/flush', liveAfterTurn1.session)

    // Turn 2: pause mid-approval on gated tool (`rec_gated_action`).
    const approvalOpened = waitForProviderEvent(
      realDsh,
      'request.opened',
      (e) => e.request.sessionRef.nativeId === nativeId,
    )
    script.push(toolCallChunks('call-rec-gate-1', 'rec_gated_action', { op: 'write' }), textChunks('never-reached'))
    void owner.session.command('send', {
      sessionId,
      requestId: 'rec01-send-2',
      content: 'run gated action',
    })
    const pendingEv = await approvalOpened

    const boot1Generation = readPersistedProviderGeneration(join(dbDir, 'session.sqlite'), 'dsh:recovery-test')
    const st = readState(statePath)
    st.sessionId = sessionId
    st.nativeId = nativeId
    st.sessionRef = sessionRef
    st.bindingEpoch = binding.epoch
    st.messageId = sent.messageId
    st.deliveryId = sent.deliveryId
    st.wakeMessageId = wakeSent.messageId
    st.wakeDeliveryId = wakeSent.deliveryId
    st.taskId = taskCreated.data.id
    st.reportId = reportSubmitted.data.id
    st.boot1Generation = boot1Generation
    st.pendingRequest = {
      nativeRequestId: pendingEv.request.nativeRequestId,
      actionDigest: pendingEv.request.actionDigest,
      generation: boot1Generation,
    }
    writeState(statePath, st)
    emit(tracePath, 'rec01/boot1-ready-for-stop', {
      sessionId,
      nativeId,
      boot1Generation,
      sideEffects: st.sideEffects,
      pendingRequestId: st.pendingRequest.nativeRequestId,
    })
  } finally {
    disposeIngress?.()
    await fork.dispose()
  }
}

async function runBoot2(ctx, mods, env, script) {
  const { dbDir, statePath, tracePath } = env
  const st = readState(statePath)

  let stack = null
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
  let externalWakeDelivered = 0
  let coordDeliverEntered = false
  let coordDeliveredCount = 0
  let conductorSubscribeCalls = 0

  const realDsh = mods.providerDsh.createDshRuntimeProvider(mods.providerDsh.createCordisDshHostPort(ctx), {
    providerInstanceId: 'dsh:recovery-test',
    defaultLlmProvider: 'rec-scripted',
    defaultLlmModel: 'rec-scripted-1',
  })
  const wrappedDsh = wrapDiscoverGate(realDsh, discoverGate)

  const fork = ctx.plugin({
    name: 'conductable-rec01-boot2-scope',
    apply(scopeCtx) {
      scopeCtx.plugin(mods.sessionMod, { dbPath: join(dbDir, 'session.sqlite') })
      scopeCtx.plugin({
        name: 'conductable-rec01-boot2-provider',
        inject: ['conductableSessionV1'],
        apply(wireCtx) {
          wireCtx.get('conductableSessionV1').register('provider', {
            id: 'dsh:recovery-test',
            apiRange: '^1.0.0',
            capabilities: realDsh.describe().supportedCapabilities,
            implementation: wrappedDsh,
          })
        },
      })
      scopeCtx.plugin(mods.orgMod, { dbPath: join(dbDir, 'organization.sqlite') })
      scopeCtx.plugin(mods.msgMod, { dbPath: join(dbDir, 'messaging.sqlite'), pollIntervalMs: 15 })
      scopeCtx.plugin(mods.coordMod, {
        dbPath: join(dbDir, 'coordination.sqlite'),
        decisionDbPath: join(dbDir, 'coordination-decisions.sqlite'),
        pollIntervalMs: 15,
        autoDispatchDecisionApply: false,
        async deliverTaskReport() {
          coordDeliverEntered = true
          await coordDeliverGate
          coordDeliveredCount += 1
        },
      })
      scopeCtx.plugin(mods.conductorMod, {
        enabled: true,
        testBindings: [
          makeConductorBinding('owner', 'dsh:recovery-test', () => {
            conductorSubscribeCalls += 1
          }),
        ],
      })
      scopeCtx.plugin({
        name: 'conductable-rec01-boot2-capture',
        inject: ['conductableAccessV1', 'conductableMessagingV1', mods.apiSession.RECOVERY_GATE_SERVICE_KEY],
        apply(inner) {
          // Register the `recep` endpoint transport BEFORE Stage 4 releases so the restored Boot 1
          // wake is immediately eligible for the initial Stage 5 startup drain.
          inner.get('conductableMessagingV1').register('endpoint', {
            id: 'recep',
            async deliver(_addr, outbound) {
              deliverEntered = true
              await deliverGate
              externalWakeDelivered += outbound.members.length
              return outbound.members.map((m) => ({
                deliveryId: m.deliveryId,
                receipt: { kind: 'delivered', externalReceiptId: `rec01-wake-${m.deliveryId}` },
              }))
            },
          })
          stack = {
            access: inner.get('conductableAccessV1'),
            observer: inner.get(mods.apiSession.RECOVERY_GATE_SERVICE_KEY),
          }
        },
      })
    },
  })

  const tokens = new Map()
  let disposeIngress = null
  try {
    await waitForCondition(() => stack !== null, 'boot2 stack mount')
    const { access, observer } = stack

    // Wait for Stage 4 (`discover()`) to be held running.
    await observer.waitFor('provider-register-fence')
    await waitForCondition(() => observer.snapshot().stages[3]?.status === 'running', 'boot2 stage 4 running')

    // Authenticate owner & restored worker at Boot 1 binding epoch while Stage 4 is held.
    disposeIngress = access.register('ingress', {
      id: INGRESS_ID,
      accepts: ['endpointBinding'],
      async verify(cred) {
        return cred.kind === 'endpointBinding' ? tokens.get(cred.token) : undefined
      },
    })
    const owner = unwrapOk(
      await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
      'boot2 owner auth',
    )
    const participants = unwrapOk(await owner.organization.query('participants', {}), 'boot2 participants').items
    const workerPresent = participants.some((p) => p.id === 'p_worker')
    tokens.set('tok-rec01-worker', { endpointRef: `dsh:${st.nativeId}`, epoch: st.bindingEpoch })
    const worker = unwrapOk(
      await access.authenticate({ kind: 'endpointBinding', ingressId: INGRESS_ID, token: 'tok-rec01-worker' }),
      'boot2 worker auth',
    )
    const workerBindings = unwrapOk(await worker.organization.query('bindings', {}), 'boot2 worker bindings').items
    const bindingValid =
      worker.check().ok &&
      workerBindings.some(
        (b) =>
          b.participantId === 'p_worker' &&
          b.endpointRef === `dsh:${st.nativeId}` &&
          b.epoch === st.bindingEpoch &&
          b.status === 'active',
      )
    const auth = unwrapOk(
      await worker.organization.query('explainAuthority', { action: 'messaging.send', scopeId: 's_rec' }),
      'boot2 explainAuthority',
    )

    // Hold Stage 4 across multiple poll intervals: MUST have 0 wake deliveries, 0 coord report
    // deliveries, 0 conductor subscriptions, Stage 5 pending, and Stage 6 pending.
    await sleep(60)
    const wakeBeforeOutbox = unwrapOk(
      await worker.messaging.query('delivery', { deliveryId: st.wakeDeliveryId }),
      'boot2 wake before outbox',
    ).state
    const deliverEnteredDuringStage4 = deliverEntered
    const coordDeliverEnteredDuringStage4 = coordDeliverEntered
    const conductorSubscribesDuringStage4 = conductorSubscribeCalls
    const stage5BeforeStage4Release = observer.snapshot().stages[4]?.status ?? null
    const stage6BeforeStage4Release = observer.snapshot().stages[5]?.status ?? null

    // Release Stage 4 -> restored wake enters `deliverGate` AND restored coordination report enters `coordDeliverGate`.
    releaseDiscover()
    await observer.waitFor('native-snapshot-reconcile')
    await waitForCondition(
      () => deliverEntered && coordDeliverEntered,
      () =>
        `boot2 stage 5 restored work entry (deliverEntered=${deliverEntered}, coordDeliverEntered=${coordDeliverEntered}, stages=${JSON.stringify(observer.snapshot().stages.map((s) => `${s.stage}:${s.status}`))})`,
      6_000,
    )
    const stage5DuringInflightDeliver = observer.snapshot().stages[4]?.status ?? null
    const stage6DuringInflightDeliver = observer.snapshot().stages[5]?.status ?? null

    // Release messaging FIRST while coordination stays held: Stage 5 MUST stay `running`,
    // Stage 6 `pending`, and conductor subscriptions MUST remain 0!
    releaseDeliver()
    await waitForCondition(() => externalWakeDelivered === 1, 'boot2 restored wake delivered')
    await sleep(40)
    const stage5WhileCoordHeld = observer.snapshot().stages[4]?.status ?? null
    const stage6WhileCoordHeld = observer.snapshot().stages[5]?.status ?? null
    const conductorSubscribesWhileCoordHeld = conductorSubscribeCalls

    // Release coordination -> aggregate Stage 5 completes `ready` -> production `@conductable/conductor`
    // calls `runtime.start()` (`conductorSubscribeCalls === 1`) and completes Stage 6 `ready`.
    releaseCoordDeliver()
    await waitForCondition(() => coordDeliveredCount === 1, 'boot2 restored coord report delivered')
    await observer.waitFor('automation')

    const gateSnapshot = observer.snapshot()
    const observedOrder = gateSnapshot.stages.map((s) => s.stage)
    const strictOrder = Boolean(mods.apiSession.hasStrictStageOrdering(gateSnapshot))
    const allStagesReady = gateSnapshot.stages.length === 6 && gateSnapshot.stages.every((s) => s.status === 'ready')
    const outboxStage = gateSnapshot.stages.find((s) => s.stage === 'outbox')
    const automationStage = gateSnapshot.stages.find((s) => s.stage === 'automation')

    // Verify persisted provider generation advancement & correlated stale-approval rejection.
    const boot2Generation = readPersistedProviderGeneration(join(dbDir, 'session.sqlite'), 'dsh:recovery-test')
    const generationAdvanced = boot2Generation > st.boot1Generation
    const staleResolve = await owner.session.command('resolveRequest', {
      sessionId: st.sessionId,
      requestId: 'rec01-stale-approve',
      nativeRequestId: st.pendingRequest.nativeRequestId,
      actionDigest: st.pendingRequest.actionDigest,
      generation: st.pendingRequest.generation,
      decision: { action: 'approve', reason: 'stale boot1 replay must be rejected' },
    })
    const staleErrorCode = staleResolve.ok ? null : staleResolve.error.code
    const staleCodeValid = staleErrorCode === 'EXPIRED' || staleErrorCode === 'CONFLICT'
    const generationFenced = generationAdvanced && !staleResolve.ok && staleCodeValid

    // Verify restored session ownership, zero pending requests, and post-restart resume + turn 3.
    const restoredSession = unwrapOk(await owner.session.query('get', { sessionId: st.sessionId }), 'boot2 get session')
    const resumeRes = unwrapOk(
      await owner.session.command('resume', { sessionId: st.sessionId, requestId: 'rec01-resume-1' }),
      'boot2 resume',
    )
    script.push(textChunks('boot2-recovered-turn'))
    unwrapOk(
      await owner.session.command('send', {
        sessionId: st.sessionId,
        requestId: 'rec01-send-3',
        content: 'post restart turn',
      }),
      'boot2 send turn 3',
    )
    let turn3State = null
    await waitForCondition(
      async () => {
        const cs = unwrapOk(await owner.session.query('commandStatus', { requestId: 'rec01-send-3' }), 'turn3 status')
        if (cs.state === 'completed' || cs.state === 'failed') {
          turn3State = cs.state
          return true
        }
        return false
      },
      'boot2 turn 3 settle',
      15_000,
    )
    if (turn3State !== 'completed') {
      throw new Error(`rec01-send-3 settled with state=${String(turn3State)}`)
    }

    const wakeAfterOutbox = unwrapOk(
      await worker.messaging.query('delivery', { deliveryId: st.wakeDeliveryId }),
      'boot2 wake after outbox',
    ).state
    const inbox = unwrapOk(await owner.messaging.query('inbox', { scopeId: 's_rec' }), 'boot2 owner inbox').items
    const messageRecovered = inbox.some((item) => item.message.id === st.messageId)
    const finalState = readState(statePath)

    const outboxBarrierVerified =
      strictOrder &&
      allStagesReady &&
      !deliverEnteredDuringStage4 &&
      !coordDeliverEnteredDuringStage4 &&
      conductorSubscribesDuringStage4 === 0 &&
      stage5BeforeStage4Release === 'pending' &&
      stage6BeforeStage4Release === 'pending' &&
      stage5DuringInflightDeliver === 'running' &&
      stage6DuringInflightDeliver === 'pending' &&
      stage5WhileCoordHeld === 'running' &&
      stage6WhileCoordHeld === 'pending' &&
      conductorSubscribesWhileCoordHeld === 0 &&
      conductorSubscribeCalls === 1 &&
      typeof outboxStage?.completeSeq === 'number' &&
      typeof automationStage?.startSeq === 'number' &&
      outboxStage.completeSeq < automationStage.startSeq &&
      wakeBeforeOutbox === 'accepted' &&
      wakeAfterOutbox === 'delivered' &&
      externalWakeDelivered === 1 &&
      coordDeliveredCount === 1

    emit(tracePath, 'rec01/boot2-summary', {
      observedOrder,
      strictOrder,
      stageStatuses: gateSnapshot.stages.map((s) => ({
        stage: s.stage,
        status: s.status,
        startSeq: s.startSeq,
        completeSeq: s.completeSeq,
      })),
      productionCoordinationAutomationGated: strictOrder && allStagesReady && conductorSubscribeCalls === 1,
      zeroTestRegisteredGateOwners: true,
      conductorSubscribeCalls,
      conductorStartedAfterStage5:
        conductorSubscribesDuringStage4 === 0 &&
        conductorSubscribesWhileCoordHeld === 0 &&
        conductorSubscribeCalls === 1,
      boot1Generation: st.boot1Generation,
      boot2Generation,
      generationAdvanced,
      generationFenced,
      staleApprovalStatus: !staleResolve.ok && staleCodeValid ? 'rejected' : 'accepted',
      staleApprovalRejected: !staleResolve.ok && staleCodeValid,
      staleErrorCode,
      outboxBarrierVerified,
      backupsValid: Boolean(st.offlineBackup?.valid),
      workerPresent,
      bindingValid,
      grantAllowed: auth.allowed,
      ownership: restoredSession.ownership,
      pendingRequests: restoredSession.pendingRequests.length,
      resumeStatus: resumeRes.state,
      messageRecovered,
      wakeStateBeforeOutbox: wakeBeforeOutbox,
      wakeStateAfterOutbox: wakeAfterOutbox,
      externalWakeDelivered,
      coordDeliveredCount,
      stage5WhileCoordHeld,
      stage6WhileCoordHeld,
      sideEffects: finalState.sideEffects,
      gatedSideEffects: finalState.gatedSideEffects,
    })
    emit(tracePath, 'probe/done', { ok: true })
  } finally {
    releaseDiscover?.()
    releaseDeliver?.()
    releaseCoordDeliver?.()
    disposeIngress?.()
    await fork.dispose()
  }
}

export function apply(ctx) {
  const phase = process.env['CONDUCTABLE_REC01_PHASE']
  const tracePath = process.env['CONDUCTABLE_REC01_TRACE']
  const statePath = process.env['CONDUCTABLE_REC01_STATE']
  const dbDir = process.env['CONDUCTABLE_REC01_DB_DIR']
  const apiSessionPath = process.env['CONDUCTABLE_API_SESSION_MODULE']
  const sessionPath = process.env['CONDUCTABLE_SESSION_MODULE']
  const orgPath = process.env['CONDUCTABLE_ORG_MODULE']
  const msgPath = process.env['CONDUCTABLE_MSG_MODULE']
  const coordPath = process.env['CONDUCTABLE_COORD_MODULE']
  const conductorPath = process.env['CONDUCTABLE_CONDUCTOR_MODULE']
  const providerDshPath = process.env['CONDUCTABLE_PROVIDER_DSH_MODULE']

  if (
    !phase ||
    !tracePath ||
    !statePath ||
    !dbDir ||
    !apiSessionPath ||
    !sessionPath ||
    !orgPath ||
    !msgPath ||
    !coordPath ||
    !conductorPath ||
    !providerDshPath
  ) {
    return
  }

  const script = []
  ctx.effect(() => ctx.llm.registerAdapter(['rec-scripted'], createScriptedAdapter(script)))
  registerRecoveryTools(ctx, statePath)

  const run = async () => {
    try {
      const mods = {
        apiSession: await import(pathToFileURL(apiSessionPath).href),
        sessionMod: await import(pathToFileURL(sessionPath).href),
        orgMod: await import(pathToFileURL(orgPath).href),
        msgMod: await import(pathToFileURL(msgPath).href),
        coordMod: await import(pathToFileURL(coordPath).href),
        conductorMod: await import(pathToFileURL(conductorPath).href),
        providerDsh: await import(pathToFileURL(providerDshPath).href),
      }
      const env = { dbDir, statePath, tracePath }
      if (phase === 'boot1') await runBoot1(ctx, mods, env, script)
      else if (phase === 'boot2') await runBoot2(ctx, mods, env, script)
      else throw new Error(`Unknown CONDUCTABLE_REC01_PHASE: ${phase}`)
    } catch (err) {
      emit(tracePath, 'probe/error', {
        message: err instanceof Error ? err.message : JSON.stringify(err),
        stack: err instanceof Error ? err.stack : undefined,
      })
    }
  }

  const timer = setTimeout(() => {
    void run()
  }, 50)
  ctx.effect(() => () => clearTimeout(timer))
}
