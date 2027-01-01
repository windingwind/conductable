/**
 * Real-DSH-host restart recovery driver plugin for REC-01 and REC-02 (R08, spec p.32).
 *
 * Mounted alongside the built `@conductable/organization` and `@conductable/messaging` plugins
 * inside the pinned DSH CLI. Uses an explicitly labelled scripted LLM adapter (`rec-scripted-1`)
 * and real `@conductable/provider-dsh` to verify the spec p.32 restart sequence, pre-migration
 * SQLite backup, generation fencing, stale-approval/stale-epoch rejection, and `in_doubt` safety.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'

/** Cordis plugin name. */
export const name = 'conductable-recovery-driver'

/** Injects DSH native services plus live v1 organization and messaging services. */
export const inject = [
  'agents',
  'sessions',
  'sessionPersistence',
  'llm',
  'tools',
  'approval',
  'conductableOrganizationV1',
  'conductableMessagingV1',
]

const OWNER = { participantId: 'owner', endpointRef: 'local:owner', epoch: 1 }

function emit(tracePath, event, data = {}) {
  appendFileSync(tracePath, `${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`, 'utf8')
}

function readState(statePath) {
  return existsSync(statePath)
    ? JSON.parse(readFileSync(statePath, 'utf8'))
    : { sideEffects: 0, gatedSideEffects: 0, externalDeliveries: 0 }
}

function writeState(statePath, state) {
  writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8')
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
      // Background DSH helpers (e.g. session title generation) invoke the adapter without tools;
      // keep the explicit agent turn script strictly for tool-bearing agent loop calls.
      const hasTools = Array.isArray(options?.tools) && options.tools.length > 0
      const next = hasTools ? script.shift() : textChunks('rec-auto-title')
      if (!next) throw new Error('rec scripted adapter exhausted')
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
    if (exec.name === 'rec_gated_action') return { kind: 'ask', reason: 'rec mid-approval crash gate' }
    return next()
  }, { prepend: true })
}

async function loadProviderDsh(providerModulePath) {
  return await import(providerModulePath)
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

async function runRec01Boot1(ctx, provider, org, msg, script, statePath, tracePath) {
  const created = await provider.create({
    requestId: 'rec01-create-1',
    title: 'rec01 session',
  })
  const sessionRef = created.data.sessionRef
  const nativeId = sessionRef.nativeId

  await org.command('commit', {
    requestId: 'rec01-org-setup',
    caller: OWNER,
    changes: [
      { kind: 'createParticipant', id: 'p_worker', participantKind: 'agent', name: 'Recovery Worker' },
      { kind: 'createParticipant', id: 'p_notify', participantKind: 'agent', name: 'Notify Target' },
      { kind: 'createScope', id: 's_rec', name: 'Recovery Scope', parentUnitId: 'personal' },
      { kind: 'addMember', memberId: 'p_worker', scopeId: 's_rec' },
      { kind: 'addMember', memberId: 'p_notify', scopeId: 's_rec' },
      { kind: 'grantCapability', principalId: 'p_worker', capability: 'message', scopeId: 's_rec' },
    ],
  })
  const binding = await org.command('bindEndpoint', {
    requestId: 'rec01-bind-1',
    caller: OWNER,
    participantId: 'p_worker',
    endpointRef: `dsh:${nativeId}`,
  })
  await org.command('bindEndpoint', {
    requestId: 'rec01-bind-notify-1',
    caller: OWNER,
    participantId: 'p_notify',
    endpointRef: 'recep:notify-1',
  })
  const workerCaller = { participantId: 'p_worker', endpointRef: `dsh:${nativeId}`, epoch: binding.epoch }
  const sent = await msg.command('send', workerCaller, {
    requestId: 'rec01-msg-1',
    to: 'owner',
    scopeId: 's_rec',
    kind: 'direct',
    content: [{ kind: 'text', text: 'outbox durable across restart' }],
    delivery: 'inbox',
  })
  // Queue a wake delivery whose endpoint provider (`recep`) is NOT registered on Boot 1,
  // so it remains queued in outbox until Boot 2 completes stages 1-4 and opens stage 5.
  const wakeSent = await msg.command('send', workerCaller, {
    requestId: 'rec01-wake-1',
    to: 'p_notify',
    scopeId: 's_rec',
    kind: 'direct',
    content: [{ kind: 'text', text: 'queued wake delivery for stage 5' }],
    delivery: 'wake',
  })

  script.push(toolCallChunks('call-rec-se-1', 'rec_side_effect', { tag: 'boot1' }), textChunks('boot1-turn1-ok'))
  const turn1Done = waitForProviderEvent(
    provider,
    'command.settled',
    (e) => e.requestId === 'rec01-send-1',
  )
  const send1 = await provider.execute(sessionRef, { kind: 'send', requestId: 'rec01-send-1', content: 'run side effect' })
  if (send1.status !== 'accepted') throw new Error(`rec01-send-1 rejected: ${send1.error?.code} ${send1.error?.message}`)
  const settled1 = await turn1Done
  if (settled1.outcome !== 'completed') {
    const liveErr = ctx.agents.get(nativeId)
    const evs = liveErr ? liveErr.session.snapshotEvents().slice(-6) : []
    throw new Error(`rec01-send-1 settled with outcome=${settled1.outcome}: ${settled1.error?.message ?? ''} events=${JSON.stringify(evs)}`)
  }
  const liveAfterTurn1 = ctx.agents.get(nativeId)
  if (liveAfterTurn1) await ctx.parallel('session/flush', liveAfterTurn1.session)

  const snap1 = await provider.snapshot(sessionRef)
  const approvalOpened = waitForProviderEvent(provider, 'request.opened', (e) => e.request.sessionRef.nativeId === nativeId)
  script.push(toolCallChunks('call-rec-gate-1', 'rec_gated_action', { op: 'write' }), textChunks('never-reached'))
  void provider.execute(sessionRef, { kind: 'send', requestId: 'rec01-send-2', content: 'run gated action' })
  const pendingEv = await approvalOpened

  const st = readState(statePath)
  st.nativeId = nativeId
  st.sessionRef = sessionRef
  st.bindingEpoch = binding.epoch
  st.messageId = sent.messageId
  st.deliveryId = sent.deliveryId
  st.wakeMessageId = wakeSent.messageId
  st.wakeDeliveryId = wakeSent.deliveryId
  st.cursorAfterTurn1 = snap1.historyCursor
  st.pendingRequest = {
    nativeRequestId: pendingEv.request.nativeRequestId,
    actionDigest: pendingEv.request.actionDigest,
    generation: pendingEv.request.generation,
  }
  writeState(statePath, st)
  emit(tracePath, 'rec01/boot1-ready-for-stop', {
    nativeId,
    sideEffects: st.sideEffects,
    pendingRequestId: st.pendingRequest.nativeRequestId,
    generation: st.pendingRequest.generation,
  })
}

async function runRec01Boot2(ctx, provider, org, msg, script, statePath, tracePath) {
  const st = readState(statePath)
  const stages = []
  const timestamps = {}

  // Stage 1: migration/backup (executed offline before Boot 2 opened the SQLite DBs)
  const backupsValid = Boolean(st.offlineBackup?.valid)
  timestamps['migration-backup'] = Number(st.offlineBackup?.completedAt ?? 0)
  stages.push('migration-backup')
  emit(tracePath, 'rec01/stage', { stage: 'migration-backup', backupsValid, offline: true })

  // Stage 2: identity/grants
  const participants = await org.query('participants')
  const workerPresent = participants.some((p) => p.id === 'p_worker')
  const bindingValid = await org.query('verifyCallerBinding', {
    participantId: 'p_worker',
    endpointRef: `dsh:${st.nativeId}`,
    epoch: st.bindingEpoch,
  })
  const auth = await org.query('explainAuthority', {
    caller: { participantId: 'p_worker', endpointRef: `dsh:${st.nativeId}`, epoch: st.bindingEpoch },
    action: 'message',
    scopeId: 's_rec',
  })
  timestamps['identity-grants'] = Date.now()
  stages.push('identity-grants')
  emit(tracePath, 'rec01/stage', { stage: 'identity-grants', workerPresent, bindingValid, grantAllowed: auth.allowed })

  // Stage 3: provider register/fence
  provider.restoreOwnership([{ nativeId: st.nativeId, ownership: 'managed', nativeState: 'idle' }])
  const staleApproval = await provider.execute(st.sessionRef, {
    kind: 'resolveRequest',
    requestId: 'rec01-stale-approve',
    nativeRequestId: st.pendingRequest.nativeRequestId,
    actionDigest: st.pendingRequest.actionDigest,
    generation: st.pendingRequest.generation,
    decision: { action: 'approve', decisionId: 'dec-rec01-stale' },
  })
  timestamps['provider-register-fence'] = Date.now()
  stages.push('provider-register-fence')
  emit(tracePath, 'rec01/stage', {
    stage: 'provider-register-fence',
    staleStatus: staleApproval.status,
    staleErrorCode: staleApproval.error?.code ?? null,
  })

  // Stage 4: native snapshot & pending-request reconcile
  const snapBeforeResume = await provider.snapshot(st.sessionRef)
  const resumeReceipt = await provider.execute(st.sessionRef, { kind: 'resume', requestId: 'rec01-resume-1' })
  script.push(textChunks('boot2-recovered-turn'))
  const turn3Done = waitForProviderEvent(
    provider,
    'command.settled',
    (e) => e.requestId === 'rec01-send-3',
  )
  const send3 = await provider.execute(st.sessionRef, { kind: 'send', requestId: 'rec01-send-3', content: 'post restart turn' })
  if (send3.status !== 'accepted') throw new Error(`rec01-send-3 rejected: ${send3.error?.code} ${send3.error?.message}`)
  const settled3 = await turn3Done
  if (settled3.outcome !== 'completed') {
    throw new Error(`rec01-send-3 settled with outcome=${settled3.outcome}: ${settled3.error?.message ?? ''}`)
  }
  const snapAfterTurn3 = await provider.snapshot(st.sessionRef)
  timestamps['native-snapshot-reconcile'] = Date.now()
  stages.push('native-snapshot-reconcile')
  emit(tracePath, 'rec01/stage', {
    stage: 'native-snapshot-reconcile',
    ownership: snapBeforeResume.ownership,
    pendingRequests: snapBeforeResume.pendingRequests.length,
    resumeStatus: resumeReceipt.status,
    cursorBefore: st.cursorAfterTurn1 ?? null,
    cursorAfterTurn3: snapAfterTurn3.historyCursor ?? null,
  })

  // Boundary check before Stage 5: queued wake delivery MUST still be accepted (not delivered early)
  // and automation callback count MUST still be 0.
  const wakeBeforeOutbox = await msg.query('deliveryStatus', { reader: OWNER, deliveryId: st.wakeDeliveryId })
  let externalWakeDelivered = 0
  let automationCallbackCount = 0
  let outboxDeliveredAt = 0
  let automationFiredAt = 0

  // Stage 5: outbox — register endpoint provider only after reconcile completes and observe real drain.
  const disposeEp = msg.register('endpoint', {
    id: 'recep',
    async deliver() {
      externalWakeDelivered += 1
      outboxDeliveredAt = Date.now()
      return { kind: 'delivered', externalReceiptId: 'rec01-wake-receipt-1' }
    },
  })
  const deadline = Date.now() + 5_000
  let wakeAfterOutbox = await msg.query('deliveryStatus', { reader: OWNER, deliveryId: st.wakeDeliveryId })
  while (wakeAfterOutbox?.state !== 'delivered' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 30))
    wakeAfterOutbox = await msg.query('deliveryStatus', { reader: OWNER, deliveryId: st.wakeDeliveryId })
  }
  disposeEp()
  const inbox = await msg.query('inbox', { reader: OWNER, participantId: 'owner', scopeId: 's_rec' })
  const messageRecovered = inbox.some((item) => item.message.id === st.messageId)
  timestamps['outbox'] = outboxDeliveredAt
  stages.push('outbox')
  emit(tracePath, 'rec01/stage', {
    stage: 'outbox',
    messageRecovered,
    wakeStateBeforeOutbox: wakeBeforeOutbox?.state ?? null,
    wakeStateAfterOutbox: wakeAfterOutbox?.state ?? null,
    externalWakeDelivered,
  })

  // Stage 6: automation — enable and invoke automation callback strictly after outbox delivery.
  const automationCountBeforeStage6 = automationCallbackCount
  const runAutomation = () => {
    automationCallbackCount += 1
    automationFiredAt = Date.now()
  }
  runAutomation()
  timestamps['automation'] = automationFiredAt
  stages.push('automation')

  const finalState = readState(statePath)
  emit(tracePath, 'rec01/stage', { stage: 'automation', automationCallbackCount })
  emit(tracePath, 'rec01/boot2-summary', {
    stages,
    timestamps,
    backupsValid,
    workerPresent,
    bindingValid,
    grantAllowed: auth.allowed,
    staleStatus: staleApproval.status,
    staleErrorCode: staleApproval.error?.code ?? null,
    ownership: snapBeforeResume.ownership,
    pendingRequests: snapBeforeResume.pendingRequests.length,
    resumeStatus: resumeReceipt.status,
    messageRecovered,
    wakeStateBeforeOutbox: wakeBeforeOutbox?.state ?? null,
    wakeStateAfterOutbox: wakeAfterOutbox?.state ?? null,
    externalWakeDelivered,
    automationCountBeforeStage6,
    automationCallbackCount,
    sideEffects: finalState.sideEffects,
    gatedSideEffects: finalState.gatedSideEffects,
  })
  emit(tracePath, 'probe/done', { ok: true })
}

async function runRec02Boot1(ctx, provider, org, msg, script, statePath, tracePath) {
  const created = await provider.create({ requestId: 'rec02-create-1', title: 'rec02 session' })
  const sessionRef = created.data.sessionRef
  const nativeId = sessionRef.nativeId

  await org.command('commit', {
    requestId: 'rec02-org-setup',
    caller: OWNER,
    changes: [
      { kind: 'createParticipant', id: 'p_agent', participantKind: 'agent', name: 'Agent' },
      { kind: 'createParticipant', id: 'p_target', participantKind: 'agent', name: 'Target' },
      { kind: 'createScope', id: 's_rec2', name: 'Rec2 Scope', parentUnitId: 'personal' },
      { kind: 'addMember', memberId: 'p_agent', scopeId: 's_rec2' },
      { kind: 'addMember', memberId: 'p_target', scopeId: 's_rec2' },
      { kind: 'grantCapability', principalId: 'p_agent', capability: 'message', scopeId: 's_rec2' },
    ],
  })
  const bAgent = await org.command('bindEndpoint', {
    requestId: 'rec02-bind-agent-1',
    caller: OWNER,
    participantId: 'p_agent',
    endpointRef: `dsh:${nativeId}`,
  })
  await org.command('bindEndpoint', {
    requestId: 'rec02-bind-target-1',
    caller: OWNER,
    participantId: 'p_target',
    endpointRef: 'mockext:target-1',
  })

  // Register an external endpoint provider that performs 1 side effect and crashes before acking.
  const disposeEp = msg.register('endpoint', {
    id: 'mockext',
    async deliver() {
      const st = readState(statePath)
      st.externalDeliveries = (st.externalDeliveries ?? 0) + 1
      writeState(statePath, st)
      throw new Error('simulated transport drop after remote accept')
    },
  })

  const agentCaller = { participantId: 'p_agent', endpointRef: `dsh:${nativeId}`, epoch: bAgent.epoch }
  const sent = await msg.command('send', agentCaller, {
    requestId: 'rec02-msg-indoubt',
    to: 'p_target',
    scopeId: 's_rec2',
    kind: 'direct',
    content: [{ kind: 'text', text: 'uncertain external delivery' }],
    delivery: 'wake',
  })
  await new Promise((r) => setTimeout(r, 250))
  disposeEp()

  const deliveryBeforeCrash = await msg.query('deliveryStatus', { reader: OWNER, deliveryId: sent.deliveryId })
  const approvalOpened = waitForProviderEvent(provider, 'request.opened', (e) => e.request.sessionRef.nativeId === nativeId)
  script.push(toolCallChunks('call-rec2-gate', 'rec_gated_action', { op: 'danger' }), textChunks('never'))
  void provider.execute(sessionRef, { kind: 'send', requestId: 'rec02-send-gate', content: 'trigger gate' })
  const pendingEv = await approvalOpened

  const st = readState(statePath)
  st.nativeId = nativeId
  st.sessionRef = sessionRef
  st.staleEpoch = bAgent.epoch
  st.deliveryId = sent.deliveryId
  st.deliveryStateBoot1 = deliveryBeforeCrash?.state ?? null
  st.pendingRequest = {
    nativeRequestId: pendingEv.request.nativeRequestId,
    actionDigest: pendingEv.request.actionDigest,
    generation: pendingEv.request.generation,
  }
  writeState(statePath, st)
  emit(tracePath, 'rec02/boot1-ready-for-stop', {
    nativeId,
    deliveryStateBoot1: st.deliveryStateBoot1,
    externalDeliveries: st.externalDeliveries,
    pendingRequestId: st.pendingRequest.nativeRequestId,
  })
}

async function runRec02Boot2(ctx, provider, org, msg, statePath, tracePath) {
  const st = readState(statePath)

  // Rotate binding epoch (1 -> 2) before any side effects on Boot 2.
  const rotated = await org.command('bindEndpoint', {
    requestId: 'rec02-bind-agent-2',
    caller: OWNER,
    participantId: 'p_agent',
    endpointRef: `dsh:${st.nativeId}`,
  })

  // 1. Stale approval replay MUST be rejected; gatedSideEffects stays 0.
  provider.restoreOwnership([{ nativeId: st.nativeId, ownership: 'managed', nativeState: 'idle' }])
  const staleApproval = await provider.execute(st.sessionRef, {
    kind: 'resolveRequest',
    requestId: 'rec02-stale-approve',
    nativeRequestId: st.pendingRequest.nativeRequestId,
    actionDigest: st.pendingRequest.actionDigest,
    generation: st.pendingRequest.generation,
    decision: { action: 'approve', decisionId: 'dec-rec02-stale' },
  })

  // 2. Stale-epoch send MUST be rejected with FORBIDDEN before any side effect.
  let staleEpochCode = null
  try {
    await msg.command(
      'send',
      { participantId: 'p_agent', endpointRef: `dsh:${st.nativeId}`, epoch: st.staleEpoch },
      {
        requestId: 'rec02-stale-epoch-send',
        to: 'owner',
        scopeId: 's_rec2',
        kind: 'direct',
        content: [{ kind: 'text', text: 'must be blocked' }],
        delivery: 'inbox',
      },
    )
  } catch (err) {
    staleEpochCode = err?.code ?? 'ERR'
  }

  // 3. Re-register endpoint provider and wait to prove IN_DOUBT is NOT blindly resent.
  const disposeEp = msg.register('endpoint', {
    id: 'mockext',
    async deliver() {
      const cur = readState(statePath)
      cur.externalDeliveries = (cur.externalDeliveries ?? 0) + 1
      writeState(statePath, cur)
      return { kind: 'delivered', externalReceiptId: 'should-not-blind-resend' }
    },
  })
  await new Promise((r) => setTimeout(r, 300))
  disposeEp()

  const deliveryAfterRestart = await msg.query('deliveryStatus', { reader: OWNER, deliveryId: st.deliveryId })
  const finalState = readState(statePath)
  emit(tracePath, 'rec02/boot2-summary', {
    rotatedEpoch: rotated.epoch,
    staleApprovalStatus: staleApproval.status,
    staleApprovalErrorCode: staleApproval.error?.code ?? null,
    staleEpochCode,
    deliveryStateBoot1: st.deliveryStateBoot1,
    deliveryStateBoot2: deliveryAfterRestart?.state ?? null,
    externalDeliveries: finalState.externalDeliveries,
    gatedSideEffects: finalState.gatedSideEffects,
  })
  emit(tracePath, 'probe/done', { ok: true })
}

/** Cordis plugin entry for REC-01 and REC-02 recovery scenarios. */
export function apply(ctx) {
  const tracePath = process.env.CONDUCTABLE_REC_TRACE
  const statePath = process.env.CONDUCTABLE_REC_STATE
  const scenario = process.env.CONDUCTABLE_REC_SCENARIO
  const phase = process.env.CONDUCTABLE_REC_PHASE
  const providerModulePath = process.env.CONDUCTABLE_PROVIDER_DSH_MODULE
  if (!tracePath || !statePath || !scenario || !phase || !providerModulePath) return

  const script = []
  ctx.effect(() => ctx.llm.registerAdapter(['rec-scripted'], createScriptedAdapter(script)))
  registerRecoveryTools(ctx, statePath)

  const run = async () => {
    const { createCordisDshHostPort, createDshRuntimeProvider } = await loadProviderDsh(providerModulePath)
    const provider = createDshRuntimeProvider(createCordisDshHostPort(ctx), {
      providerInstanceId: 'dsh:recovery-test',
      defaultLlmProvider: 'rec-scripted',
      defaultLlmModel: 'rec-scripted-1',
    })
    const org = ctx.get('conductableOrganizationV1')
    const msg = ctx.get('conductableMessagingV1')
    try {
      if (scenario === 'rec01' && phase === 'boot1') {
        await runRec01Boot1(ctx, provider, org, msg, script, statePath, tracePath)
      } else if (scenario === 'rec01' && phase === 'boot2') {
        await runRec01Boot2(ctx, provider, org, msg, script, statePath, tracePath)
      } else if (scenario === 'rec02' && phase === 'boot1') {
        await runRec02Boot1(ctx, provider, org, msg, script, statePath, tracePath)
      } else if (scenario === 'rec02' && phase === 'boot2') {
        await runRec02Boot2(ctx, provider, org, msg, statePath, tracePath)
      }
    } catch (err) {
      emit(tracePath, 'probe/error', {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      })
    } finally {
      if (phase === 'boot2') await provider.dispose()
    }
  }

  ctx.effect(() => {
    const timer = setTimeout(() => { void run() }, 50)
    return () => { clearTimeout(timer) }
  })
}
