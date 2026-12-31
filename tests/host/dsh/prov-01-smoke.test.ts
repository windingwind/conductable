/**
 * PROV-01 real-host smoke test (R01, R03, R05; docs/lanes/L4-provider-dsh.md).
 *
 * Installs the built `@conductable/provider-dsh` package into the unmodified pinned DSH
 * 0.4.1-alpha.1 host in an isolated DSH_HOME and drives the real `DshRuntimeProvider` over
 * `createCordisDshHostPort(ctx)`: create, discover, snapshot, capabilities, send + history,
 * approval round trip (digest reject + approve), observed session read-only enforcement,
 * detach + resume nativeId continuity, and dispose without harming non-owned sessions.
 */
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createIsolatedDshHost,
  getDshVersion,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import { waitForProbeTrace, writeProbePlugin, writeRedactedTraceFixture } from './probe-plugin.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const PROVIDER_DSH_DIR = join(REPO_ROOT, 'packages', 'provider-dsh')
const PROVIDER_DSH_ENTRY_URL = pathToFileURL(join(PROVIDER_DSH_DIR, 'lib', 'index.js')).href
const EXPECTED_DSH_VERSION = process.env.DSH_EXPECTED_VERSION ?? '0.4.1-alpha.1'

const PROV_01_DRIVER_CODE = `
import { appendFileSync } from 'node:fs'
import { createCordisDshHostPort, createDshRuntimeProvider } from ${JSON.stringify(PROVIDER_DSH_ENTRY_URL)}

export const name = 'conductable-prov-01-driver'
export const inject = ['agents', 'sessions', 'sessionPersistence', 'llm', 'tools', 'approval']

function record(tracePath, event, data = {}) {
  appendFileSync(tracePath, JSON.stringify({ ts: new Date().toISOString(), event, ...data }) + '\\n')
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

function toolCallChunks(callId, toolName, args) {
  const argumentsJson = JSON.stringify(args)
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: callId, name: toolName, argumentsDelta: argumentsJson },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: toolName, arguments: argumentsJson } },
    { type: 'usage', usage: { inputTokens: 6, outputTokens: 4 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

export function apply(ctx) {
  const tracePath = process.env.CONDUCTABLE_PROBE_TRACE
  if (!tracePath) return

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
      const next = script.shift()
      if (!next) throw new Error('prov-01 script exhausted')
      for (const chunk of next) {
        if (options.signal?.aborted) throw new Error('aborted')
        yield chunk
      }
    },
  }
  ctx.effect(() => ctx.llm.registerAdapter(['probe'], adapter))

  const runSmoke = async () => {
    try {
      const disposeTool = ctx.tools.register({
        name: 'conductable_prov01_gated',
        description: 'Gated tool for PROV-01 approval round trip.',
        parameters: { type: 'object', properties: {} },
        output: {
          schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
          render(_a, v) { return [{ type: 'text', text: JSON.stringify(v) }] },
        },
        async execute() { return { ok: true } },
      })
      const disposePre = ctx.on('tools/pre-execute', (exec, next) => {
        if (exec.name === 'conductable_prov01_gated') return { kind: 'ask', reason: 'prov-01 gate' }
        return next()
      }, { prepend: true })

      // Create one external native DSH session that provider-dsh does NOT own (observed).
      const externalHandle = await ctx.agents.create({
        agentOptions: { provider: 'probe', model: 'probe-1' },
      })

      const provider = createDshRuntimeProvider(createCordisDshHostPort(ctx), {
        providerInstanceId: 'dsh:prov-01',
        runtimeVersion: '0.4.1-alpha.1',
        defaultLlmProvider: 'probe',
        defaultLlmModel: 'probe-1',
      })

      const events = []
      const unsub = provider.subscribe((ev) => events.push(ev))

      // 1. Create managed session
      const createReceipt = await provider.create({ requestId: 'prov01-create-1', title: 'PROV-01 smoke' })
      const ref = createReceipt.data.sessionRef
      const discovered = await provider.discover()
      record(tracePath, 'prov-01/create-discover', {
        status: createReceipt.status,
        nativeId: ref.nativeId,
        discoveredManaged: discovered.items.some((i) => i.ref.id === ref.id && i.ownership === 'managed'),
        discoveredObserved: discovered.items.some((i) => i.ref.nativeId === externalHandle.agent.id && i.ownership === 'observed'),
      })

      // 2. Observed session read-only enforcement
      const obsRef = discovered.items.find((i) => i.ref.nativeId === externalHandle.agent.id).ref
      const obsSend = await provider.execute(obsRef, { kind: 'send', requestId: 'prov01-obs-send', content: 'nope' })
      record(tracePath, 'prov-01/observed-readonly', {
        status: obsSend.status,
        code: obsSend.error?.code ?? null,
      })

      // 3. Send + history
      script.push(textChunks('prov-01-reply'))
      const sendReceipt = await provider.execute(ref, { kind: 'send', requestId: 'prov01-send-1', content: 'hello dsh' })
      await ctx.agents.get(ref.nativeId).whenIdle()
      const hist = await provider.history(ref)
      record(tracePath, 'prov-01/send-history', {
        status: sendReceipt.status,
        entryRoles: hist.items.map((e) => e.role),
        hasReply: hist.items.some((e) => e.role === 'assistant' && e.content.includes('prov-01-reply')),
      })

      // 4. Native approval round trip via RuntimeProviderV1.execute(resolveRequest)
      script.push(toolCallChunks('call-p01-1', 'conductable_prov01_gated', {}), textChunks('after-approval'))
      await provider.execute(ref, { kind: 'send', requestId: 'prov01-send-2', content: 'run gated' })
      let pendingReq = null
      for (let i = 0; i < 40; i++) {
        const snap = await provider.snapshot(ref)
        if (snap.pendingRequests.length > 0) { pendingReq = snap.pendingRequests[0]; break }
        await new Promise((r) => setTimeout(r, 25))
      }
      const badDigest = await provider.execute(ref, {
        kind: 'resolveRequest',
        requestId: 'prov01-resolve-bad',
        nativeRequestId: pendingReq.nativeRequestId,
        actionDigest: 'sha256:tampered',
        generation: pendingReq.generation,
        decision: { action: 'approve' },
      })
      const goodResolve = await provider.execute(ref, {
        kind: 'resolveRequest',
        requestId: 'prov01-resolve-good',
        nativeRequestId: pendingReq.nativeRequestId,
        actionDigest: pendingReq.actionDigest,
        generation: pendingReq.generation,
        decision: { action: 'approve', decisionId: 'dec-prov01' },
      })
      await ctx.agents.get(ref.nativeId).whenIdle()
      record(tracePath, 'prov-01/approval-roundtrip', {
        badDigestStatus: badDigest.status,
        badDigestCode: badDigest.error?.code ?? null,
        goodResolveStatus: goodResolve.status,
      })

      // 5. Detach + cold history + resume preserves nativeId
      const detachReceipt = await provider.execute(ref, { kind: 'detach', requestId: 'prov01-detach-1' })
      const coldSnap = await provider.snapshot(ref)
      const coldHist = await provider.history(ref)
      const resumeReceipt = await provider.execute(ref, { kind: 'resume', requestId: 'prov01-resume-1' })
      const liveSnap = await provider.snapshot(ref)
      record(tracePath, 'prov-01/detach-resume', {
        detachStatus: detachReceipt.status,
        coldLifecycle: coldSnap.lifecycle,
        coldHistoryCount: coldHist.items.length,
        resumeStatus: resumeReceipt.status,
        resumedLifecycle: liveSnap.lifecycle,
        nativeIdPreserved: liveSnap.ref.nativeId === ref.nativeId,
      })

      // 6. Dispose provider: disposes managed handle, leaves external observed handle alive
      unsub()
      await provider.dispose()
      record(tracePath, 'prov-01/dispose-ownership', {
        managedDisposed: !ctx.agents.get(ref.nativeId),
        externalStillAlive: Boolean(ctx.agents.get(externalHandle.agent.id)),
        eventCount: events.length,
      })

      await externalHandle.dispose()
      disposePre()
      disposeTool()
      record(tracePath, 'probe/done', { ok: true })
    } catch (err) {
      record(tracePath, 'probe/error', {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      })
    }
  }

  ctx.effect(() => {
    const timer = setTimeout(() => { void runSmoke() }, 50)
    return () => { clearTimeout(timer) }
  })
}
`

describe('PROV-01: real-host smoke for @conductable/provider-dsh on pinned DSH 0.4.1-alpha.1', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
  })

  it('passes end-to-end PROV-01 flow on pinned DSH 0.4.1-alpha.1 and writes redacted trace', async () => {
    const version = getDshVersion()
    expect(version).toBe(EXPECTED_DSH_VERSION)
    const host = await createIsolatedDshHost({ prefix: 'prov-01-smoke' })
    hosts.push(host)

    const tracePath = join(host.homeDir, 'prov-01-trace.jsonl')
    const driverDir = writeProbePlugin(host.homeDir, {
      dirName: 'prov-01-driver',
      pkgName: 'conductable-prov-01-driver',
      id: 'conductable-prov-01-driver',
      code: PROV_01_DRIVER_CODE,
    })

    await host.pluginAdd([PROVIDER_DSH_DIR, driverDir])
    const booted = await host.boot({
      extraEnv: { CONDUCTABLE_PROBE_TRACE: tracePath },
    })

    const events = await waitForProbeTrace(tracePath, 25_000)
    await booted.shutdown()

    expect(events.find((e) => e.event === 'probe/error')).toBeUndefined()
    expect(events.find((e) => e.event === 'probe/done')?.ok).toBe(true)

    const created = events.find((e) => e.event === 'prov-01/create-discover')
    expect(created?.status).toBe('accepted')
    expect(created?.discoveredManaged).toBe(true)
    expect(created?.discoveredObserved).toBe(true)

    const obs = events.find((e) => e.event === 'prov-01/observed-readonly')
    expect(obs?.status).toBe('rejected')
    expect(obs?.code).toBe('FORBIDDEN')

    const sendHist = events.find((e) => e.event === 'prov-01/send-history')
    expect(sendHist?.status).toBe('accepted')
    expect(sendHist?.hasReply).toBe(true)

    const appr = events.find((e) => e.event === 'prov-01/approval-roundtrip')
    expect(appr?.badDigestStatus).toBe('rejected')
    expect(appr?.badDigestCode).toBe('CONFLICT')
    expect(appr?.goodResolveStatus).toBe('accepted')

    const detachResume = events.find((e) => e.event === 'prov-01/detach-resume')
    expect(detachResume?.detachStatus).toBe('accepted')
    expect(detachResume?.coldLifecycle).toBe('cold')
    expect(Number(detachResume?.coldHistoryCount)).toBeGreaterThanOrEqual(2)
    expect(detachResume?.resumeStatus).toBe('accepted')
    expect(detachResume?.resumedLifecycle).toBe('live')
    expect(detachResume?.nativeIdPreserved).toBe(true)

    const dispose = events.find((e) => e.event === 'prov-01/dispose-ownership')
    expect(dispose?.managedDisposed).toBe(true)
    expect(dispose?.externalStillAlive).toBe(true)
    expect(Number(dispose?.eventCount)).toBeGreaterThan(0)

    writeRedactedTraceFixture(version, 'prov-01-smoke', events)
  }, 45_000)
})
