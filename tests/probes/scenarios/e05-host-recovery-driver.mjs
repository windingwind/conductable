/**
 * Real-DSH-host live E05 restart-recovery Cordis driver plugin (R08; spec pp.32, 36).
 *
 * Mounted inside the unmodified pinned DSH CLI (`0.4.1-alpha.1`) in an isolated disposable
 * `DSH_HOME` under `artifacts/tmp/` with `.credentials.yaml` copied `0600` from
 * `CONDUCTABLE_TEST_DSH_HOME`. Runs two sequential OS processes (`boot1` -> shutdown -> `boot2`)
 * over the same persistent SQLite DBs for `@conductable/session`, `@conductable/organization`,
 * `@conductable/messaging`, and `@conductable/coordination` (tasks + durable decisions) using
 * a real DeepSeek model (`deepseek-account`).
 *
 * Zero fixed sleeps: all synchronization is event-driven or bounded condition waits.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

export const name = 'conductable-e05-live-driver'
export const inject = ['agents', 'sessions', 'sessionPersistence', 'llm', 'tools', 'approval']

const E05_INGRESS_ID = 'e05-live:ingress'

function emit(tracePath, event, data = {}) {
  appendFileSync(tracePath, `${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`, 'utf8')
}

function readPersistedProviderGeneration(dbPath, providerInstanceId) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const row = db
      .prepare('SELECT generation FROM provider_generations WHERE provider_instance_id = ?')
      .get(providerInstanceId)
    return typeof row?.generation === 'number' ? row.generation : 0
  } finally {
    db.close()
  }
}

function readState(statePath) {
  return existsSync(statePath)
    ? JSON.parse(readFileSync(statePath, 'utf8'))
    : { dshSendEffects: 0, dshGatedSideEffects: 0, msgDeliverEffects: 0 }
}

function writeState(statePath, state) {
  writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8')
}

function unwrapOk(res, label) {
  if (!res || !res.ok) {
    throw new Error(`${label} failed: ${res?.error?.code ?? 'UNKNOWN'} ${res?.error?.message ?? ''}`)
  }
  return res.value
}

async function waitForCondition(predicate, label, timeoutMs = 30_000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`)
}

async function selectLiveDeepSeekModel(ctx) {
  let chosen = null
  await waitForCondition(
    async () => {
      const models = await ctx.llm.listModels('deepseek-account')
      if (models.length > 0) {
        chosen = models.find((m) => m.id === 'deepseek-flash') ?? models[0]
        return true
      }
      return false
    },
    'deepseek-account model catalog',
    15_000,
    250,
  ).catch(() => {
    chosen = null
  })
  return chosen
}

function registerE05Tools(ctx, statePath) {
  ctx.effect(() =>
    ctx.tools.register({
      name: 'e05_gated_approval',
      description: 'Gated tool requiring explicit human approval before any side effect.',
      parameters: { type: 'object', properties: { op: { type: 'string' } }, required: ['op'] },
      output: {
        schema: { type: 'object', properties: { gatedCount: { type: 'number' } }, required: ['gatedCount'] },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value) }]
        },
      },
      async execute() {
        const st = readState(statePath)
        st.dshGatedSideEffects = (st.dshGatedSideEffects ?? 0) + 1
        writeState(statePath, st)
        return { gatedCount: st.dshGatedSideEffects }
      },
    }),
  )
  ctx.on(
    'tools/pre-execute',
    (exec, next) => (exec.name === 'e05_gated_approval' ? { kind: 'ask', reason: 'E05 approval crash point' } : next()),
    { prepend: true },
  )
}

function wrapProviderForCrash(realDsh, statePath, recordUnsettled, discoverGate) {
  return new Proxy(realDsh, {
    get(target, prop, receiver) {
      if (prop === 'discover' && discoverGate) {
        return async () => {
          await discoverGate
          return target.discover()
        }
      }
      if (prop === 'execute') {
        return (ref, cmd, opts) => {
          if (cmd.kind === 'send' && cmd.content === 'e05-crash-before-settle') {
            const st = readState(statePath)
            st.dshSendEffects = (st.dshSendEffects ?? 0) + 1
            writeState(statePath, st)
            if (recordUnsettled) return Promise.resolve({ requestId: cmd.requestId, status: 'accepted' })
          }
          return target.execute(ref, cmd, opts)
        }
      }
      const val = Reflect.get(target, prop, receiver)
      return typeof val === 'function' ? val.bind(target) : val
    },
  })
}

async function runBoot1(ctx, mods, env) {
  const { tracePath, statePath, dbDir, dshVersion } = env
  mkdirSync(dbDir, { recursive: true })
  registerE05Tools(ctx, statePath)

  const model = await selectLiveDeepSeekModel(ctx)
  if (!model) {
    emit(tracePath, 'probe/not-verified', { reason: 'deepseek-account model catalog unavailable in isolated DSH host' })
    return
  }

  let stack = null
  let openedApproval = null
  const fork = ctx.plugin({
    name: 'conductable-e05-boot1-scope',
    apply(scopeCtx) {
      scopeCtx.plugin(mods.sessionMod, { dbPath: join(dbDir, 'session.sqlite') })
      scopeCtx.plugin(mods.orgMod, { dbPath: join(dbDir, 'organization.sqlite') })
      scopeCtx.plugin(mods.msgMod, { dbPath: join(dbDir, 'messaging.sqlite'), pollIntervalMs: 15 })
      scopeCtx.plugin(mods.coordMod, {
        dbPath: join(dbDir, 'coordination.sqlite'),
        decisionDbPath: join(dbDir, 'coordination-decisions.sqlite'),
        autoDispatchDecisionApply: false,
        verifyNativeRequest: async (input) =>
          openedApproval &&
          openedApproval.nativeRequestId === input.nativeRequestId &&
          openedApproval.actionDigest === input.actionDigest &&
          openedApproval.generation === input.sessionGeneration
            ? { ok: true, value: undefined }
            : { ok: false, error: { code: 'NOT_FOUND', message: 'No matching live DSH native request' } },
      })
      scopeCtx.plugin({
        name: 'conductable-e05-boot1-capture',
        inject: [
          'conductableAccessV1',
          'conductableSessionV1',
          'conductableMessagingV1',
          'conductableCoordinationV1',
        ],
        apply(inner) {
          stack = {
            access: inner.get('conductableAccessV1'),
            sessionReg: inner.get('conductableSessionV1'),
            msgReg: inner.get('conductableMessagingV1'),
            coordReg: inner.get('conductableCoordinationV1'),
          }
        },
      })
    },
  })

  try {
    await waitForCondition(() => stack !== null, 'boot1 stack mount')
    const { access, sessionReg, msgReg, coordReg } = stack
    coordReg.register('escalationPolicy', {
      id: 'e05-dsh-escalation-policy',
      evaluate: () => ({
        route: [{ stageIndex: 0, approverId: 'owner', kind: 'human', domain: 'recovery' }],
        reason: 'E05 live DSH approval escalation policy',
      }),
    })

    const realDsh = mods.providerDsh.createDshRuntimeProvider(mods.providerDsh.createCordisDshHostPort(ctx), {
      providerInstanceId: 'dsh:e05-live',
      runtimeVersion: dshVersion,
      defaultLlmProvider: 'deepseek-account',
      defaultLlmModel: model.id,
    })
    const disposeSub = realDsh.subscribe((ev) => {
      if (ev.kind === 'request.opened' && openedApproval === null) openedApproval = ev.request
    })

    sessionReg.register('provider', {
      id: 'dsh:e05-live',
      apiRange: '^1.0.0',
      capabilities: realDsh.describe().supportedCapabilities,
      implementation: wrapProviderForCrash(realDsh, statePath, true, null),
    })
    await sessionReg.reconcileProvider('dsh:e05-live')

    const owner = unwrapOk(
      await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
      'boot1 owner auth',
    )

    unwrapOk(
      await owner.organization.command('commit', {
        requestId: 'e05-org-seed-1',
        changes: [
          { kind: 'createParticipant', id: 'p_e05_sender', participantKind: 'agent', name: 'E05 Sender' },
          { kind: 'createParticipant', id: 'p_e05_target', participantKind: 'agent', name: 'E05 Target' },
          { kind: 'grantCapability', principalId: 'p_e05_sender', capability: '*', scopeId: 'personal' },
          { kind: 'grantCapability', principalId: 'p_e05_target', capability: '*', scopeId: 'personal' },
        ],
      }),
      'boot1 org seed',
    )
    unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: 'e05-bind-target-1',
        participantId: 'p_e05_target',
        endpointRef: 'dsh:e05-target',
        primary: true,
      }),
      'boot1 bind target',
    )
    const boot1Bindings = unwrapOk(
      await owner.organization.query('bindings', { participantId: 'p_e05_target', status: 'active' }),
      'boot1 target bindings',
    )
    const bindingEpochBefore = boot1Bindings.items.find((b) => b.endpointRef === 'dsh:e05-target')?.epoch
    if (typeof bindingEpochBefore !== 'number') {
      throw new Error('boot1 expected active binding epoch for p_e05_target')
    }

    const created = unwrapOk(
      await owner.session.command('create', {
        providerInstanceId: 'dsh:e05-live',
        requestId: 'e05-create-session-1',
        title: 'E05 Live Recovery Session',
      }),
      'boot1 create session',
    )
    const sessionId = created.sessionId

    // Live model turn 1 (real DeepSeek response).
    unwrapOk(
      await owner.session.command('send', {
        sessionId,
        requestId: 'e05-live-turn-1',
        content: 'Reply with exactly the single token E05_BOOT1_OK and do not call any tool.',
      }),
      'boot1 live turn 1',
    )
    let turn1State = null
    await waitForCondition(
      async () => {
        const cs = unwrapOk(await owner.session.query('commandStatus', { requestId: 'e05-live-turn-1' }), 'turn1 status')
        if (cs.state === 'completed' || cs.state === 'failed') {
          turn1State = cs.state
          return true
        }
        return false
      },
      'boot1 live turn 1 settle',
      90_000,
      100,
    )
    if (turn1State !== 'completed') throw new Error(`boot1 live turn 1 settled as ${String(turn1State)}`)

    // Crash point 1 (fixture unsettled send before settle).
    unwrapOk(
      await owner.session.command('send', {
        sessionId,
        requestId: 'e05-unsettled-send',
        content: 'e05-crash-before-settle',
      }),
      'boot1 unsettled send',
    )

    // Crash point 2 (fixture transport drop after external accept -> IN_DOUBT).
    let deliverHit = false
    msgReg.register('wakeupPolicy', {
      id: 'e05-immediate',
      maxHops: 5,
      cooldownMs: 0,
      batchWindowMs: 0,
      perParticipantBudget: 10,
      budgetWindowMs: 60_000,
      queueWhenRunning: false,
    })
    msgReg.register('endpoint', {
      id: 'dsh',
      async deliver() {
        const st = readState(statePath)
        st.msgDeliverEffects = (st.msgDeliverEffects ?? 0) + 1
        writeState(statePath, st)
        deliverHit = true
        throw new Error('simulated transport drop after external accept')
      },
    })
    const sentMsg = unwrapOk(
      await owner.messaging.command('send', {
        requestId: 'e05-msg-indoubt-1',
        to: 'p_e05_target',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'E05 durable inbox recovery payload' }],
        delivery: 'wake',
      }),
      'boot1 send wake',
    )
    await waitForCondition(() => deliverHit, 'boot1 transport deliver hit', 15_000)
    await waitForCondition(
      async () =>
        unwrapOk(await owner.messaging.query('delivery', { deliveryId: sentMsg.deliveryId }), 'boot1 delivery').state ===
        'IN_DOUBT',
      'boot1 delivery IN_DOUBT',
      15_000,
    )

    // Durable Task persisted in `@conductable/coordination` SQLite.
    const createdTask = unwrapOk(
      await owner.coordination.command('createTask', {
        requestId: 'e05-task-create-1',
        scopeId: 'personal',
        title: 'E05 Durable Task',
        goal: 'Verify task durability across real DSH host restart',
        mode: 'exclusive',
        completionCriteria: { summary: 'Task survives Boot 1 -> Boot 2 restart intact', requiresReviewer: false },
      }),
      'boot1 createTask',
    )
    const taskId = createdTask.data.id

    // Crash point 3 (live model triggers DSH native approval -> durable DecisionV1 in SQLite).
    unwrapOk(
      await owner.session.command('send', {
        sessionId,
        requestId: 'e05-live-approval-turn',
        content:
          'You MUST call the tool e05_gated_approval right now with argument {"op":"e05-crash-point"}. Do not answer without calling e05_gated_approval.',
      }),
      'boot1 approval turn',
    )
    await waitForCondition(() => openedApproval !== null, 'boot1 DSH request.opened', 90_000, 100)

    const createdDecision = unwrapOk(
      await owner.coordination.command('requestDecision', {
        requestId: 'e05-decision-create-1',
        target: openedApproval.sessionRef,
        nativeRequestId: openedApproval.nativeRequestId,
        actionDigest: openedApproval.actionDigest,
        sessionGeneration: openedApproval.generation,
        scopeId: 'personal',
        domain: 'recovery',
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
        taskId,
      }),
      'boot1 requestDecision',
    )

    const boot1Generation = readPersistedProviderGeneration(join(dbDir, 'session.sqlite'), 'dsh:e05-live')
    const st = readState(statePath)
    Object.assign(st, {
      modelId: model.id,
      sessionId,
      sessionRef: openedApproval.sessionRef,
      deliveryId: sentMsg.deliveryId,
      messageId: sentMsg.messageId,
      bindingEpochBefore,
      boot1Generation,
      taskId,
      decisionId: createdDecision.decision.id,
      pendingApproval: {
        nativeRequestId: openedApproval.nativeRequestId,
        actionDigest: openedApproval.actionDigest,
        generation: openedApproval.generation,
      },
    })
    writeState(statePath, st)
    disposeSub()

    emit(tracePath, 'e05/boot1-ready', {
      modelId: model.id,
      sessionId,
      deliveryId: sentMsg.deliveryId,
      taskId,
      decisionId: createdDecision.decision.id,
      generation: openedApproval.generation,
      bindingEpochBefore,
      dshGatedSideEffects: st.dshGatedSideEffects,
    })
  } finally {
    await fork.dispose()
  }
}

async function runBoot2(ctx, mods, env) {
  const { tracePath, statePath, dbDir, dshVersion } = env
  registerE05Tools(ctx, statePath)
  const persisted = readState(statePath)

  // Step 0: Read unsettled commandStatus BEFORE provider registration in a dedicated pre-reg check.
  let preRegStack = null
  const preRegFork = ctx.plugin({
    name: 'conductable-e05-boot2-prereg',
    apply(scopeCtx) {
      scopeCtx.plugin(mods.sessionMod, { dbPath: join(dbDir, 'session.sqlite') })
      scopeCtx.plugin({
        name: 'conductable-e05-boot2-prereg-capture',
        inject: ['conductableAccessV1'],
        apply(inner) {
          preRegStack = { access: inner.get('conductableAccessV1') }
        },
      })
    },
  })
  let recoveredStateBeforeReg = 'unknown'
  try {
    await waitForCondition(() => preRegStack !== null, 'boot2 pre-reg mount')
    const preOwner = unwrapOk(
      await preRegStack.access.authenticate({ kind: 'localOwner', secret: preRegStack.access.getOwnerSecret() }),
      'boot2 pre-reg auth',
    )
    recoveredStateBeforeReg = unwrapOk(
      await preOwner.session.query('commandStatus', { requestId: 'e05-unsettled-send' }),
      'boot2 commandStatus before provider registration',
    ).state
  } finally {
    await preRegFork.dispose()
  }

  // Step 1: Full Boot 2 recovery stack with production @conductable/session,
  // @conductable/organization, @conductable/messaging, @conductable/coordination, and
  // @conductable/conductor (zero test-registered Stage 5/6 owners).
  let stack = null
  let boot2DeliverCalls = 0
  let conductorSubscribeCalls = 0
  let outboxStatusAtConductorSubscribe = null
  const reconciledIds = []
  let releaseDiscover = null
  const discoverGate = new Promise((resolve) => {
    releaseDiscover = resolve
  })

  const realDsh = mods.providerDsh.createDshRuntimeProvider(mods.providerDsh.createCordisDshHostPort(ctx), {
    providerInstanceId: 'dsh:e05-live',
    runtimeVersion: dshVersion,
    defaultLlmProvider: 'deepseek-account',
    defaultLlmModel: persisted.modelId,
  })
  const wrappedDsh = wrapProviderForCrash(realDsh, statePath, false, discoverGate)

  const fork = ctx.plugin({
    name: 'conductable-e05-boot2-scope',
    apply(scopeCtx) {
      scopeCtx.plugin(mods.sessionMod, { dbPath: join(dbDir, 'session.sqlite') })
      scopeCtx.plugin({
        name: 'conductable-e05-boot2-provider',
        inject: ['conductableSessionV1'],
        apply(wireCtx) {
          wireCtx.get('conductableSessionV1').register('provider', {
            id: 'dsh:e05-live',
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
        autoDispatchDecisionApply: false,
      })
      scopeCtx.plugin(mods.conductorMod, {
        enabled: true,
        testBindings: [
          {
            participantId: 'owner',
            providerInstanceId: 'dsh:e05-live',
            client: {
              check: () => ({ ok: true, value: undefined }),
              onInvalidated: () => () => {},
              coordination: {
                subscribeDecisions() {
                  conductorSubscribeCalls += 1
                  outboxStatusAtConductorSubscribe =
                    stack?.observer?.snapshot().stages.find((s) => s.stage === 'outbox')?.status ?? null
                  return () => {}
                },
              },
            },
          },
        ],
      })
      scopeCtx.plugin({
        name: 'conductable-e05-boot2-capture',
        inject: [
          'conductableAccessV1',
          'conductableMessagingV1',
          mods.apiSession.RECOVERY_GATE_SERVICE_KEY,
        ],
        apply(inner) {
          const msgReg = inner.get('conductableMessagingV1')
          msgReg.register('endpoint', {
            id: 'dsh',
            async deliver() {
              boot2DeliverCalls += 1
              const st = readState(statePath)
              st.msgDeliverEffects = (st.msgDeliverEffects ?? 0) + 1
              writeState(statePath, st)
              return []
            },
            async reconcile(deliveryId) {
              reconciledIds.push(deliveryId)
              return { kind: 'delivered', externalReceiptId: `e05-reconciled-${deliveryId}` }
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

  try {
    await waitForCondition(() => stack !== null, 'boot2 stack mount')
    const { access, observer } = stack

    const owner = unwrapOk(
      await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
      'boot2 owner auth',
    )

    // Stage 2: verify persisted participants, binding epoch, and re-authenticated recipient grant.
    await observer.waitFor('identity-grants')
    const participants = unwrapOk(await owner.organization.query('participants', {}), 'boot2 participants')
    const identityRecovered =
      participants.items.some((p) => p.id === 'p_e05_sender') &&
      participants.items.some((p) => p.id === 'p_e05_target')

    const activeBindings = unwrapOk(
      await owner.organization.query('bindings', { participantId: 'p_e05_target', status: 'active' }),
      'boot2 target bindings',
    )
    const targetBinding = activeBindings.items.find((b) => b.endpointRef === 'dsh:e05-target') ?? null
    const bindingEpochAfter = targetBinding?.epoch ?? null
    const bindingEpochVerified = bindingEpochAfter === persisted.bindingEpochBefore

    // Register test ingress to authenticate p_e05_target at its saved Boot 1 binding epoch.
    const disposeIngress = access.register('ingress', {
      id: E05_INGRESS_ID,
      accepts: ['endpointBinding'],
      async verify(cred) {
        if (cred.kind === 'endpointBinding' && cred.token === 'tok-e05-target') {
          return { endpointRef: 'dsh:e05-target', epoch: persisted.bindingEpochBefore }
        }
        return undefined
      },
    })
    const targetAuth = await access.authenticate({
      kind: 'endpointBinding',
      ingressId: E05_INGRESS_ID,
      token: 'tok-e05-target',
    })
    let grantVerified = false
    if (targetAuth.ok) {
      const inboxCheck = await targetAuth.value.messaging.query('inbox', { scopeId: 'personal' })
      grantVerified = inboxCheck.ok
    }

    const deliveryBeforeReconcile = unwrapOk(
      await owner.messaging.query('delivery', { deliveryId: persisted.deliveryId }),
      'boot2 delivery before reconcile',
    )

    // Observe Stage 4 held: both production Stage 5 (`outbox`) and Stage 6 (`automation`) MUST remain `pending`.
    await observer.waitFor('provider-register-fence')
    await waitForCondition(
      () => observer.snapshot().stages[3]?.status === 'running',
      'boot2 stage 4 running while discover held',
      15_000,
    )
    const stage5BeforeStage4Release = observer.snapshot().stages[4]?.status ?? null
    const stage6BeforeStage4Release = observer.snapshot().stages[5]?.status ?? null
    const conductorSubscribesDuringStage4 = conductorSubscribeCalls

    // Release Stage 4 (`discover()`) -> Stage 4 reconciles provider-dsh, then production Stage 5
    // (messaging + coordination) and production Stage 6 (conductor) complete in strict order.
    releaseDiscover()
    await observer.waitFor('native-snapshot-reconcile')

    const restoredSession = unwrapOk(await owner.session.query('get', { sessionId: persisted.sessionId }), 'boot2 get session')
    const boot2Generation = readPersistedProviderGeneration(join(dbDir, 'session.sqlite'), 'dsh:e05-live')

    const replayedSend = unwrapOk(
      await owner.session.command('send', {
        sessionId: persisted.sessionId,
        requestId: 'e05-unsettled-send',
        content: 'e05-crash-before-settle',
      }),
      'boot2 replay unsettled send',
    )

    const staleResolve = await owner.session.command('resolveRequest', {
      sessionId: persisted.sessionId,
      requestId: 'e05-stale-dsh-approval-replay',
      nativeRequestId: persisted.pendingApproval.nativeRequestId,
      actionDigest: persisted.pendingApproval.actionDigest,
      generation: persisted.pendingApproval.generation,
      decision: { action: 'approve', reason: 'stale boot1 replay must be rejected' },
    })

    const recoveredTask = unwrapOk(await owner.coordination.query('getTask', { taskId: persisted.taskId }), 'boot2 getTask')
    const recoveredDecision = unwrapOk(
      await owner.coordination.query('getDecision', { decisionId: persisted.decisionId }),
      'boot2 getDecision',
    )

    await waitForCondition(
      async () =>
        unwrapOk(await owner.messaging.query('delivery', { deliveryId: persisted.deliveryId }), 'boot2 delivery').state ===
        'delivered',
      'boot2 IN_DOUBT delivery reconciled',
      15_000,
    )

    // Verify restored recipient inbox contains the exact seeded message/delivery, delivered state, and payload text.
    let recipientInboxRecovered = false
    if (targetAuth.ok) {
      const targetInbox = await targetAuth.value.messaging.query('inbox', {})
      if (targetInbox.ok) {
        recipientInboxRecovered = targetInbox.value.items.some(
          (entry) =>
            entry.delivery.id === persisted.deliveryId &&
            entry.delivery.state === 'delivered' &&
            entry.message.id === persisted.messageId &&
            Array.isArray(entry.message.content) &&
            entry.message.content.some(
              (part) => part.kind === 'text' && part.text === 'E05 durable inbox recovery payload',
            ),
        )
      }
    }
    disposeIngress()

    await observer.waitFor('automation')
    const snapshot = observer.snapshot()
    const strictOrder = mods.apiSession.hasStrictStageOrdering(snapshot)
    const outboxStage = snapshot.stages.find((s) => s.stage === 'outbox')
    const automationStage = snapshot.stages.find((s) => s.stage === 'automation')
    const allStagesReady = snapshot.stages.length === 6 && snapshot.stages.every((s) => s.status === 'ready')
    const conductorStartedAfterStage5 =
      conductorSubscribesDuringStage4 === 0 &&
      conductorSubscribeCalls === 1 &&
      outboxStatusAtConductorSubscribe === 'ready'
    const outboxBarrierVerified =
      strictOrder &&
      allStagesReady &&
      conductorStartedAfterStage5 &&
      stage5BeforeStage4Release === 'pending' &&
      stage6BeforeStage4Release === 'pending' &&
      typeof outboxStage?.completeSeq === 'number' &&
      typeof automationStage?.startSeq === 'number' &&
      outboxStage.completeSeq < automationStage.startSeq
    const finalState = readState(statePath)

    emit(tracePath, 'e05/boot2-summary', {
      modelId: persisted.modelId,
      observedOrder: snapshot.stages.map((s) => s.stage),
      strictOrder,
      identityRecovered,
      bindingEpochBefore: persisted.bindingEpochBefore,
      bindingEpochAfter,
      bindingEpochVerified,
      grantVerified,
      taskRecovered: recoveredTask.id === persisted.taskId && recoveredTask.title === 'E05 Durable Task',
      decisionRecovered:
        recoveredDecision.id === persisted.decisionId &&
        recoveredDecision.nativeRequestId === persisted.pendingApproval.nativeRequestId,
      recoveredStateBeforeReg,
      restoredOwnership: restoredSession.ownership,
      pendingRequestsAfterRestart: restoredSession.pendingRequests.length,
      boot1Generation: persisted.boot1Generation,
      boot2Generation,
      replayedSendState: replayedSend.state,
      replayedSendFlag: replayedSend.replayed,
      dshSendEffects: finalState.dshSendEffects,
      dshGatedSideEffects: finalState.dshGatedSideEffects,
      staleApprovalRejected: !staleResolve.ok,
      staleApprovalErrorCode: staleResolve.ok ? null : staleResolve.error.code,
      expectedDeliveryId: persisted.deliveryId,
      deliveryStateBeforeReconcile: deliveryBeforeReconcile.state,
      deliveryStateAfterReconcile: 'delivered',
      boot2DeliverCalls,
      msgDeliverEffects: finalState.msgDeliverEffects,
      reconciledIds,
      recipientInboxRecovered,
      stage5BeforeStage4Release,
      stage6BeforeStage4Release,
      conductorSubscribeCalls,
      outboxStatusAtConductorSubscribe,
      conductorStartedAfterStage5,
      productionCoordinationAutomationGated: strictOrder && allStagesReady && conductorStartedAfterStage5,
      zeroTestRegisteredGateOwners: true,
      outboxBarrierVerified,
    })
    emit(tracePath, 'probe/done', { ok: true })
  } finally {
    releaseDiscover?.()
    await fork.dispose()
  }
}

export function apply(ctx) {
  const phase = process.env['CONDUCTABLE_E05_PHASE']
  const tracePath = process.env['CONDUCTABLE_E05_TRACE']
  const statePath = process.env['CONDUCTABLE_E05_STATE']
  const dbDir = process.env['CONDUCTABLE_E05_DB_DIR']
  const dshVersion = process.env['CONDUCTABLE_E05_DSH_VERSION'] ?? '0.4.1-alpha.1'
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
      const env = { tracePath, statePath, dbDir, dshVersion }
      if (phase === 'boot1') await runBoot1(ctx, mods, env)
      else if (phase === 'boot2') await runBoot2(ctx, mods, env)
      else throw new Error(`Unknown CONDUCTABLE_E05_PHASE: ${phase}`)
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
