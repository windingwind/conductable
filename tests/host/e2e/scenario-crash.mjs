/**
 * Real-DSH-host crash-recovery scenarios (`crash-boot1` and `crash-boot2`) over SQLite.
 *
 * Boot 1 persists an unsettled session `send` and an `IN_DOUBT` messaging delivery across
 * the real SQLite DBs; Boot 2 starts a fresh DSH process over the same `DSH_HOME`, asserts
 * `in-doubt` recovery BEFORE provider re-registration, verifies `managed` ownership restore,
 * confirms zero blind resend, and reconciles the `IN_DOUBT` delivery to `delivered`.
 */
import { emit, mountConductableStack, readJson, unwrapOk, waitForCondition, wrapProviderExecute, writeJson } from './driver-common.mjs'

/** Boot 1: seed unsettled session command and IN_DOUBT messaging delivery before host stop. */
export async function runCrashBoot1(ctx, mods, tracePath, statePath) {
  const { sessionReg, msgReg, owner } = await mountConductableStack(ctx, mods, new Map(), 25)

  const realDsh = mods.providerDsh.createDshRuntimeProvider(mods.providerDsh.createCordisDshHostPort(ctx), {
    providerInstanceId: 'dsh:real-crash',
    runtimeVersion: '0.4.1-alpha.1',
    defaultLlmProvider: 'host-e2e',
    defaultLlmModel: 'host-e2e-scripted-1',
  })

  const wrappedDsh = wrapProviderExecute(realDsh, async (ref, cmd, opts) => {
    if (cmd.kind === 'send' && cmd.content === 'crash-before-settle') {
      const st = readJson(statePath, { sessionEffects: 0, msgEffects: 0 })
      st.sessionEffects = (st.sessionEffects ?? 0) + 1
      writeJson(statePath, st)
      return { requestId: cmd.requestId, status: 'accepted' }
    }
    return realDsh.execute(ref, cmd, opts)
  })

  sessionReg.register('provider', {
    id: 'dsh:real-crash',
    apiRange: '^1.0.0',
    capabilities: realDsh.describe().supportedCapabilities,
    implementation: wrappedDsh,
  })
  await sessionReg.reconcileProvider('dsh:real-crash')

  const created = unwrapOk(
    await owner.session.command('create', {
      providerInstanceId: 'dsh:real-crash',
      requestId: 'host-crash-create-1',
      title: 'Real DSH Crash Session',
    }),
    'create crash session',
  )
  const sessionId = created.sessionId
  const sendRes = unwrapOk(
    await owner.session.command('send', {
      sessionId,
      requestId: 'host-crash-send-1',
      content: 'crash-before-settle',
    }),
    'unsettled send',
  )

  unwrapOk(
    await owner.organization.command('commit', {
      requestId: 'host-crash-org-1',
      changes: [
        { kind: 'createParticipant', id: 'p_crash_target', participantKind: 'agent', name: 'Crash Target' },
        { kind: 'grantCapability', principalId: 'p_crash_target', capability: '*', scopeId: 'personal' },
      ],
    }),
    'seed crash org',
  )
  unwrapOk(
    await owner.organization.command('bindEndpoint', {
      requestId: 'host-crash-bind-1',
      participantId: 'p_crash_target',
      endpointRef: 'dsh:crash-target',
      primary: true,
    }),
    'bind crash target',
  )

  let deliverDone = false
  msgReg.register('wakeupPolicy', {
    id: 'crash-immediate',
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
      const st = readJson(statePath, { sessionEffects: 0, msgEffects: 0 })
      st.msgEffects = (st.msgEffects ?? 0) + 1
      writeJson(statePath, st)
      deliverDone = true
      throw new Error('simulated transport crash after remote accept')
    },
  })

  const sentMsg = unwrapOk(
    await owner.messaging.command('send', {
      requestId: 'host-crash-msg-1',
      to: 'p_crash_target',
      scopeId: 'personal',
      kind: 'direct',
      content: [{ kind: 'text', text: 'in-doubt across real restart' }],
      delivery: 'wake',
    }),
    'send crash msg',
  )

  await waitForCondition(() => deliverDone)
  await waitForCondition(async () => {
    const d = unwrapOk(await owner.messaging.query('delivery', { deliveryId: sentMsg.deliveryId }), 'delivery check')
    return d.state === 'IN_DOUBT'
  })

  const st = readJson(statePath, {})
  st.sessionId = sessionId
  st.deliveryId = sentMsg.deliveryId
  st.boot1SendState = sendRes.state
  writeJson(statePath, st)
  emit(tracePath, 'crash/boot1-ready', { sessionId, deliveryId: sentMsg.deliveryId, sendState: sendRes.state })
}

/** Boot 2: fresh real DSH process over same SQLite DBs verifying IN_DOUBT recovery & zero blind resend. */
export async function runCrashBoot2(ctx, mods, tracePath, statePath) {
  const persisted = readJson(statePath, {})
  const { sessionReg, msgReg, owner } = await mountConductableStack(ctx, mods, new Map(), 25)

  const recoveredBeforeReg = unwrapOk(
    await owner.session.query('commandStatus', { requestId: 'host-crash-send-1' }),
    'recovered commandStatus',
  )

  const realDsh = mods.providerDsh.createDshRuntimeProvider(mods.providerDsh.createCordisDshHostPort(ctx), {
    providerInstanceId: 'dsh:real-crash',
    runtimeVersion: '0.4.1-alpha.1',
    defaultLlmProvider: 'host-e2e',
    defaultLlmModel: 'host-e2e-scripted-1',
  })
  const wrappedDsh = wrapProviderExecute(realDsh, (ref, cmd, opts) => {
    if (cmd.kind === 'send') {
      const st = readJson(statePath, {})
      st.sessionEffects = (st.sessionEffects ?? 0) + 1
      writeJson(statePath, st)
    }
    return realDsh.execute(ref, cmd, opts)
  })
  sessionReg.register('provider', {
    id: 'dsh:real-crash',
    apiRange: '^1.0.0',
    capabilities: realDsh.describe().supportedCapabilities,
    implementation: wrappedDsh,
  })
  await sessionReg.reconcileProvider('dsh:real-crash')

  const obsAfterRestart = unwrapOk(await owner.session.query('get', { sessionId: persisted.sessionId }), 'get restored')
  const replayedSend = unwrapOk(
    await owner.session.command('send', {
      sessionId: persisted.sessionId,
      requestId: 'host-crash-send-1',
      content: 'crash-before-settle',
    }),
    'replay unsettled send',
  )

  const deliveryBeforeReconcile = unwrapOk(
    await owner.messaging.query('delivery', { deliveryId: persisted.deliveryId }),
    'delivery before reconcile',
  )

  let boot2DeliverCalls = 0
  const reconciledIds = []
  msgReg.register('endpoint', {
    id: 'dsh',
    async deliver() {
      boot2DeliverCalls += 1
      const st = readJson(statePath, {})
      st.msgEffects = (st.msgEffects ?? 0) + 1
      writeJson(statePath, st)
      return []
    },
    async reconcile(deliveryId) {
      reconciledIds.push(deliveryId)
      return { kind: 'delivered', externalReceiptId: `ext-reconciled-${deliveryId}` }
    },
  })

  await waitForCondition(async () => {
    const d = unwrapOk(await owner.messaging.query('delivery', { deliveryId: persisted.deliveryId }), 'reconciled check')
    return d.state === 'delivered'
  })

  const deliveryAfterReconcile = unwrapOk(
    await owner.messaging.query('delivery', { deliveryId: persisted.deliveryId }),
    'delivery after reconcile',
  )
  const finalState = readJson(statePath, {})

  emit(tracePath, 'crash/boot2-summary', {
    recoveredStateBeforeReg: recoveredBeforeReg.state,
    restoredOwnership: obsAfterRestart.ownership,
    replayedSendState: replayedSend.state,
    replayedSendFlag: replayedSend.replayed,
    sessionEffects: finalState.sessionEffects,
    deliveryStateBeforeReconcile: deliveryBeforeReconcile.state,
    deliveryStateAfterReconcile: deliveryAfterReconcile.state,
    externalReceiptId: deliveryAfterReconcile.externalReceiptId,
    boot2DeliverCalls,
    msgEffects: finalState.msgEffects,
    reconciledIds,
  })
  emit(tracePath, 'probe/done')
}
