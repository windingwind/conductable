/**
 * Cordis probe plugin for the directive §10 joint host gate:
 * "plugin registration order and unload/reload" on the pinned real DSH host.
 *
 * Uses a clearly labelled scripted LLM adapter (`scripted-plugin-gate/scripted-plugin-gate-1`,
 * `mode: 'scripted'`) so host lifecycle tests remain deterministic without network credentials.
 */
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const name = 'conductable-plugin-lifecycle-probe'
export const inject = [
  'llm',
  'agents',
  'sessions',
  'sessionPersistence',
  'conductableAccessV1',
  'conductableSessionV1',
  'conductableOrganizationV1',
  'conductableMessagingV1',
]

const SCRIPTED_PROVIDER = 'scripted-plugin-gate'
const SCRIPTED_MODEL = 'scripted-plugin-gate-1'

function record(tracePath, event, data = {}) {
  appendFileSync(tracePath, `${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`)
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

function createScriptedLlmAdapter(replies) {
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
    async *stream() {
      const text = replies.shift() ?? 'scripted-default-reply'
      for (const chunk of textChunks(text)) yield chunk
    },
  }
}

async function waitUntil(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function openOwnerClient(ctx) {
  const access = ctx.get('conductableAccessV1')
  const auth = await access.authenticate({
    kind: 'localOwner',
    secret: access.getOwnerSecret(),
  })
  if (!auth.ok) throw new Error(`localOwner authenticate failed: ${auth.error.code}`)
  return auth.value
}

async function waitForSettled(sessionClient, requestId, timeoutMs = 10_000) {
  return await waitUntil(async () => {
    const status = await sessionClient.query('commandStatus', { requestId })
    if (!status.ok) return null
    if (status.value.state === 'completed' || status.value.state === 'failed' || status.value.state === 'in-doubt') {
      return status.value
    }
    return null
  }, timeoutMs, `command ${requestId} settlement`)
}

async function runOrderCheck(ctx, tracePath, replies) {
  const serviceKeys = [
    'conductableAccessV1',
    'conductableSessionV1',
    'conductableOrganizationV1',
    'conductableMessagingV1',
  ]
  const resolvedServices = serviceKeys.filter((k) => ctx.get(k) !== undefined).toSorted()
  const owner = await openOwnerClient(ctx)
  const sessionClient = owner.session

  const caps = await waitUntil(async () => {
    const res = await sessionClient.query('capabilities', { providerInstanceId: 'dsh:local' })
    return res.ok ? res.value : null
  }, 15_000, 'dsh:local provider registration')

  const orgParticipants = await owner.organization.query('participants', {})
  if (!orgParticipants.ok) {
    throw new Error(`organization participants query failed: ${orgParticipants.error.code}`)
  }

  // Exercise a scripted turn through the registered provider using the clearly labelled scripted model.
  replies.push('scripted-order-turn-ok')
  const created = await sessionClient.command('create', {
    providerInstanceId: 'dsh:local',
    requestId: 'order-create-1',
  })
  if (!created.ok) throw new Error(`order create failed: ${created.error.code}`)
  const sessionId = created.value.sessionId
  const sent = await sessionClient.command('send', {
    sessionId,
    requestId: 'order-send-1',
    content: 'ping-order',
  })
  if (!sent.ok) throw new Error(`order send failed: ${sent.error.code}`)
  const settled = await waitForSettled(sessionClient, 'order-send-1')

  record(tracePath, 'probe/order-summary', {
    mode: 'scripted',
    scriptedModel: `${SCRIPTED_PROVIDER}/${SCRIPTED_MODEL}`,
    resolvedServices,
    dshLocalCapabilities: caps,
    orgParticipantCount: Array.isArray(orgParticipants.value?.items) ? orgParticipants.value.items.length : 0,
    createdSessionId: sessionId,
    sendOutcome: settled.state,
  })
  record(tracePath, 'probe/done', { phase: 'order-check', ok: true })
}

function makeReloadablePlugin(packedProviderDsh, providerId, state) {
  return {
    name: 'conductable-reload-gate-unit',
    inject: ['agents', 'sessions', 'sessionPersistence', 'conductableSessionV1', 'conductableMessagingV1'],
    apply(subCtx) {
      subCtx.plugin(packedProviderDsh, {
        providerInstanceId: providerId,
        defaultLlmProvider: SCRIPTED_PROVIDER,
        defaultLlmModel: SCRIPTED_MODEL,
      })
      const session = subCtx.get('conductableSessionV1')
      const messaging = subCtx.get('conductableMessagingV1')
      const generationIndex = state.generationIndex
      let forkDisposed = false
      const resolver = {
        resolve: () => {
          if (forkDisposed) {
            return { ok: false, error: { code: 'UNAVAILABLE', message: 'fork disposed' } }
          }
          const handle = {
            generation: generationIndex,
            isUsable: () => !forkDisposed,
          }
          state.attachmentsByGeneration[generationIndex].push(handle)
          return { ok: true, value: { kind: 'none', handle } }
        },
      }
      state.resolversByGeneration[generationIndex] = resolver
      subCtx.effect(() => () => { forkDisposed = true })
      subCtx.effect(() => session.register('toolAttachmentResolver', resolver))
      subCtx.effect(() =>
        messaging.register('endpoint', {
          id: 'reload-gate-ep',
          deliver: async () => ({ status: 'delivered' }),
        }),
      )
      subCtx.effect(() =>
        state.sessionClient.subscribe({ providerInstanceId: providerId }, (ev) => {
          state.eventsByGeneration[generationIndex].push(ev)
        }),
      )
    },
  }
}

function assertDuplicateConflict(fn, label) {
  let dispose
  try {
    dispose = fn()
  } catch (err) {
    if (err?.code === 'CONFLICT') return true
    throw err
  }
  try {
    dispose()
  } catch {
    // Cleanup best-effort before failing on missing CONFLICT.
  }
  throw new Error(`${label}: expected CONFLICT but registration succeeded`)
}

function assertRegistrationSlotReleased(fn) {
  const dispose = fn()
  dispose()
  return true
}

async function runReloadCheck(ctx, tracePath, replies) {
  const dshHome = process.env.DSH_HOME
  if (!dshHome) throw new Error('DSH_HOME missing in reload-check')
  const packedProviderPath = join(dshHome, 'profiles', 'web', 'node_modules', '@conductable', 'provider-dsh', 'lib', 'index.js')
  const packedProviderDsh = await import(pathToFileURL(packedProviderPath).href)

  const session = ctx.get('conductableSessionV1')
  const messaging = ctx.get('conductableMessagingV1')
  const owner = await openOwnerClient(ctx)
  const sessionClient = owner.session
  const providerId = 'dsh:reload-gate'

  const state = {
    sessionClient,
    generationIndex: 0,
    eventsByGeneration: [[], []],
    resolversByGeneration: [null, null],
    attachmentsByGeneration: [[], []],
  }

  // Mount fork 1 of the packed plugin + toolAttachmentResolver + messaging endpoint + session subscription.
  const fork1 = ctx.plugin(makeReloadablePlugin(packedProviderDsh, providerId, state))
  await waitUntil(async () => {
    const res = await sessionClient.query('capabilities', { providerInstanceId: providerId })
    return res.ok
  }, 15_000, 'fork1 provider registration')

  const toolBoundBeforeUnload = assertDuplicateConflict(
    () => session.register('toolAttachmentResolver', { resolve: () => ({ ok: true, value: { kind: 'none' } }) }),
    'toolAttachmentResolver before unload',
  )
  const endpointBoundBeforeUnload = assertDuplicateConflict(
    () => messaging.register('endpoint', { id: 'reload-gate-ep', deliver: async () => ({ status: 'delivered' }) }),
    'messaging endpoint before unload',
  )
  const fork1AttachmentRes = state.resolversByGeneration[0].resolve()
  const fork1AttachmentUsableBeforeUnload =
    fork1AttachmentRes.ok && fork1AttachmentRes.value.handle.isUsable()

  replies.push('scripted-before-unload')
  const created = await sessionClient.command('create', {
    providerInstanceId: providerId,
    requestId: 'reload-create-1',
  })
  if (!created.ok) throw new Error(`reload create failed: ${created.error.code}`)
  const sessionId = created.value.sessionId
  const beforeObs = await sessionClient.query('get', { sessionId })
  if (!beforeObs.ok) throw new Error(`get before unload failed: ${beforeObs.error.code}`)
  const nativeId = beforeObs.value.ref.nativeId

  const send1 = await sessionClient.command('send', {
    sessionId,
    requestId: 'reload-send-1',
    content: 'turn-before-unload',
  })
  if (!send1.ok) throw new Error(`send1 failed: ${send1.error.code}`)
  const settled1 = await waitForSettled(sessionClient, 'reload-send-1')
  const fork1EventCountBeforeUnload = state.eventsByGeneration[0].length

  // Runtime unload via Cordis fork.dispose().
  await fork1.dispose()
  const capsAfterUnload = await sessionClient.query('capabilities', { providerInstanceId: providerId })
  const toolResolverReleasedAfterUnload = assertRegistrationSlotReleased(() =>
    session.register('toolAttachmentResolver', { resolve: () => ({ ok: true, value: { kind: 'none' } }) }),
  )
  const fork1AttachmentUnusableAfterUnload =
    !fork1AttachmentRes.value.handle.isUsable() && !state.resolversByGeneration[0].resolve().ok
  const endpointReleasedAfterUnload = assertRegistrationSlotReleased(() =>
    messaging.register('endpoint', { id: 'reload-gate-ep', deliver: async () => ({ status: 'delivered' }) }),
  )
  const fork1EventCountAtUnload = state.eventsByGeneration[0].length

  // Runtime reload via ctx.plugin(...) with a fresh generation slot.
  state.generationIndex = 1
  const fork2 = ctx.plugin(makeReloadablePlugin(packedProviderDsh, providerId, state))
  await waitUntil(async () => {
    const res = await sessionClient.query('capabilities', { providerInstanceId: providerId })
    return res.ok
  }, 15_000, 'fork2 provider re-registration')

  // Wait for restoreOwnership + discover() reconciliation to settle.
  const restoredObs = await waitUntil(async () => {
    const res = await sessionClient.query('get', { sessionId })
    if (!res.ok) return null
    return res.value.ownership === 'managed' && res.value.lifecycle === 'cold' ? res.value : null
  }, 15_000, 'restored managed session after reload')

  const stubProviderImpl = {
    describe: () => ({}),
    discover: async () => ({ items: [] }),
    snapshot: async () => ({}),
    capabilities: async () => ({}),
    create: async () => ({}),
    execute: async () => ({}),
    subscribe: () => () => {},
  }
  const duplicateProviderRejected = assertDuplicateConflict(
    () =>
      session.register('provider', {
        id: providerId,
        apiRange: '^1.0.0',
        capabilities: ['session.create'],
        namespace: 'duplicate-probe',
        implementation: stubProviderImpl,
      }),
    'duplicate provider after reload',
  )
  const toolReboundAfterReload = assertDuplicateConflict(
    () => session.register('toolAttachmentResolver', { resolve: () => ({ ok: true, value: { kind: 'none' } }) }),
    'toolAttachmentResolver after reload',
  )
  const endpointReboundAfterReload = assertDuplicateConflict(
    () => messaging.register('endpoint', { id: 'reload-gate-ep', deliver: async () => ({ status: 'delivered' }) }),
    'messaging endpoint after reload',
  )

  // Resume restored managed session and execute a post-reload scripted turn.
  const resumed = await sessionClient.command('resume', { sessionId, requestId: 'reload-resume-2' })
  if (!resumed.ok) throw new Error(`resume after reload failed: ${resumed.error.code}`)
  await waitForSettled(sessionClient, 'reload-resume-2')

  replies.push('scripted-after-reload')
  const send2 = await sessionClient.command('send', {
    sessionId,
    requestId: 'reload-send-2',
    content: 'turn-after-reload',
  })
  if (!send2.ok) throw new Error(`send2 failed: ${send2.error.code}`)
  const settled2 = await waitForSettled(sessionClient, 'reload-send-2')
  // Allow async authorized broadcast microtasks to flush before counting subscriber deliveries.
  await new Promise((resolve) => setTimeout(resolve, 100))

  const fork1EventCountAfterReload = state.eventsByGeneration[0].length
  const fork2SettledForSend2 = state.eventsByGeneration[1].filter(
    (ev) => ev.kind === 'command.settled' && ev.requestId === 'reload-send-2',
  ).length

  await fork2.dispose()

  record(tracePath, 'probe/reload-summary', {
    mode: 'scripted',
    scriptedModel: `${SCRIPTED_PROVIDER}/${SCRIPTED_MODEL}`,
    agentToolsAttachmentCleanup: 'NOT_VERIFIED',
    agentToolsAttachmentNote: '@conductable/agent-tools is W0 scaffold and DSH advertises session.toolAttachment=false',
    sessionId,
    nativeId,
    beforeOwnership: beforeObs.value.ownership,
    send1Outcome: settled1.state,
    toolBoundBeforeUnload,
    fork1AttachmentUsableBeforeUnload,
    endpointBoundBeforeUnload,
    providerUnavailableAfterUnload: !capsAfterUnload.ok && capsAfterUnload.error.code === 'UNAVAILABLE',
    toolResolverReleasedAfterUnload,
    fork1AttachmentUnusableAfterUnload,
    endpointReleasedAfterUnload,
    restoredOwnership: restoredObs.ownership,
    restoredNativeId: restoredObs.ref.nativeId,
    duplicateProviderRejected,
    toolReboundAfterReload,
    endpointReboundAfterReload,
    send2Outcome: settled2.state,
    fork1EventCountBeforeUnload,
    fork1EventCountAtUnload,
    fork1EventCountAfterReload,
    fork2EventCountAfterReload: state.eventsByGeneration[1].length,
    fork2SettledForSend2,
  })
  record(tracePath, 'probe/done', { phase: 'reload-check', ok: true })
}

export function apply(ctx) {
  const tracePath = process.env.CONDUCTABLE_PROBE_TRACE
  const phase = process.env.CONDUCTABLE_LIFECYCLE_PHASE
  if (!tracePath || !phase) return

  const replies = []
  const disposeAdapter = ctx.llm.registerAdapter([SCRIPTED_PROVIDER], createScriptedLlmAdapter(replies))
  ctx.effect(() => () => disposeAdapter())

  void (async () => {
    try {
      if (phase === 'order-check') await runOrderCheck(ctx, tracePath, replies)
      else if (phase === 'reload-check') await runReloadCheck(ctx, tracePath, replies)
      else throw new Error(`Unknown CONDUCTABLE_LIFECYCLE_PHASE: ${phase}`)
    } catch (err) {
      record(tracePath, 'probe/error', {
        name: err instanceof Error ? err.name : 'Error',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  })()
}
