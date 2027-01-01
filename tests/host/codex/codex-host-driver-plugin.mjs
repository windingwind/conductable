/**
 * Real-DSH-host L2 driver plugin exercising `@conductable/provider-codex` strictly through
 * `conductableAccessV1` -> `BoundClientV1.session` public api-v1 entry points.
 *
 * Scenarios verified (scripted fake Codex App Server, no real Codex or credentials):
 *   (1) Provider registration and capability set match
 *   (2) Managed create -> send -> native approval -> bound approve -> turn completes + ledger retry stability
 *   (4) Fake server RPC error and mid-turn crash map to structured v1 errors with zero raw upstream text
 */
import { appendFileSync } from 'node:fs'

/** Cordis plugin name. */
export const name = 'conductable-codex-host-driver'

/** Injects only the public v1 access service; session is accessed through the bound client. */
export const inject = ['conductableAccessV1']

const PROVIDER_ID = 'codex:host-scripted'

function emit(tracePath, event, data = {}) {
  appendFileSync(tracePath, `${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`, 'utf8')
}

function unwrapOk(res, label) {
  if (!res || !res.ok) {
    throw new Error(`${label} failed: ${res?.error?.code ?? 'UNKNOWN'} ${res?.error?.message ?? ''}`)
  }
  return res.value
}

function waitForEvent(client, filter, predicate, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      dispose()
      reject(new Error(`Timed out waiting for event (${JSON.stringify(filter)})`))
    }, timeoutMs)
    const dispose = client.session.subscribe(filter, (ev) => {
      if (!predicate(ev)) return
      clearTimeout(timer)
      dispose()
      resolve(ev)
    })
  })
}

async function waitForProviderCapabilities(client, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await client.session.query('capabilities', { providerInstanceId: PROVIDER_ID })
    if (res.ok) return res.value
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`Provider ${PROVIDER_ID} did not register within ${timeoutMs}ms`)
}

/** Activates the L2 Codex host test driver inside the real DSH Cordis runtime. */
export function apply(ctx) {
  const tracePath = process.env['CONDUCTABLE_CODEX_HOST_TRACE']
  if (!tracePath) return

  const access = ctx.get('conductableAccessV1')
  if (!access) {
    emit(tracePath, 'codex-host/error', { message: 'conductableAccessV1 not available' })
    return
  }

  void runScenarios(access, tracePath).catch((err) => {
    emit(tracePath, 'codex-host/error', {
      message: err instanceof Error ? err.message : String(err),
    })
  })
}

async function runScenarios(access, tracePath) {
  const client = unwrapOk(
    await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
    'authenticate localOwner',
  )

  // (1) Provider registration and capability set match.
  const caps = await waitForProviderCapabilities(client)
  emit(tracePath, 'codex-host/capabilities', {
    providerInstanceId: caps.providerInstanceId,
    capabilities: caps.capabilities,
  })

  // (2) Managed create -> same-requestId retry -> send -> native approval -> bound approve -> turn completes.
  const create1 = unwrapOk(
    await client.session.command('create', {
      providerInstanceId: PROVIDER_ID,
      requestId: 'codex-host-create-1',
      title: 'codex-host-l2-session',
    }),
    'create 1',
  )
  const createRetry = unwrapOk(
    await client.session.command('create', {
      providerInstanceId: PROVIDER_ID,
      requestId: 'codex-host-create-1',
      title: 'codex-host-l2-session',
    }),
    'create retry',
  )
  const sessionRef = create1.created?.sessionRef
  if (!sessionRef) throw new Error(`Expected created.sessionRef from create, got ${JSON.stringify(create1)}`)

  const approvalOpened = waitForEvent(
    client,
    { providerInstanceId: PROVIDER_ID, sessionId: sessionRef.id, kinds: ['request.opened'] },
    (ev) => ev.kind === 'request.opened' && ev.request.detail?.toolName === 'conductable_send_message',
  )
  const turnCompleted = waitForEvent(
    client,
    { providerInstanceId: PROVIDER_ID, sessionId: sessionRef.id, kinds: ['turn.completed'] },
    (ev) => ev.kind === 'turn.completed',
  )
  const requestClosed = waitForEvent(
    client,
    { providerInstanceId: PROVIDER_ID, sessionId: sessionRef.id, kinds: ['request.closed'] },
    (ev) => ev.kind === 'request.closed' && ev.status === 'resolved',
  )

  const send1 = unwrapOk(
    await client.session.command('send', {
      sessionId: sessionRef.id,
      requestId: 'codex-host-send-1',
      content: 'APPROVAL_FLOW',
    }),
    'send approval flow',
  )
  const sendRetry = unwrapOk(
    await client.session.command('send', {
      sessionId: sessionRef.id,
      requestId: 'codex-host-send-1',
      content: 'APPROVAL_FLOW',
    }),
    'send retry',
  )

  const pending = (await approvalOpened).request
  const approve1 = unwrapOk(
    await client.session.command('resolveRequest', {
      sessionId: sessionRef.id,
      requestId: 'codex-host-approve-1',
      nativeRequestId: pending.nativeRequestId,
      actionDigest: pending.actionDigest,
      generation: pending.generation,
      decision: { action: 'approve', decisionId: 'dec-codex-host-1' },
    }),
    'resolveRequest approve',
  )

  const closedEv = await requestClosed
  const completedEv = await turnCompleted
  const afterApproval = unwrapOk(
    await client.session.query('get', { sessionId: sessionRef.id }),
    'get after approval',
  )
  const historyPage = unwrapOk(
    await client.session.query('history', { sessionId: sessionRef.id }),
    'history after approval',
  )
  const completedTurnId = completedEv.execution?.turnId ?? completedEv.execution?.nativeExecutionId
  const turnItems = historyPage.items.filter((item) => item.turnId === completedTurnId)

  const pickStableReceipt = (r) => ({
    requestId: r.requestId,
    operation: r.operation,
    payloadDigest: r.payloadDigest,
    sessionId: r.sessionId ?? null,
    createdAt: r.createdAt,
    ...(r.created !== undefined ? { created: r.created } : {}),
  })

  emit(tracePath, 'codex-host/approval-flow', {
    sessionId: sessionRef.id,
    nativeId: sessionRef.nativeId,
    createReplayedFirst: create1.replayed,
    createReplayedSecond: createRetry.replayed,
    createStableFirst: pickStableReceipt(create1),
    createStableRetry: pickStableReceipt(createRetry),
    sendReplayedFirst: send1.replayed,
    sendReplayedSecond: sendRetry.replayed,
    sendStableFirst: pickStableReceipt(send1),
    sendStableRetry: pickStableReceipt(sendRetry),
    approveLedgerState: approve1.state,
    closedStatus: closedEv.status,
    turnOutcome: completedEv.outcome,
    ownership: afterApproval.ownership,
    activity: afterApproval.activity,
    pendingCount: afterApproval.pendingRequests.length,
    approvedAssistantReply: turnItems.find((i) => i.role === 'assistant')?.content ?? null,
    approvedToolEntry: turnItems.find((i) => i.role === 'tool')?.content ?? null,
  })

  // (4a) Upstream RPC error carrying raw secret sentinel maps to structured v1 error without raw text.
  const rpcErrRes = await client.session.command('send', {
    sessionId: sessionRef.id,
    requestId: 'codex-host-rpc-err',
    content: 'RPC_ERROR_WITH_SENTINEL',
  })

  // (4b) Crash AFTER turn acceptance while turn is observed running: verifies disconnect handling
  // clears active execution and marks activity unknown with zero raw upstream sentinel leaked.
  const midTurnEvents = []
  const disposeMidSub = client.session.subscribe({ providerInstanceId: PROVIDER_ID }, (ev) => {
    midTurnEvents.push(ev)
  })
  const runningObserved = waitForEvent(
    client,
    { providerInstanceId: PROVIDER_ID, sessionId: sessionRef.id, kinds: ['session.observed'] },
    (ev) => ev.kind === 'session.observed' && ev.observation.activity === 'running',
  )
  const midTurnDisconnected = waitForEvent(
    client,
    { providerInstanceId: PROVIDER_ID, kinds: ['provider.connectivity'] },
    (ev) => ev.kind === 'provider.connectivity' && ev.connectivity === 'disconnected',
  )
  const midTurnSendRes = unwrapOk(
    await client.session.command('send', {
      sessionId: sessionRef.id,
      requestId: 'codex-host-crash-after-start',
      content: 'CRASH_AFTER_TURN_START',
    }),
    'send crash after turn start',
  )
  const runningEv = await runningObserved
  await midTurnDisconnected
  disposeMidSub()
  const afterMidCrash = unwrapOk(
    await client.session.query('get', { sessionId: sessionRef.id }),
    'get after mid-turn crash',
  )

  // (4c) Reconnect on a fresh session and crash BEFORE RPC reply -> IN_DOUBT ledger state, no raw sentinel.
  const create2 = unwrapOk(
    await client.session.command('create', {
      providerInstanceId: PROVIDER_ID,
      requestId: 'codex-host-create-2',
      title: 'codex-host-l2-session-2',
    }),
    'create 2 after reconnect',
  )
  const sessionRef2 = create2.created?.sessionRef
  if (!sessionRef2) throw new Error('Expected created.sessionRef from create 2')

  const preReplyDisconnected = waitForEvent(
    client,
    { providerInstanceId: PROVIDER_ID, kinds: ['provider.connectivity'] },
    (ev) => ev.kind === 'provider.connectivity' && ev.connectivity === 'disconnected',
  )
  const crashRes = await client.session.command('send', {
    sessionId: sessionRef2.id,
    requestId: 'codex-host-crash-mid-turn',
    content: 'CRASH_BEFORE_REPLY',
  })
  await preReplyDisconnected
  const crashStatus = unwrapOk(
    await client.session.query('commandStatus', { requestId: 'codex-host-crash-mid-turn' }),
    'commandStatus after crash',
  )

  emit(tracePath, 'codex-host/crash-and-errors', {
    rpcErrRes,
    midTurnObservedActivity: runningEv.observation.activity,
    midTurnSendState: midTurnSendRes.state,
    afterMidCrashConnectivity: afterMidCrash.connectivity,
    afterMidCrashActivity: afterMidCrash.activity,
    afterMidCrashHasExecution: afterMidCrash.execution !== undefined,
    crashRes,
    crashLedgerState: crashStatus.state,
    crashLedgerError: crashStatus.error ?? null,
    serialized: JSON.stringify({
      rpcErrRes,
      midTurnSendRes,
      afterMidCrash,
      midTurnEvents,
      crashRes,
      crashStatus,
    }),
  })
  emit(tracePath, 'codex-host/done', { ok: true })
}
