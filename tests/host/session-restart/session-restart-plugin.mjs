/**
 * Real-DSH-host restart & SIGKILL crash-injection driver plugin for `@conductable/session`
 * alongside real `@conductable/provider-dsh` (`dsh:local`) with a scripted LLM adapter.
 *
 * Scenarios driven via `CONDUCTABLE_SR_PHASE`:
 * - `clean-boot1`: creates a managed session + adopts an observed session on `dsh:local`, completes
 *   a `send` command, saves original receipt fields, and signals ready for graceful shutdown.
 * - `clean-boot2`: verifies managed & adopted ownership + native IDs restored (not `'observed'`),
 *   and same-`requestId` retries return the exact stored receipts (`replayed: true`) with zero new dispatch.
 * - `sigkill-reserved`: holds `ToolAttachmentResolverV1.resolve` AFTER `reserveLedger()` commits
 *   `state: 'reserved'` in SQLite and BEFORE provider I/O, emitting `ready-for-sigkill-reserved`.
 * - `sigkill-dispatched`: resumes the managed session and dispatches a `send` on `dsh:local` whose
 *   scripted LLM `stream()` emits `stream-holding-for-sigkill` and hangs until `SIGKILL`, leaving
 *   `command_ledger.state = 'dispatched'` on disk.
 * - `sigkill-verify`: after both SIGKILL crashes, verifies `sr-kill-reserved` and `sr-kill-dispatched`
 *   are `in-doubt`, verifies `sr-kill-dispatched` replay matches every saved receipt field with zero
 *   additional LLM calls compared to the pre-kill baseline, and runs separate same-process provider
 *   reload coverage (`fake:sub-notify`) verifying subscriber `request.closed` (`expired`) delivery.
 */
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'

/** Cordis plugin name. */
export const name = 'conductable-session-restart-driver'

/** Injects DSH native services plus real `@conductable/session` access and registry services. */
export const inject = [
  'agents',
  'sessions',
  'sessionPersistence',
  'llm',
  'conductableAccessV1',
  'conductableSessionV1',
]

const DSH_PROVIDER_ID = 'dsh:local'
const TOOL_PROVIDER_ID = 'fake:sigkill-reserved'

function emit(tracePath, event, data = {}) {
  appendFileSync(tracePath, `${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`, 'utf8')
}

function readState(statePath) {
  return existsSync(statePath)
    ? JSON.parse(readFileSync(statePath, 'utf8'))
    : { llmCalls: 0 }
}

function writeState(statePath, st) {
  writeFileSync(statePath, JSON.stringify(st, null, 2), 'utf8')
}

function unwrapOk(res, label) {
  if (!res || !res.ok) {
    throw new Error(`${label} failed: ${res?.error?.code ?? 'UNKNOWN'} ${res?.error?.message ?? ''}`)
  }
  return res.value
}

function pickStableReceipt(receipt) {
  return {
    requestId: receipt.requestId,
    operation: receipt.operation,
    payloadDigest: receipt.payloadDigest,
    sessionId: receipt.sessionId,
    createdAt: receipt.createdAt,
    ...(receipt.created ? { created: receipt.created } : {}),
  }
}

function receiptMatchesSaved(actual, saved) {
  if (!saved) return false
  const baseMatch =
    actual.requestId === saved.requestId &&
    actual.operation === saved.operation &&
    actual.payloadDigest === saved.payloadDigest &&
    actual.sessionId === saved.sessionId &&
    actual.createdAt === saved.createdAt
  if (!baseMatch) return false
  if (saved.created) {
    return (
      actual.created?.sessionRef?.id === saved.created.sessionRef?.id &&
      actual.created?.sessionRef?.providerInstanceId === saved.created.sessionRef?.providerInstanceId &&
      actual.created?.sessionRef?.nativeId === saved.created.sessionRef?.nativeId &&
      actual.created?.nativeState === saved.created.nativeState
    )
  }
  return true
}

function textChunks(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 6, outputTokens: text.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

async function waitForProviderReady(owner, providerId, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const caps = await owner.session.query('capabilities', { providerInstanceId: providerId })
    if (caps.ok) return
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error(`Provider ${providerId} did not become ready in ${timeoutMs}ms`)
}

async function waitForCommandState(owner, requestId, targetStates, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await owner.session.query('commandStatus', { requestId })
    if (res.ok && targetStates.includes(res.value.state)) return res.value
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error(`Command ${requestId} did not reach ${targetStates.join('|')} in ${timeoutMs}ms`)
}

/** Activates the session restart driver inside the real DSH host. */
export function apply(ctx) {
  const tracePath = process.env.CONDUCTABLE_SR_TRACE
  const statePath = process.env.CONDUCTABLE_SR_STATE
  const phase = process.env.CONDUCTABLE_SR_PHASE
  if (!tracePath || !statePath || !phase) return

  const script = []
  const adapter = {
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
      const st = readState(statePath)
      st.llmCalls = (st.llmCalls ?? 0) + 1
      writeState(statePath, st)
      if (phase === 'sigkill-dispatched') {
        // Hold the active provider-dsh turn open after dispatch until SIGKILL arrives.
        emit(tracePath, 'stream-holding-for-sigkill', { llmCalls: st.llmCalls })
        await new Promise(() => {})
      }
      const next = script.shift() ?? textChunks('sr-scripted-reply')
      for (const chunk of next) {
        if (options.signal?.aborted) throw new Error('aborted')
        yield chunk
      }
    },
  }
  ctx.effect(() => ctx.llm.registerAdapter(['probe'], adapter))

  const run = async () => {
    try {
      const access = ctx.get('conductableAccessV1')
      const session = ctx.get('conductableSessionV1')
      const secret = access.getOwnerSecret()
      const secretHash = createHash('sha256').update(secret, 'utf8').digest('hex').slice(0, 16)
      const owner = unwrapOk(await access.authenticate({ kind: 'localOwner', secret }), 'auth localOwner')
      await waitForProviderReady(owner, DSH_PROVIDER_ID)

      if (phase === 'clean-boot1') {
        // 1. Create a managed session on real provider-dsh.
        script.push(textChunks('managed-turn-1'))
        const created = unwrapOk(
          await owner.session.command('create', {
            providerInstanceId: DSH_PROVIDER_ID,
            requestId: 'sr-create-1',
            initialPrompt: 'hello managed',
          }),
          'create managed',
        )
        const managedId = created.sessionId
        const managedObs = unwrapOk(await owner.session.query('get', { sessionId: managedId }), 'get managed')

        // 2. Create an external/observed DSH session via ctx.agents, dispose handle so it's cold/observed, reconcile, and adopt it.
        const obsHandle = await ctx.agents.create({ llmProvider: 'probe', model: 'sr-scripted-1' })
        const nativeObservedId = obsHandle.agent.session.id
        await obsHandle.dispose()
        await session.reconcileProvider(DSH_PROVIDER_ID)
        const listed = unwrapOk(await owner.session.query('list', { providerInstanceId: DSH_PROVIDER_ID }), 'list')
        const obsEntry = listed.items.find((s) => s.ref.nativeId === nativeObservedId)
        if (!obsEntry) throw new Error('observed DSH session not discovered')
        unwrapOk(
          await owner.session.command('resume', { sessionId: obsEntry.ref.id, requestId: 'sr-adopt-1', adopt: true }),
          'adopt observed',
        )

        // 3. Dispatch a send command on the managed session and wait for completion.
        script.push(textChunks('send-turn-2'))
        const sent = unwrapOk(
          await owner.session.command('send', { sessionId: managedId, requestId: 'sr-send-1', content: 'ping' }),
          'send managed',
        )
        await waitForCommandState(owner, 'sr-send-1', ['completed'])
        await ctx.sessionPersistence.flush?.()

        const st = readState(statePath)
        writeState(statePath, {
          ...st,
          secretHash,
          managedId,
          managedNativeId: managedObs.ref.nativeId,
          adoptedId: obsEntry.ref.id,
          adoptedNativeId: obsEntry.ref.nativeId,
          savedCreateReceipt: pickStableReceipt(created),
          savedSendReceipt: pickStableReceipt(sent),
        })
        emit(tracePath, 'clean-boot1-ready', {
          managedId,
          adoptedId: obsEntry.ref.id,
          llmCalls: st.llmCalls,
        })
        return
      }

      if (phase === 'clean-boot2') {
        await session.reconcileProvider(DSH_PROVIDER_ID)
        const st = readState(statePath)
        const llmBefore = st.llmCalls

        const managedObs = unwrapOk(await owner.session.query('get', { sessionId: st.managedId }), 'get managed boot2')
        const adoptedObs = unwrapOk(await owner.session.query('get', { sessionId: st.adoptedId }), 'get adopted boot2')
        const ownershipRestored =
          managedObs.ownership === 'managed' &&
          managedObs.ref.nativeId === st.managedNativeId &&
          adoptedObs.ownership === 'adopted' &&
          adoptedObs.ref.nativeId === st.adoptedNativeId

        // Same-requestId retries must return exact stored receipts with zero second dispatch.
        const replayCreate = unwrapOk(
          await owner.session.command('create', {
            providerInstanceId: DSH_PROVIDER_ID,
            requestId: 'sr-create-1',
            initialPrompt: 'hello managed',
          }),
          'replay create',
        )
        const replaySend = unwrapOk(
          await owner.session.command('send', {
            sessionId: st.managedId,
            requestId: 'sr-send-1',
            content: 'ping',
          }),
          'replay send',
        )
        const llmAfter = readState(statePath).llmCalls
        const createMatches =
          replayCreate.replayed === true &&
          replayCreate.state === 'completed' &&
          receiptMatchesSaved(replayCreate, st.savedCreateReceipt)
        const sendMatches =
          replaySend.replayed === true &&
          replaySend.state === 'completed' &&
          receiptMatchesSaved(replaySend, st.savedSendReceipt)
        const replayOk = createMatches && sendMatches && llmAfter === llmBefore

        emit(tracePath, 'clean-boot2-done', {
          status: ownershipRestored && replayOk && secretHash === st.secretHash ? 'PASS' : 'FAIL',
          ownershipRestored,
          managedOwnership: managedObs.ownership,
          adoptedOwnership: adoptedObs.ownership,
          createMatches,
          sendMatches,
          replayOk,
          sameSecret: secretHash === st.secretHash,
        })
        return
      }

      if (phase === 'sigkill-reserved') {
        // Hold ToolAttachmentResolverV1.resolve AFTER SQLite reserveLedger() commits state='reserved' and BEFORE provider.create.
        const caps = ['session.discover', 'session.create', 'session.createEmpty', 'session.toolAttachment']
        const dRes = session.register('toolAttachmentResolver', {
          resolve: async () => {
            emit(tracePath, 'ready-for-sigkill-reserved', { requestId: 'sr-kill-reserved' })
            await new Promise(() => {})
            return undefined
          },
          confirm: async () => { throw new Error('unreachable') },
          release: async () => undefined,
        })
        const dProv = session.register('provider', {
          id: TOOL_PROVIDER_ID,
          apiRange: '^1.0.0',
          capabilities: caps,
          implementation: {
            describe: () => ({ id: TOOL_PROVIDER_ID, harness: 'fake', displayName: 'Kill Reserved', version: '1.0.0', runtimeVersion: '1.0.0', supportedCapabilities: caps }),
            discover: async () => ({ items: [] }),
            snapshot: async () => { throw new Error('unused') },
            capabilities: async () => ({ providerInstanceId: TOOL_PROVIDER_ID, capabilities: {}, observedAt: new Date().toISOString() }),
            create: async () => {
              const st = readState(statePath)
              st.reservedProviderCalls = (st.reservedProviderCalls ?? 0) + 1
              writeState(statePath, st)
              return { status: 'accepted', requestId: 'x' }
            },
            execute: async () => ({ status: 'accepted', requestId: 'x' }),
            subscribe: () => () => undefined,
          },
        })
        await session.reconcileProvider(TOOL_PROVIDER_ID)
        void owner.session.command('create', {
          providerInstanceId: TOOL_PROVIDER_ID,
          requestId: 'sr-kill-reserved',
          toolAttachmentRef: 'tref-sigkill',
        })
        ctx.effect(() => () => { dProv(); dRes() })
        return
      }

      if (phase === 'sigkill-dispatched') {
        await session.reconcileProvider(DSH_PROVIDER_ID)
        const st = readState(statePath)
        // Resume the cold managed session so dsh:local has a live handle for send.
        unwrapOk(
          await owner.session.command('resume', {
            sessionId: st.managedId,
            requestId: 'sr-resume-before-kill',
          }),
          'resume before sigkill-dispatched',
        )
        const sent = unwrapOk(
          await owner.session.command('send', {
            sessionId: st.managedId,
            requestId: 'sr-kill-dispatched',
            content: 'hold turn until SIGKILL',
          }),
          'dispatch held send',
        )
        if (sent.state !== 'dispatched') {
          throw new Error(`expected sr-kill-dispatched to be dispatched, got ${sent.state} (${sent.error?.code ?? ''})`)
        }
        const latest = readState(statePath)
        writeState(statePath, {
          ...latest,
          savedDispatchedReceipt: pickStableReceipt(sent),
        })
        emit(tracePath, 'ready-for-sigkill-dispatched', {
          requestId: 'sr-kill-dispatched',
          state: sent.state,
        })
        return
      }

      if (phase === 'sigkill-verify') {
        const expectedLlmCalls = Number(process.env.CONDUCTABLE_SR_EXPECTED_LLM_CALLS ?? '-1')
        const st = readState(statePath)
        const expiredEvents = []
        const dSub = owner.session.subscribe({ kinds: ['request.closed'] }, (ev) => {
          expiredEvents.push({ nativeRequestId: ev.nativeRequestId, status: ev.status })
        })

        await session.reconcileProvider(DSH_PROVIDER_ID)
        const reservedStatus = unwrapOk(
          await owner.session.query('commandStatus', { requestId: 'sr-kill-reserved' }),
          'status reserved',
        )
        const dispatchedStatus = unwrapOk(
          await owner.session.query('commandStatus', { requestId: 'sr-kill-dispatched' }),
          'status dispatched',
        )
        // Retrying the in-doubt command returns exact stored in-doubt receipt with NO blind resend.
        const retryDispatched = unwrapOk(
          await owner.session.command('send', {
            sessionId: st.managedId,
            requestId: 'sr-kill-dispatched',
            content: 'hold turn until SIGKILL',
          }),
          'retry dispatched',
        )
        const obsAfter = unwrapOk(await owner.session.query('get', { sessionId: st.managedId }), 'get after crash')

        // Separate same-process provider reload coverage verifying subscriber request.closed (expired) delivery.
        const notifyPid = 'fake:sub-notify'
        const notifyCaps = ['session.discover']
        const notifyRef = { id: 'sess_v1_notify_pending', providerInstanceId: notifyPid, nativeId: 'nat-notify' }
        const dNotify1 = session.register('provider', {
          id: notifyPid,
          apiRange: '^1.0.0',
          capabilities: notifyCaps,
          implementation: {
            describe: () => ({ id: notifyPid, harness: 'fake', displayName: 'Notify', version: '1.0.0', runtimeVersion: '1.0.0', supportedCapabilities: notifyCaps }),
            discover: async () => ({
              items: [{
                ref: notifyRef,
                ownership: 'managed',
                nativeState: 'created',
                lifecycle: 'live',
                activity: 'idle',
                connectivity: 'connected',
                pendingRequests: [{
                  nativeRequestId: 'nr-reload-exp',
                  sessionRef: notifyRef,
                  kind: 'approval',
                  status: 'pending',
                  actionDigest: 'sha256:exp',
                  summary: 'expired on reload',
                  generation: 1,
                  createdAt: new Date().toISOString(),
                }],
                observedAt: new Date().toISOString(),
                source: 'snapshot',
                confidence: 'authoritative',
                generation: 1,
              }],
            }),
            snapshot: async () => { throw new Error('unused') },
            capabilities: async () => ({ providerInstanceId: notifyPid, capabilities: {}, observedAt: new Date().toISOString() }),
            create: async () => ({ status: 'accepted', requestId: 'x' }),
            execute: async () => ({ status: 'accepted', requestId: 'x' }),
            subscribe: () => () => undefined,
          },
        })
        await session.reconcileProvider(notifyPid)
        dNotify1()
        const dNotify2 = session.register('provider', {
          id: notifyPid,
          apiRange: '^1.0.0',
          capabilities: notifyCaps,
          implementation: {
            describe: () => ({ id: notifyPid, harness: 'fake', displayName: 'Notify', version: '1.0.0', runtimeVersion: '1.0.0', supportedCapabilities: notifyCaps }),
            discover: async () => ({ items: [] }),
            snapshot: async () => { throw new Error('unused') },
            capabilities: async () => ({ providerInstanceId: notifyPid, capabilities: {}, observedAt: new Date().toISOString() }),
            create: async () => ({ status: 'accepted', requestId: 'x' }),
            execute: async () => ({ status: 'accepted', requestId: 'x' }),
            subscribe: () => () => undefined,
          },
        })
        await new Promise((r) => setTimeout(r, 50))
        dNotify2()
        dSub()

        const stAfter = readState(statePath)
        const dispatchedReplayMatches =
          retryDispatched.replayed === true &&
          retryDispatched.state === 'in-doubt' &&
          receiptMatchesSaved(retryDispatched, st.savedDispatchedReceipt)
        const llmUnchanged = expectedLlmCalls >= 0 && stAfter.llmCalls === expectedLlmCalls
        const pass =
          reservedStatus.state === 'in-doubt' &&
          (stAfter.reservedProviderCalls ?? 0) === 0 &&
          dispatchedStatus.state === 'in-doubt' &&
          dispatchedReplayMatches &&
          llmUnchanged &&
          obsAfter.pendingRequests.length === 0 &&
          expiredEvents.some((e) => e.nativeRequestId === 'nr-reload-exp' && e.status === 'expired')

        emit(tracePath, 'sigkill-verify-done', {
          status: pass ? 'PASS' : 'FAIL',
          reservedState: reservedStatus.state,
          dispatchedState: dispatchedStatus.state,
          dispatchedReplayMatches,
          expectedLlmCalls,
          actualLlmCalls: stAfter.llmCalls,
          pendingAfterCrash: obsAfter.pendingRequests.length,
          expiredNotified: expiredEvents.length,
        })
      }
    } catch (err) {
      emit(tracePath, 'probe/error', {
        phase,
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }

  void run()
}
