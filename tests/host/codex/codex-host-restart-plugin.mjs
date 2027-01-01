/**
 * Real-DSH-host L2 restart driver plugin for `@conductable/provider-codex` (Part 3).
 *
 * Boot 1: creates a managed Codex session via `BoundClientV1.session` and dispatches an in-flight
 * `send` that the scripted fake App Server holds open until host shutdown.
 * Boot 2 (same `DSH_HOME`): verifies persisted `managed` ownership and `nativeId` are restored
 * (never downgraded to `observed`) and that the in-flight command is marked `in-doubt` with zero
 * blind resends on retry.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'

/** Cordis plugin name. */
export const name = 'conductable-codex-restart-driver'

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

async function waitForProvider(client, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await client.session.query('capabilities', { providerInstanceId: PROVIDER_ID })
    if (res.ok) return
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`Provider ${PROVIDER_ID} did not register within ${timeoutMs}ms`)
}

async function waitForHeldSendInFake(fakeStatePath, expectedCount, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(fakeStatePath)) {
      try {
        const parsed = JSON.parse(readFileSync(fakeStatePath, 'utf8'))
        if (parsed.heldSendCount >= expectedCount) return parsed.heldSendCount
      } catch {
        // Retry if mid-write.
      }
    }
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error(`Fake app-server did not record heldSendCount >= ${expectedCount}`)
}

/** Activates the two-boot Codex host restart driver inside the real DSH runtime. */
export function apply(ctx) {
  const phase = process.env['CONDUCTABLE_CODEX_RESTART_PHASE']
  const tracePath = process.env['CONDUCTABLE_CODEX_RESTART_TRACE']
  const handoffPath = process.env['CONDUCTABLE_CODEX_RESTART_HANDOFF']
  const fakeStatePath = process.env['CONDUCTABLE_FAKE_CODEX_STATE']
  if (!phase || !tracePath || !handoffPath || !fakeStatePath) return

  const access = ctx.get('conductableAccessV1')
  if (!access) {
    emit(tracePath, 'codex-restart/error', { message: 'conductableAccessV1 not available' })
    return
  }

  void runPhase(access, phase, tracePath, handoffPath, fakeStatePath).catch((err) => {
    emit(tracePath, 'codex-restart/error', {
      message: err instanceof Error ? err.message : String(err),
    })
  })
}

async function runBoot1(client, tracePath, handoffPath, fakeStatePath) {
  const created = unwrapOk(
    await client.session.command('create', {
      providerInstanceId: PROVIDER_ID,
      requestId: 'codex-restart-create-1',
      title: 'codex-restart-managed',
    }),
    'boot1 create',
  )
  const ref = created.created?.sessionRef
  if (!ref) throw new Error('Expected sessionRef from boot1 create')

  writeFileSync(
    handoffPath,
    JSON.stringify({ sessionId: ref.id, nativeId: ref.nativeId }),
    'utf8',
  )

  // Dispatch an in-flight command; the fake app-server holds the RPC open until host shutdown.
  void client.session.command('send', {
    sessionId: ref.id,
    requestId: 'codex-restart-inflight-1',
    content: 'HOLD_UNTIL_SHUTDOWN',
  })

  const heldSendCount = await waitForHeldSendInFake(fakeStatePath, 1)
  const inflightStatus = unwrapOk(
    await client.session.query('commandStatus', { requestId: 'codex-restart-inflight-1' }),
    'boot1 commandStatus',
  )
  emit(tracePath, 'codex-restart/boot1-ready', {
    sessionId: ref.id,
    nativeId: ref.nativeId,
    inflightState: inflightStatus.state,
    heldSendCount,
  })
}

async function runBoot2(client, tracePath, handoffPath, fakeStatePath) {
  const handoff = JSON.parse(readFileSync(handoffPath, 'utf8'))

  const inflightAfterRestart = unwrapOk(
    await client.session.query('commandStatus', { requestId: 'codex-restart-inflight-1' }),
    'boot2 commandStatus',
  )

  // Retry the in-flight requestId BEFORE ordered post-restart RPCs so any accidental resend
  // would hit the fake app-server ahead of the synchronization round trips below.
  const retryRes = unwrapOk(
    await client.session.command('send', {
      sessionId: handoff.sessionId,
      requestId: 'codex-restart-inflight-1',
      content: 'HOLD_UNTIL_SHUTDOWN',
    }),
    'boot2 retry inflight',
  )

  // Provider-backed resume (without adopt) waits for reconcile + restoreOwnership to finish.
  const resumeRes = unwrapOk(
    await client.session.command('resume', {
      sessionId: handoff.sessionId,
      requestId: 'codex-restart-resume-2',
    }),
    'boot2 resume',
  )

  // Verify session-scoped mutation authorization directly from the provider after reconcile.
  const sessionCaps = unwrapOk(
    await client.session.query('capabilities', { sessionId: handoff.sessionId }),
    'boot2 session capabilities',
  )

  // Ordered post-restart send proves managed mutation works and synchronizes the fake stdio pipe.
  const postSendRes = unwrapOk(
    await client.session.command('send', {
      sessionId: handoff.sessionId,
      requestId: 'codex-restart-post-send-2',
      content: 'POST_RESTART_SYNC',
    }),
    'boot2 post-restart send',
  )

  // Re-read ownership and nativeId after provider reconciliation and live RPCs have settled.
  const restored = unwrapOk(
    await client.session.query('get', { sessionId: handoff.sessionId }),
    'boot2 get',
  )
  const listPage = unwrapOk(
    await client.session.query('list', { providerInstanceId: PROVIDER_ID }),
    'boot2 list',
  )
  const listed = listPage.items.find((i) => i.ref.id === handoff.sessionId) ?? null
  const fakeStateAfterSync = JSON.parse(readFileSync(fakeStatePath, 'utf8'))

  emit(tracePath, 'codex-restart/boot2-done', {
    sessionId: restored.ref.id,
    nativeId: restored.ref.nativeId,
    expectedNativeId: handoff.nativeId,
    ownership: restored.ownership,
    listedOwnership: listed?.ownership ?? null,
    sendAuthorized: sessionCaps.capabilities['session.send']?.authorized ?? false,
    detachAuthorized: sessionCaps.capabilities['session.detach']?.authorized ?? false,
    resumeState: resumeRes.state,
    postSendState: postSendRes.state,
    inflightStateAfterRestart: inflightAfterRestart.state,
    retryReplayed: retryRes.replayed,
    retryState: retryRes.state,
    heldSendCountAfterSync: fakeStateAfterSync.heldSendCount,
  })
}

async function runPhase(access, phase, tracePath, handoffPath, fakeStatePath) {
  const client = unwrapOk(
    await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
    'authenticate localOwner',
  )
  await waitForProvider(client)
  if (phase === 'boot1') await runBoot1(client, tracePath, handoffPath, fakeStatePath)
  else if (phase === 'boot2') await runBoot2(client, tracePath, handoffPath, fakeStatePath)
}
