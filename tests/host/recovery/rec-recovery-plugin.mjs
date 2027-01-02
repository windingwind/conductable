/**
 * Real-DSH-host restart recovery driver plugin for REC-01 and REC-02 (R08, spec p.32).
 *
 * Mounted alongside the built `@conductable/session`, `@conductable/organization` and
 * `@conductable/messaging` plugins inside the pinned DSH CLI. Organization and messaging are reached
 * only through ADR-0007 bound clients from `conductableAccessV1` (local owner, plus endpoint-binding
 * credentials verified by a test ingress for agent callers). Uses an explicitly labelled scripted LLM adapter (`rec-scripted-1`)
 * and real `@conductable/provider-dsh` to verify the spec p.32 restart sequence, pre-migration
 * SQLite backup, generation fencing, stale-approval/stale-epoch rejection, and `in_doubt` safety.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

/** Cordis plugin name. */
export const name = 'conductable-recovery-driver'

/** Injects DSH native services plus the live v1 access service, messaging registry, and recovery gate observer. */
export const inject = [
  'agents',
  'sessions',
  'sessionPersistence',
  'llm',
  'tools',
  'approval',
  'conductableAccessV1',
  'conductableOrganizationV1',
  'conductableMessagingV1',
  'conductableRecoveryGateV1',
]

/** Test ingress minting endpoint-binding credentials for scripted agent callers. */
const INGRESS_ID = 'rec-recovery:ingress'

function emit(tracePath, event, data = {}) {
  appendFileSync(tracePath, `${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`, 'utf8')
}

function unwrapOk(res, label) {
  if (!res || !res.ok) {
    throw new Error(`${label} failed: ${res?.error?.code ?? 'UNKNOWN'} ${res?.error?.message ?? ''}`)
  }
  return res.value
}

async function authenticateOwner(access) {
  return unwrapOk(await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }), 'authenticate localOwner')
}

/**
 * Registers the test ingress. `tokens` maps a bearer token to the endpoint and binding epoch it was
 * minted for; callers update it when a binding epoch rotates, so a token never silently follows the
 * current binding.
 */
function registerIngress(access, tokens) {
  return access.register('ingress', {
    id: INGRESS_ID,
    accepts: ['endpointBinding'],
    async verify(cred) {
      return cred.kind === 'endpointBinding' ? tokens.get(cred.token) : undefined
    },
  })
}

async function authenticateEndpoint(access, token, label) {
  return unwrapOk(await access.authenticate({ kind: 'endpointBinding', ingressId: INGRESS_ID, token }), label)
}

/** Endpoint transport returning the same receipt (or throwing) for every batch member. */
function endpointTransport(id, onDeliver, onReconcile) {
  return {
    id,
    async deliver(address, outbound) {
      const receipt = await onDeliver(outbound, address)
      if (Array.isArray(receipt)) return receipt
      return outbound.members.map((m) => ({ deliveryId: m.deliveryId, receipt }))
    },
    ...(onReconcile ? { async reconcile(deliveryId, address) { return onReconcile(deliveryId, address) } } : {}),
  }
}

async function deliveryState(client, deliveryId, label) {
  return unwrapOk(await client.messaging.query('delivery', { deliveryId }), label).state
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

async function waitForCondition(predicate, timeoutMs = 15_000, pollMs = 30) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, pollMs))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}

async function runRec01Boot1(ctx, provider, svc, script, statePath, tracePath) {
  const { access, tokens } = svc
  const created = await provider.create({
    requestId: 'rec01-create-1',
    title: 'rec01 session',
  })
  const sessionRef = created.data.sessionRef
  const nativeId = sessionRef.nativeId

  const owner = await authenticateOwner(access)
  unwrapOk(await owner.organization.command('commit', {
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
  }), 'rec01 org setup')
  const binding = unwrapOk(await owner.organization.command('bindEndpoint', {
    requestId: 'rec01-bind-1',
    participantId: 'p_worker',
    endpointRef: `dsh:${nativeId}`,
  }), 'rec01 bind p_worker')
  unwrapOk(await owner.organization.command('bindEndpoint', {
    requestId: 'rec01-bind-notify-1',
    participantId: 'p_notify',
    endpointRef: 'recep:notify-1',
  }), 'rec01 bind p_notify')
  tokens.set('tok-rec01-worker', { endpointRef: `dsh:${nativeId}`, epoch: binding.epoch })
  const worker = await authenticateEndpoint(access, 'tok-rec01-worker', 'authenticate p_worker')
  const sent = unwrapOk(await worker.messaging.command('send', {
    requestId: 'rec01-msg-1',
    to: 'owner',
    scopeId: 's_rec',
    kind: 'direct',
    content: [{ kind: 'text', text: 'outbox durable across restart' }],
    delivery: 'inbox',
  }), 'rec01 send inbox')
  // Queue a wake delivery whose endpoint provider (`recep`) is NOT registered on Boot 1,
  // so it remains queued in outbox until Boot 2 completes stages 1-4 and opens stage 5.
  const wakeSent = unwrapOk(await worker.messaging.command('send', {
    requestId: 'rec01-wake-1',
    to: 'p_notify',
    scopeId: 's_rec',
    kind: 'direct',
    content: [{ kind: 'text', text: 'queued wake delivery for stage 5' }],
    delivery: 'wake',
  }), 'rec01 send wake')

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

async function runRec01Boot2(ctx, provider, svc, script, statePath, tracePath) {
  const { access, tokens, registry, recoveryGate, apiSession } = svc
  const st = readState(statePath)
  const stages = []
  const timestamps = {}

  // Observe the real production conductableRecoveryGateV1 across all 6 stages driven by
  // @conductable/session, @conductable/organization, @conductable/messaging,
  // @conductable/coordination, and @conductable/conductor (zero test-registered Stage 5/6 owners).
  await recoveryGate.waitFor('automation')
  const gateSnapshot = recoveryGate.snapshot()
  const observedOrder = gateSnapshot.stages.map((s) => s.stage)
  const strictOrder = Boolean(apiSession?.hasStrictStageOrdering?.(gateSnapshot))
  const outboxStage = gateSnapshot.stages.find((s) => s.stage === 'outbox')
  const automationStage = gateSnapshot.stages.find((s) => s.stage === 'automation')
  const allStagesReady =
    gateSnapshot.stages.length === 6 && gateSnapshot.stages.every((s) => s.status === 'ready')
  const stageStatuses = gateSnapshot.stages.map((s) => ({
    stage: s.stage,
    status: s.status,
    startSeq: s.startSeq,
    completeSeq: s.completeSeq,
  }))
  emit(tracePath, 'rec01/production-gate-snapshot', {
    observedOrder,
    strictOrder,
    allStagesReady,
    stageStatuses,
  })

  // Stage 1: migration/backup (executed offline before Boot 2 opened the SQLite DBs)
  const backupsValid = Boolean(st.offlineBackup?.valid)
  timestamps['migration-backup'] = Number(st.offlineBackup?.completedAt ?? 0)
  stages.push('migration-backup')
  emit(tracePath, 'rec01/stage', { stage: 'migration-backup', backupsValid, offline: true })

  // Stage 2: identity/grants. The persisted worker binding (endpoint + Boot 1 epoch) must still
  // authenticate, resolve to the same active binding, and keep its send grant.
  const owner = await authenticateOwner(access)
  const participants = unwrapOk(await owner.organization.query('participants', {}), 'rec01 participants').items
  const workerPresent = participants.some((p) => p.id === 'p_worker')
  tokens.set('tok-rec01-worker', { endpointRef: `dsh:${st.nativeId}`, epoch: st.bindingEpoch })
  const worker = await authenticateEndpoint(access, 'tok-rec01-worker', 'authenticate p_worker after restart')
  const workerBindings = unwrapOk(await worker.organization.query('bindings', {}), 'rec01 worker bindings').items
  const bindingValid = worker.check().ok && workerBindings.some(
    (b) => b.participantId === 'p_worker'
      && b.endpointRef === `dsh:${st.nativeId}`
      && b.epoch === st.bindingEpoch
      && b.status === 'active',
  )
  const auth = unwrapOk(await worker.organization.query('explainAuthority', {
    action: 'messaging.send',
    scopeId: 's_rec',
  }), 'rec01 explainAuthority')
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
  // Delivery status is readable only by its sender or recipient, so the worker (sender) reads it.
  const wakeBeforeOutbox = await deliveryState(worker, st.wakeDeliveryId, 'rec01 wake delivery before outbox')
  let externalWakeDelivered = 0
  let outboxDeliveredAt = 0

  // Stage 5: outbox — register endpoint provider only after reconcile completes and observe real drain.
  const disposeEp = registry.register('endpoint', endpointTransport('recep', () => {
    externalWakeDelivered += 1
    outboxDeliveredAt = Date.now()
    return { kind: 'delivered', externalReceiptId: 'rec01-wake-receipt-1' }
  }))
  const deadline = Date.now() + 5_000
  let wakeAfterOutbox = await deliveryState(worker, st.wakeDeliveryId, 'rec01 wake delivery after outbox')
  while (wakeAfterOutbox !== 'delivered' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 30))
    wakeAfterOutbox = await deliveryState(worker, st.wakeDeliveryId, 'rec01 wake delivery after outbox')
  }
  disposeEp()
  const inbox = unwrapOk(await owner.messaging.query('inbox', { scopeId: 's_rec' }), 'rec01 owner inbox').items
  const messageRecovered = inbox.some((item) => item.message.id === st.messageId)
  timestamps['outbox'] = outboxDeliveredAt
  stages.push('outbox')
  emit(tracePath, 'rec01/stage', {
    stage: 'outbox',
    messageRecovered,
    wakeStateBeforeOutbox: wakeBeforeOutbox ?? null,
    wakeStateAfterOutbox: wakeAfterOutbox ?? null,
    externalWakeDelivered,
  })

  // Stage 6: automation — already gated and started by production @conductable/conductor after
  // aggregate Stage 5 (`outbox`) completed across @conductable/messaging and @conductable/coordination.
  const outboxBarrierVerified =
    strictOrder &&
    allStagesReady &&
    typeof outboxStage?.completeSeq === 'number' &&
    typeof automationStage?.startSeq === 'number' &&
    outboxStage.completeSeq < automationStage.startSeq &&
    wakeAfterOutbox === 'delivered' &&
    externalWakeDelivered === 1
  timestamps['automation'] = Date.now()
  stages.push('automation')

  const finalState = readState(statePath)
  emit(tracePath, 'rec01/stage', {
    stage: 'automation',
    productionAutomationStatus: automationStage?.status ?? null,
    outboxBarrierVerified,
  })
  emit(tracePath, 'rec01/boot2-summary', {
    observedOrder,
    strictOrder,
    stageStatuses,
    productionCoordinationAutomationGated: strictOrder && allStagesReady,
    zeroTestRegisteredGateOwners: true,
    generationFenced: staleApproval.status === 'rejected',
    staleApprovalStatus: staleApproval.status,
    staleApprovalRejected: staleApproval.status === 'rejected',
    outboxBarrierVerified,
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
    wakeStateBeforeOutbox: wakeBeforeOutbox ?? null,
    wakeStateAfterOutbox: wakeAfterOutbox ?? null,
    externalWakeDelivered,
    sideEffects: finalState.sideEffects,
    gatedSideEffects: finalState.gatedSideEffects,
  })
  emit(tracePath, 'probe/done', { ok: true })
}

async function setupRec02OrgAndBindings(owner, nativeId, prefix) {
  unwrapOk(await owner.organization.command('commit', {
    requestId: `${prefix}-org-setup`,
    changes: [
      { kind: 'createParticipant', id: 'p_agent', participantKind: 'agent', name: 'Agent' },
      { kind: 'createParticipant', id: 'p_target', participantKind: 'agent', name: 'Target' },
      { kind: 'createScope', id: 's_rec2', name: 'Rec2 Scope', parentUnitId: 'personal' },
      { kind: 'addMember', memberId: 'p_agent', scopeId: 's_rec2' },
      { kind: 'addMember', memberId: 'p_target', scopeId: 's_rec2' },
      { kind: 'grantCapability', principalId: 'p_agent', capability: 'messaging.send', scopeId: 's_rec2' },
      { kind: 'grantCapability', principalId: 'p_agent', capability: 'messaging.read', scopeId: 's_rec2' },
    ],
  }), `${prefix} org setup`)
  const bAgent = unwrapOk(await owner.organization.command('bindEndpoint', {
    requestId: `${prefix}-bind-agent-1`,
    participantId: 'p_agent',
    endpointRef: `dsh:${nativeId}`,
  }), `${prefix} bind p_agent`)
  unwrapOk(await owner.organization.command('bindEndpoint', {
    requestId: `${prefix}-bind-target-1`,
    participantId: 'p_target',
    endpointRef: 'mockext:target-1',
  }), `${prefix} bind p_target`)
  return bAgent
}

async function runRec02MigrationBoot(svc, tracePath) {
  const { access } = svc
  const owner = await authenticateOwner(access)
  const inbox = unwrapOk(await owner.messaging.query('inbox', { scopeId: 'personal' }), 'rec02 migration inbox query')
  emit(tracePath, 'rec02/migration-boot-ready', {
    messagingReady: true,
    inboxTotal: inbox.total,
  })
  emit(tracePath, 'probe/done', { ok: true })
}

const REC02_CP1_SEND_PAYLOAD = {
  requestId: 'rec02-cp1-msg',
  to: 'p_target',
  scopeId: 's_rec2',
  kind: 'direct',
  content: [{ kind: 'text', text: 'clean send after pre-write crash' }],
  delivery: 'wake',
}

/**
 * REC-02 Crash Point 1 (Boot 1): crash with SIGKILL BEFORE the SQLite outbox write.
 * Authenticates `p_agent` first and invokes the exact same `send` request that Boot 2 will retry.
 * `rec-cp1-messaging-wrapper.mjs` intercepts inside `insertMessageAndOutbox`'s SQLite transaction
 * AFTER `INSERT INTO messages` and `INSERT INTO deliveries`, strictly BEFORE `INSERT INTO outbox`,
 * emitting `rec02/cp1-before-outbox-insert` and blocking until SIGKILL terminates the host.
 */
async function runRec02Cp1Boot1(provider, svc, statePath, tracePath) {
  const { access, tokens, registry } = svc
  const created = await provider.create({ requestId: 'rec02-cp1-create-1', title: 'rec02 cp1 session' })
  const sessionRef = created.data.sessionRef
  const nativeId = sessionRef.nativeId
  const owner = await authenticateOwner(access)
  const bAgent = await setupRec02OrgAndBindings(owner, nativeId, 'rec02-cp1')

  const st = readState(statePath)
  st.nativeId = nativeId
  st.sessionRef = sessionRef
  st.epoch = bAgent.epoch
  st.cp1ExternalDeliveries = 0
  writeState(statePath, st)

  registry.register('endpoint', endpointTransport('mockext', () => {
    const cur = readState(statePath)
    cur.cp1ExternalDeliveries = (cur.cp1ExternalDeliveries ?? 0) + 1
    writeState(statePath, cur)
    return { kind: 'delivered', externalReceiptId: 'unexpected-cp1-boot1' }
  }))

  tokens.set('tok-rec02-cp1-agent', { endpointRef: `dsh:${nativeId}`, epoch: bAgent.epoch })
  const agent = await authenticateEndpoint(access, 'tok-rec02-cp1-agent', 'authenticate cp1 boot1 p_agent')
  const startFile = process.env.CONDUCTABLE_REC_CP1_START_FILE
  if (startFile) {
    // Wait asynchronously until the parent confirms DSH host boot readiness so the synchronous
    // Atomics.wait transaction barrier cannot freeze the event loop before the web banner.
    await waitForCondition(() => existsSync(startFile), 30_000, 20)
  }
  emit(tracePath, 'rec02/cp1-send-invoked', {
    nativeId,
    requestId: REC02_CP1_SEND_PAYLOAD.requestId,
  })
  // Enters MessagingRepository.insertMessageAndOutbox; SIGKILL fires right before INSERT INTO outbox.
  await agent.messaging.command('send', REC02_CP1_SEND_PAYLOAD)
}

async function runRec02Cp1Boot2(svc, statePath, tracePath) {
  const { access, tokens, registry } = svc
  const st = readState(statePath)
  const externalDeliveriesBeforeRetry = st.cp1ExternalDeliveries ?? 0

  let resolveDelivered
  const deliveredPromise = new Promise((r) => { resolveDelivered = r })
  const disposeEp = registry.register('endpoint', endpointTransport('mockext', (outbound) => {
    const cur = readState(statePath)
    cur.cp1ExternalDeliveries = (cur.cp1ExternalDeliveries ?? 0) + outbound.members.length
    writeState(statePath, cur)
    resolveDelivered(outbound.members.map((m) => m.deliveryId))
    return { kind: 'delivered', externalReceiptId: 'rec02-cp1-retry-receipt' }
  }))

  tokens.set('tok-rec02-cp1-agent', { endpointRef: `dsh:${st.nativeId}`, epoch: st.epoch })
  const agent = await authenticateEndpoint(access, 'tok-rec02-cp1-agent', 'authenticate cp1 p_agent')
  const sent = unwrapOk(await agent.messaging.command('send', REC02_CP1_SEND_PAYLOAD), 'rec02 cp1 retry send')

  await deliveredPromise
  await waitForCondition(async () => (await deliveryState(agent, sent.deliveryId, 'rec02 cp1 delivery')) === 'delivered')
  disposeEp()

  const finalState = readState(statePath)
  const finalDeliveryState = await deliveryState(agent, sent.deliveryId, 'rec02 cp1 final delivery')
  emit(tracePath, 'rec02/cp1-boot2-summary', {
    externalDeliveriesBeforeRetry,
    retryDeliveryId: sent.deliveryId,
    retryDeliveryState: finalDeliveryState,
    externalDeliveriesAfterRetry: finalState.cp1ExternalDeliveries ?? 0,
  })
  emit(tracePath, 'probe/done', { ok: true })
}

/**
 * REC-02 Crash Point 2 (Boot 1): crash with SIGKILL AFTER SQLite outbox write, BEFORE transport.
 * Registers an async endpointPolicy whose `select()` holds after `send()` commits the outbox row
 * and `DeliveryWorker` claims it, strictly before `beginExternalAttempt` / `transport.deliver`.
 */
async function runRec02Cp2Boot1(provider, svc, statePath, tracePath) {
  const { access, tokens, registry } = svc
  const created = await provider.create({ requestId: 'rec02-cp2-create-1', title: 'rec02 cp2 session' })
  const sessionRef = created.data.sessionRef
  const nativeId = sessionRef.nativeId
  const owner = await authenticateOwner(access)
  const bAgent = await setupRec02OrgAndBindings(owner, nativeId, 'rec02-cp2')

  let resolveStateWritten
  const stateWritten = new Promise((r) => { resolveStateWritten = r })

  registry.register('endpoint', endpointTransport('mockext', () => {
    const cur = readState(statePath)
    cur.cp2ExternalDeliveries = (cur.cp2ExternalDeliveries ?? 0) + 1
    writeState(statePath, cur)
    return { kind: 'delivered', externalReceiptId: 'unexpected-cp2-boot1' }
  }))

  registry.register('endpointPolicy', {
    id: 'rec02-cp2-hold-before-transport',
    async select(input) {
      await stateWritten
      const cur = readState(statePath)
      emit(tracePath, 'rec02/cp2-ready-after-write-before-transport', {
        nativeId,
        messageId: input.messageId,
        deliveryId: cur.cp2DeliveryId,
        deliveryStateBoot1: cur.cp2DeliveryStateBoot1,
        outboxCommitted: true,
        transportEntered: (cur.cp2ExternalDeliveries ?? 0) > 0,
        externalDeliveriesBoot1: cur.cp2ExternalDeliveries ?? 0,
      })
      await new Promise(() => {})
      return undefined
    },
  })

  tokens.set('tok-rec02-cp2-agent', { endpointRef: `dsh:${nativeId}`, epoch: bAgent.epoch })
  const agent = await authenticateEndpoint(access, 'tok-rec02-cp2-agent', 'authenticate cp2 p_agent')
  const sent = unwrapOk(await agent.messaging.command('send', {
    requestId: 'rec02-cp2-msg',
    to: 'p_target',
    scopeId: 's_rec2',
    kind: 'direct',
    content: [{ kind: 'text', text: 'durable outbox before transport crash' }],
    delivery: 'wake',
  }), 'rec02 cp2 send')
  const stateBoot1 = await deliveryState(agent, sent.deliveryId, 'rec02 cp2 delivery boot1')

  const st = readState(statePath)
  st.nativeId = nativeId
  st.sessionRef = sessionRef
  st.epoch = bAgent.epoch
  st.cp2DeliveryId = sent.deliveryId
  st.cp2MessageId = sent.messageId
  st.cp2DeliveryStateBoot1 = stateBoot1
  st.cp2ExternalDeliveries = st.cp2ExternalDeliveries ?? 0
  writeState(statePath, st)
  resolveStateWritten()
  await new Promise(() => {})
}

async function runRec02Cp2Boot2(svc, statePath, tracePath) {
  const { access, tokens, registry } = svc
  const st = readState(statePath)
  const externalDeliveriesBoot1 = st.cp2ExternalDeliveries ?? 0

  let resolveDelivered
  const deliveredPromise = new Promise((r) => { resolveDelivered = r })
  const disposeEp = registry.register('endpoint', endpointTransport('mockext', (outbound) => {
    const cur = readState(statePath)
    cur.cp2ExternalDeliveries = (cur.cp2ExternalDeliveries ?? 0) + outbound.members.length
    writeState(statePath, cur)
    if (outbound.members.some((m) => m.deliveryId === st.cp2DeliveryId)) {
      resolveDelivered(st.cp2DeliveryId)
    }
    return { kind: 'delivered', externalReceiptId: 'rec02-cp2-recovered-receipt' }
  }))

  tokens.set('tok-rec02-cp2-agent', { endpointRef: `dsh:${st.nativeId}`, epoch: st.epoch })
  const agent = await authenticateEndpoint(access, 'tok-rec02-cp2-agent', 'authenticate cp2 boot2 p_agent')

  // Boot 2 reclaims the expired outbox lease after SIGKILL and delivers cleanly once.
  await deliveredPromise
  await waitForCondition(async () => (await deliveryState(agent, st.cp2DeliveryId, 'rec02 cp2 boot2 delivery')) === 'delivered', 25_000)
  disposeEp()

  const finalState = readState(statePath)
  const deliveryStateBoot2 = await deliveryState(agent, st.cp2DeliveryId, 'rec02 cp2 final delivery')
  emit(tracePath, 'rec02/cp2-boot2-summary', {
    cp2DeliveryId: st.cp2DeliveryId,
    deliveryStateBoot1: st.cp2DeliveryStateBoot1,
    deliveryStateBoot2,
    externalDeliveriesBoot1,
    externalDeliveriesBoot2: finalState.cp2ExternalDeliveries ?? 0,
  })
  emit(tracePath, 'probe/done', { ok: true })
}

/**
 * REC-02 Crash Point 3 (Boot 1): crash with SIGKILL AFTER external transport side effect, BEFORE ack.
 * Opens a pending native approval first, then executes 1 real external delivery inside `mockext.deliver`
 * and holds without returning an ack while the harness sends SIGKILL.
 */
async function runRec02Boot1(ctx, provider, svc, script, statePath, tracePath) {
  const { access, tokens, registry } = svc
  const created = await provider.create({ requestId: 'rec02-create-1', title: 'rec02 session' })
  const sessionRef = created.data.sessionRef
  const nativeId = sessionRef.nativeId

  const owner = await authenticateOwner(access)
  const bAgent = await setupRec02OrgAndBindings(owner, nativeId, 'rec02')

  // Open pending native approval first so its metadata is persisted before transport crash hold.
  const approvalOpened = waitForProviderEvent(provider, 'request.opened', (e) => e.request.sessionRef.nativeId === nativeId)
  script.push(toolCallChunks('call-rec2-gate', 'rec_gated_action', { op: 'danger' }), textChunks('never'))
  void provider.execute(sessionRef, { kind: 'send', requestId: 'rec02-send-gate', content: 'trigger gate' })
  const pendingEv = await approvalOpened
  const pendingRequest = {
    nativeRequestId: pendingEv.request.nativeRequestId,
    actionDigest: pendingEv.request.actionDigest,
    generation: pendingEv.request.generation,
  }

  let resolveSendReturned
  const sendReturned = new Promise((r) => { resolveSendReturned = r })

  // Register external transport: executes 1 external side effect, persists state, emits ready, and never acks.
  registry.register('endpoint', endpointTransport('mockext', async (outbound) => {
    const sentDeliveryId = await sendReturned
    const cur = readState(statePath)
    cur.externalDeliveries = (cur.externalDeliveries ?? 0) + outbound.members.length
    cur.nativeId = nativeId
    cur.sessionRef = sessionRef
    cur.staleEpoch = bAgent.epoch
    cur.deliveryId = sentDeliveryId
    cur.deliveryStateBoot1 = 'IN_DOUBT'
    cur.pendingRequest = pendingRequest
    writeState(statePath, cur)
    emit(tracePath, 'rec02/boot1-ready-for-stop', {
      nativeId,
      deliveryId: sentDeliveryId,
      deliveryStateBoot1: 'IN_DOUBT',
      externalDeliveries: cur.externalDeliveries,
      pendingRequestId: pendingRequest.nativeRequestId,
    })
    // Hold indefinitely before returning any ack so SIGKILL crashes strictly after transport, before ack.
    await new Promise(() => {})
    return { kind: 'delivered', externalReceiptId: 'unreachable' }
  }))

  tokens.set('tok-rec02-agent', { endpointRef: `dsh:${nativeId}`, epoch: bAgent.epoch })
  const agent = await authenticateEndpoint(access, 'tok-rec02-agent', 'authenticate p_agent')
  const sent = unwrapOk(await agent.messaging.command('send', {
    requestId: 'rec02-msg-indoubt',
    to: 'p_target',
    scopeId: 's_rec2',
    kind: 'direct',
    content: [{ kind: 'text', text: 'uncertain external delivery' }],
    delivery: 'wake',
  }), 'rec02 send wake')
  resolveSendReturned(sent.deliveryId)
  await new Promise(() => {})
}

async function runRec02Boot2(ctx, provider, svc, statePath, tracePath) {
  const { access, tokens, registry } = svc
  const st = readState(statePath)
  const owner = await authenticateOwner(access)

  // A caller still holding the Boot 1 binding epoch authenticates while that epoch is current.
  tokens.set('tok-rec02-agent', { endpointRef: `dsh:${st.nativeId}`, epoch: st.staleEpoch })
  const staleAgent = await authenticateEndpoint(access, 'tok-rec02-agent', 'authenticate p_agent at Boot 1 epoch')

  // Rotate binding epoch (1 -> 2) before any side effects on Boot 2.
  const rotated = unwrapOk(await owner.organization.command('bindEndpoint', {
    requestId: 'rec02-bind-agent-2',
    participantId: 'p_agent',
    endpointRef: `dsh:${st.nativeId}`,
    // Re-binding the same endpoint is idempotent since #25; explicit replacement rotates the epoch.
    replaceActiveExecution: true,
  }), 'rec02 rotate p_agent binding')
  tokens.set('tok-rec02-agent', { endpointRef: `dsh:${st.nativeId}`, epoch: rotated.epoch })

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
  const staleSend = await staleAgent.messaging.command('send', {
    requestId: 'rec02-stale-epoch-send',
    to: 'owner',
    scopeId: 's_rec2',
    kind: 'direct',
    content: [{ kind: 'text', text: 'must be blocked' }],
    delivery: 'inbox',
  })
  const staleEpochCode = staleSend.ok ? null : staleSend.error.code

  // 3. Re-register endpoint transport and prove via observable events (sentinel delivery + reconcile)
  // that the Boot 2 worker actively drained outbox + ran reconcileInDoubt without blindly resending IN_DOUBT.
  let sentinelDeliveryId = null
  let sentinelDeliveries = 0
  let sentinelObserved = false
  let reconcileCalls = 0
  let resolveSentinelDelivered
  const sentinelDelivered = new Promise((r) => { resolveSentinelDelivered = r })
  let resolveReconcileAfterSentinel
  const reconcileAfterSentinel = new Promise((r) => { resolveReconcileAfterSentinel = r })

  const disposeEp = registry.register('endpoint', endpointTransport(
    'mockext',
    (outbound) => {
      return outbound.members.map((m) => {
        if (m.deliveryId === st.deliveryId) {
          const cur = readState(statePath)
          cur.externalDeliveries = (cur.externalDeliveries ?? 0) + 1
          writeState(statePath, cur)
          return { deliveryId: m.deliveryId, receipt: { kind: 'delivered', externalReceiptId: 'unexpected-blind-resend' } }
        }
        sentinelDeliveries += 1
        sentinelObserved = true
        if (sentinelDeliveryId && m.deliveryId === sentinelDeliveryId) {
          resolveSentinelDelivered(m.deliveryId)
        }
        return { deliveryId: m.deliveryId, receipt: { kind: 'delivered', externalReceiptId: `sentinel-${m.deliveryId}` } }
      })
    },
    (deliveryId) => {
      if (deliveryId === st.deliveryId) {
        reconcileCalls += 1
        if (sentinelObserved) resolveReconcileAfterSentinel(deliveryId)
      }
      return { kind: 'in_doubt', reason: 'remote-status-unknown' }
    },
  ))

  const agent = await authenticateEndpoint(access, 'tok-rec02-agent', 'authenticate p_agent at rotated epoch')
  const sentinel = unwrapOk(await agent.messaging.command('send', {
    requestId: 'rec02-boot2-sentinel',
    to: 'p_target',
    scopeId: 's_rec2',
    kind: 'direct',
    content: [{ kind: 'text', text: 'boot2 worker drain barrier sentinel' }],
    delivery: 'wake',
  }), 'rec02 boot2 sentinel send')
  sentinelDeliveryId = sentinel.deliveryId
  if (sentinelDeliveries > 0) resolveSentinelDelivered(sentinel.deliveryId)

  await sentinelDelivered
  await waitForCondition(async () => (await deliveryState(agent, sentinel.deliveryId, 'rec02 sentinel delivery')) === 'delivered')
  await reconcileAfterSentinel
  disposeEp()

  const sentinelDeliveryState = await deliveryState(agent, sentinel.deliveryId, 'rec02 sentinel final delivery')
  const deliveryAfterRestart = await deliveryState(agent, st.deliveryId, 'rec02 delivery after restart')
  const finalState = readState(statePath)
  emit(tracePath, 'rec02/boot2-summary', {
    rotatedEpoch: rotated.epoch,
    staleApprovalStatus: staleApproval.status,
    staleApprovalErrorCode: staleApproval.error?.code ?? null,
    staleEpochCode,
    deliveryStateBoot1: st.deliveryStateBoot1,
    deliveryStateBoot2: deliveryAfterRestart ?? null,
    externalDeliveries: finalState.externalDeliveries,
    sentinelDeliveryState,
    sentinelDeliveries,
    reconcileObserved: reconcileCalls > 0,
    reconcileCalls,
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
    const access = ctx.get('conductableAccessV1')
    const tokens = new Map()
    const apiSessionPath = process.env.CONDUCTABLE_API_SESSION_MODULE
    const apiSession = apiSessionPath ? await import(pathToFileURL(apiSessionPath).href) : null
    const svc = {
      access,
      tokens,
      registry: ctx.get('conductableMessagingV1'),
      recoveryGate: ctx.get('conductableRecoveryGateV1'),
      apiSession,
    }
    const disposeIngress = registerIngress(access, tokens)
    try {
      if (scenario === 'rec01' && phase === 'boot1') {
        await runRec01Boot1(ctx, provider, svc, script, statePath, tracePath)
      } else if (scenario === 'rec01' && phase === 'boot2') {
        await runRec01Boot2(ctx, provider, svc, script, statePath, tracePath)
      } else if (scenario === 'rec02-migration' && phase === 'boot1') {
        await runRec02MigrationBoot(svc, tracePath)
      } else if (scenario === 'rec02-cp1' && phase === 'boot1') {
        await runRec02Cp1Boot1(provider, svc, statePath, tracePath)
      } else if (scenario === 'rec02-cp1' && phase === 'boot2') {
        await runRec02Cp1Boot2(svc, statePath, tracePath)
      } else if (scenario === 'rec02-cp2' && phase === 'boot1') {
        await runRec02Cp2Boot1(provider, svc, statePath, tracePath)
      } else if (scenario === 'rec02-cp2' && phase === 'boot2') {
        await runRec02Cp2Boot2(svc, statePath, tracePath)
      } else if (scenario === 'rec02' && phase === 'boot1') {
        await runRec02Boot1(ctx, provider, svc, script, statePath, tracePath)
      } else if (scenario === 'rec02' && phase === 'boot2') {
        await runRec02Boot2(ctx, provider, svc, statePath, tracePath)
      }
    } catch (err) {
      emit(tracePath, 'probe/error', {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      })
    } finally {
      disposeIngress()
      if (phase === 'boot2') await provider.dispose()
    }
  }

  ctx.effect(() => {
    const timer = setTimeout(() => { void run() }, 50)
    return () => { clearTimeout(timer) }
  })
}
