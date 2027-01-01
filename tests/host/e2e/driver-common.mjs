/**
 * Shared helpers for `tests/host/e2e/` real-DSH-host joint-gate scenarios.
 *
 * Provides the explicitly labelled scripted LLM adapter (`host-e2e-scripted-1`),
 * JSONL trace emission, JSON state persistence, and `mountConductableStack` wiring
 * the real built `session`, `organization`, `messaging`, and `agent-tools` plugins.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'

/** Append one JSONL event record to `tracePath`. */
export function emit(tracePath, event, data = {}) {
  appendFileSync(tracePath, `${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`, 'utf8')
}

/** Read a JSON state file, returning `fallback` when absent. */
export function readJson(filePath, fallback = {}) {
  return existsSync(filePath) ? JSON.parse(readFileSync(filePath, 'utf8')) : fallback
}

/** Write `data` as formatted JSON to `filePath`. */
export function writeJson(filePath, data) {
  writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8')
}

/** Build scripted text stream chunks for one DSH agent turn. */
export function textChunks(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 4, outputTokens: text.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** Create an explicitly labelled scripted LLM adapter for real-DSH-host tests. */
export function createScriptedAdapter(script) {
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
      return { model: await this.resolveModel(provider, model, signal), stream: opts => this.stream(opts) }
    },
    async *stream(options) {
      const hasTools = Array.isArray(options?.tools) && options.tools.length > 0
      const next = hasTools ? (script.shift() ?? textChunks('host-e2e-default-reply')) : textChunks('host-e2e-title')
      for (const chunk of next) {
        if (options.signal?.aborted) throw new Error('aborted')
        yield chunk
      }
    },
  }
}

/** Unwrap a successful `ResultV1` or throw with `label` context. */
export function unwrapOk(res, label) {
  if (!res.ok) throw new Error(`${label} failed: ${res.error.code}: ${res.error.message}`)
  return res.value
}

/** Poll `predicate` until it returns a truthy value or `timeoutMs` elapses. */
export async function waitForCondition(predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await predicate()
    if (val) return val
    await new Promise(r => setTimeout(r, 40))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}

/** Mount real built `session`, `organization`, `messaging`, and `agent-tools` plugins on `ctx`. */
export async function mountConductableStack(ctx, mods, turnTriggers, pollIntervalMs = 30) {
  const fSess = ctx.plugin(mods.session, { allowStandaloneRecovery: true })
  await fSess.await()
  const fOrg = ctx.plugin(mods.organization)
  await fOrg.await()

  const access = ctx.get('conductableAccessV1')
  const sessionReg = ctx.get('conductableSessionV1')
  const orgOwner = unwrapOk(await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }), 'auth org owner')

  const fMsg = ctx.plugin(mods.messaging, {
    pollIntervalMs,
    retryDelayMs: 50,
    lookupActiveBindings: async participantId => {
      const page = unwrapOk(await orgOwner.organization.query('bindings', { participantId, status: 'active' }), 'bindings')
      return page.items
    },
    getTurnTrigger: participantId => turnTriggers.get(participantId),
  })
  await fMsg.await()

  const fTools = ctx.plugin(mods.agentTools)
  await fTools.await()

  await waitForCondition(async () => {
    const probe = await access.authenticate({
      kind: 'hostCall',
      ingressId: mods.agentTools.AGENT_TOOLS_DSH_INGRESS_ID,
      context: { agent: '__probe__' },
    })
    return probe.ok || probe.error.code !== 'UNAVAILABLE' || !probe.error.message.includes('Ingress verifier unavailable')
  })

  // Authenticate owner AFTER all three domain views (session, organization, messaging) are registered.
  const owner = unwrapOk(await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }), 'auth owner')
  const msgReg = ctx.get('conductableMessagingV1')
  return { access, sessionReg, msgReg, owner }
}

/** Wrap a `RuntimeProviderV1` (including class instances) while intercepting `execute`. */
export function wrapProviderExecute(provider, onExecute) {
  return {
    describe: () => provider.describe(),
    discover: q => provider.discover(q),
    snapshot: ref => provider.snapshot(ref),
    capabilities: ref => provider.capabilities(ref),
    create: (input, opts) => provider.create(input, opts),
    execute: (ref, cmd, opts) => onExecute(ref, cmd, opts),
    subscribe: listener => provider.subscribe(listener),
    ...(provider.restoreOwnership ? { restoreOwnership: owned => provider.restoreOwnership(owned) } : {}),
    ...(provider.history ? { history: (ref, q) => provider.history(ref, q) } : {}),
  }
}
