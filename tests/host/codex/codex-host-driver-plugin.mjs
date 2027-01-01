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

  emit(tracePath, 'codex-host/approval-flow', {
    sessionId: sessionRef.id,
    nativeId: sessionRef.nativeId,
    createReplayedFirst: create1.replayed,
    createReplayedSecond: createRetry.replayed,
    createSameRef: createRetry.created?.sessionRef?.id === sessionRef.id,
    createNativeState: create1.created?.nativeState,
    sendReplayedFirst: send1.replayed,
    sendReplayedSecond: sendRetry.replayed,
    approveLedgerState: approve1.state,
    closedStatus: closedEv.status,
    turnOutcome: completedEv.outcome,
    ownership: afterApproval.ownership,
    activity: afterApproval.activity,
    pendingCount: afterApproval.pendingRequests.length,
  })

  // (4a) Upstream RPC error carrying raw secret sentinel maps to structured v1 error without raw text.
  const rpcErrRes = await client.session.command('send', {
    sessionId: sessionRef.id,
    requestId: 'codex-host-rpc-err',
    content: 'RPC_ERROR_WITH_SENTINEL',
  })

  // (4b) Scripted fake server crashes mid-turn (exit 1 + stderr sentinel) -> structured error, no raw text.
  const disconnected = waitForEvent(
    client,
    { providerInstanceId: PROVIDER_ID, kinds: ['provider.connectivity'] },
    (ev) => ev.kind === 'provider.connectivity' && ev.connectivity === 'disconnected',
  )
  const crashRes = await client.session.command('send', {
    sessionId: sessionRef.id,
    requestId: 'codex-host-crash-mid-turn',
    content: 'CRASH_BEFORE_REPLY',
  })
  await disconnected
  const crashStatus = unwrapOk(
    await client.session.query('commandStatus', { requestId: 'codex-host-crash-mid-turn' }),
    'commandStatus after crash',
  )

  emit(tracePath, 'codex-host/crash-and-errors', {
    rpcErrRes,
    crashRes,
    crashLedgerState: crashStatus.state,
    crashLedgerError: crashStatus.error ?? null,
    serialized: JSON.stringify({ rpcErrRes, crashRes, crashStatus }),
  })
  emit(tracePath, 'codex-host/done', { ok: true })
}
