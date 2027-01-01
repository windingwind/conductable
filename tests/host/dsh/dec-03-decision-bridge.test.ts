/**
 * Real-host DEC-03 integration test for `@conductable/provider-dsh`'s ADR-0011 Decision bridge
 * (R05 `DEC-03`, scripted model, clearly labelled).
 *
 * Boots the unmodified pinned DSH 0.4.1-alpha.1 CLI in an isolated `DSH_HOME` with the real built
 * `@conductable/session` and `@conductable/provider-dsh` plugins, exercises real DSH `ctx.approval`
 * waterfalls through `createDshDecisionBridge`, and verifies:
 * 1. Live request ID + RFC 8785 `actionDigest` (covering tool arguments) + generation binding on approve;
 * 2. Refusal of tampered `actionDigest` (`CONFLICT`) and stale `generation` (`EXPIRED`) before deny;
 * 3. Fail-safe handling when the volatile native callback is lost (interrupt/abort -> `request.closed`).
 */
import { existsSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { createIsolatedDshHost, type IsolatedDshHost } from '../../integration/support/index.js'
import { waitForProbeTrace } from './probe-plugin.js'

const ROOT = resolve(import.meta.dirname, '../../..')
const SESSION_PLUGIN = resolve(ROOT, 'packages/session/lib/index.js')
const PROVIDER_DSH_PLUGIN = resolve(ROOT, 'packages/provider-dsh/lib/index.js')
const PROVIDER_DSH_URL = pathToFileURL(PROVIDER_DSH_PLUGIN).href

const DEC03_DRIVER_CODE = `
import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import {
  adaptSessionClientToDecisionSessionPort,
  createDshDecisionBridge,
  deriveStableExpiresAt,
} from ${JSON.stringify(PROVIDER_DSH_URL)}

export const name = 'conductable-dec03-host-driver'
export const inject = ['agents', 'sessions', 'sessionPersistence', 'llm', 'tools', 'approval']

function record(tracePath, event, data = {}) {
  appendFileSync(tracePath, JSON.stringify({ ts: new Date().toISOString(), event, ...data }) + '\\n')
}

function textChunks(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 8, outputTokens: text.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function toolCallChunks(callId, toolName, args) {
  const argumentsJson = JSON.stringify(args)
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: callId, name: toolName, argumentsDelta: argumentsJson },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: toolName, arguments: argumentsJson } },
    { type: 'usage', usage: { inputTokens: 8, outputTokens: 4 } },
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
      if (!next) throw new Error('dec03 scripted model exhausted')
      for (const chunk of next) {
        if (options.signal?.aborted) throw new Error('aborted')
        yield chunk
      }
    },
  }
  ctx.effect(() => ctx.llm.registerAdapter(['dec03-probe'], adapter))

  const approvalOutcomes = []
  ctx.effect(() => ctx.tools.register({
    name: 'dec03_gated_action',
    description: 'Gated tool for DEC-03 decision bridge host test',
    parameters: { type: 'object', properties: { a: { type: 'number' }, z: { type: 'number' } } },
    output: {
      schema: { type: 'object', properties: { outcome: { type: 'string' } }, required: ['outcome'] },
      render(_args, value) { return [{ type: 'text', text: JSON.stringify(value) }] },
    },
    async execute(_args, execution) {
      const callId = execution.callId ?? execution.toolCallId
      const outcome = await ctx.approval.request({
        agent: execution.agent,
        toolName: 'dec03_gated_action',
        callId,
        reason: 'Execute gated action',
        signal: execution.signal,
      })
      approvalOutcomes.push({ callId, outcome })
      return { outcome }
    },
  }))

  ctx.inject(['conductableSessionV1'], (subCtx) => {
    const sessionRegistry = subCtx.conductableSessionV1
    const sessionClient = sessionRegistry.openView({
      namespace: 'dec03-host-test',
      principalId: 'human:alice',
      check: () => ({ ok: true, value: undefined }),
      authorize: async () => ({ ok: true, value: undefined }),
      onInvalidated: () => () => {},
    })

    const openedDecisions = []
    const decisionWaiters = []
    let nextDecNum = 1
    const coordination = {
      async query() { return { ok: false, error: { code: 'UNSUPPORTED', message: 'unused' } } },
      async command(name, input) {
        if (name !== 'requestDecision') return { ok: false, error: { code: 'UNSUPPORTED', message: name } }
        const dec = {
          id: 'dec-host-' + (nextDecNum++),
          requester: 'human:alice',
          scopeId: input.scopeId,
          target: input.target,
          nativeRequestId: input.nativeRequestId,
          actionDigest: input.actionDigest,
          sessionGeneration: input.sessionGeneration,
          route: [{ stageIndex: 0, approverId: 'human:alice', kind: 'human' }],
          currentStage: 0,
          revision: 1,
          expiresAt: input.expiresAt,
          status: 'pending',
          applyState: 'not-applied',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }
        openedDecisions.push(dec)
        while (decisionWaiters.length > 0) decisionWaiters.shift()(dec)
        return { ok: true, value: { decision: dec, receipt: { requestId: input.requestId, status: 'accepted' } } }
      },
      subscribeDecisions() { return () => {} },
    }

    function waitForDecision(index) {
      if (openedDecisions[index]) return Promise.resolve(openedDecisions[index])
      return new Promise((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => rejectPromise(new Error('Timed out waiting for decision #' + index)), 10_000)
        const check = () => {
          if (openedDecisions[index]) {
            clearTimeout(timer)
            resolvePromise(openedDecisions[index])
          } else {
            decisionWaiters.push(check)
          }
        }
        decisionWaiters.push(check)
      })
    }

    const closedNativeIds = new Set()
    const closedWaiters = []
    const disposeClosedWatcher = sessionClient.subscribe(
      { providerInstanceId: 'dsh:local', kinds: ['request.closed'] },
      (ev) => {
        if (ev.kind !== 'request.closed') return
        closedNativeIds.add(ev.nativeRequestId)
        for (let i = closedWaiters.length - 1; i >= 0; i -= 1) {
          if (closedWaiters[i].nativeRequestId === ev.nativeRequestId) {
            const w = closedWaiters.splice(i, 1)[0]
            w.resolve(ev)
          }
        }
      },
    )
    subCtx.effect(() => () => disposeClosedWatcher())

    function waitForRequestClosed(nativeRequestId) {
      if (closedNativeIds.has(nativeRequestId)) return Promise.resolve()
      return new Promise((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => rejectPromise(new Error('Timed out waiting for request.closed: ' + nativeRequestId)), 10_000)
        closedWaiters.push({
          nativeRequestId,
          resolve: () => {
            clearTimeout(timer)
            resolvePromise()
          },
        })
      })
    }

    const sessionPort = adaptSessionClientToDecisionSessionPort(sessionClient, 'dsh:local')
    const bridge = createDshDecisionBridge({
      providerInstanceId: 'dsh:local',
      scopeId: 'scope-dec03',
      defaultExpiresAt: (p) => deriveStableExpiresAt(p, 300_000),
      coordination,
      session: sessionPort,
      resolveApproverApplyPort: () => ({ ok: true, value: sessionPort }),
    })
    subCtx.effect(() => () => bridge.dispose())

    void (async () => {
      try {
        // Wait for provider-dsh to register dsh:local
        const deadline = Date.now() + 10_000
        while (Date.now() < deadline) {
          const caps = await sessionClient.query('capabilities', { providerInstanceId: 'dsh:local' })
          if (caps.ok) break
          await new Promise((r) => setTimeout(r, 50))
        }

        const created = await sessionClient.command('create', {
          providerInstanceId: 'dsh:local',
          requestId: 'dec03-create-1',
        })
        if (!created.ok) throw new Error('create failed: ' + created.error.code)
        const sessionId = created.value.sessionId

        // 1. Approved round trip with independently computed RFC 8785 digest covering tool arguments
        script.push(toolCallChunks('call-1', 'dec03_gated_action', { z: 2, a: 1 }))
        script.push(textChunks('approved-done'))
        const send1 = sessionClient.command('send', {
          sessionId,
          requestId: 'dec03-send-1',
          content: 'run gated 1',
        })
        const dec1 = await waitForDecision(0)
        const expectedCanonical1 =
          '{"kind":"approval","payload":{"arguments":{"a":1,"z":2},"callId":"call-1","reason":"Execute gated action","toolName":"dec03_gated_action"}}'
        const expectedDigest1 = 'sha256:' + createHash('sha256').update(expectedCanonical1).digest('hex')
        const apply1 = await bridge.applyDecision({
          ...dec1,
          revision: 2,
          status: 'approved',
          applyState: 'pending',
          decision: { action: 'approve', decisionId: dec1.id },
        })
        const send1Res = await send1
        record(tracePath, 'roundtrip_approve', {
          nativeRequestId: dec1.nativeRequestId,
          generation: dec1.sessionGeneration,
          actionDigest: dec1.actionDigest,
          digestMatchesRfc8785: dec1.actionDigest === expectedDigest1,
          applyOk: apply1.ok,
          applyKind: apply1.ok ? apply1.value.kind : apply1.error.code,
          toolOutcome: approvalOutcomes[0]?.outcome ?? null,
          sendState: send1Res.ok ? send1Res.value.state : send1Res.error.code,
        })

        // 1b. Same toolName/callId/reason with one changed argument must produce a distinct digest
        script.push(toolCallChunks('call-1', 'dec03_gated_action', { z: 99, a: 1 }))
        script.push(textChunks('arg-change-done'))
        const send1b = sessionClient.command('send', {
          sessionId,
          requestId: 'dec03-send-1b',
          content: 'run gated 1b',
        })
        const dec1b = await waitForDecision(1)
        const expectedCanonical1b =
          '{"kind":"approval","payload":{"arguments":{"a":1,"z":99},"callId":"call-1","reason":"Execute gated action","toolName":"dec03_gated_action"}}'
        const expectedDigest1b = 'sha256:' + createHash('sha256').update(expectedCanonical1b).digest('hex')
        await bridge.applyDecision({
          ...dec1b,
          revision: 2,
          status: 'approved',
          applyState: 'pending',
          decision: { action: 'approve', decisionId: dec1b.id },
        })
        await send1b
        record(tracePath, 'arg_mutation_changes_digest', {
          digestMatchesIndependent: dec1b.actionDigest === expectedDigest1b,
          distinctFromCall1: dec1b.actionDigest !== dec1.actionDigest,
        })

        // 2. Tampered digest (CONFLICT), stale generation (EXPIRED), then valid deny
        script.push(toolCallChunks('call-2', 'dec03_gated_action', { z: 4, a: 3 }))
        script.push(textChunks('denied-done'))
        const send2 = sessionClient.command('send', {
          sessionId,
          requestId: 'dec03-send-2',
          content: 'run gated 2',
        })
        const dec2 = await waitForDecision(2)
        const badDigest = await bridge.applyDecision({
          ...dec2,
          revision: 2,
          status: 'approved',
          applyState: 'pending',
          actionDigest: 'sha256:tampered',
          decision: { action: 'approve', decisionId: dec2.id },
        })
        const badGen = await bridge.applyDecision({
          ...dec2,
          revision: 2,
          status: 'approved',
          applyState: 'pending',
          sessionGeneration: 99,
          decision: { action: 'approve', decisionId: dec2.id },
        })
        const apply2 = await bridge.applyDecision({
          ...dec2,
          revision: 2,
          status: 'denied',
          applyState: 'pending',
          decision: { action: 'deny', decisionId: dec2.id, reason: 'policy-denied' },
        })
        const send2Res = await send2
        record(tracePath, 'roundtrip_deny_and_guards', {
          badDigestCode: badDigest.ok ? 'OK' : badDigest.error.code,
          badGenCode: badGen.ok ? 'OK' : badGen.error.code,
          applyOk: apply2.ok,
          applyKind: apply2.ok ? apply2.value.kind : apply2.error.code,
          toolOutcome: approvalOutcomes[2]?.outcome ?? null,
          sendState: send2Res.ok ? send2Res.value.state : send2Res.error.code,
        })

        // 3. Lost volatile callback (interrupt aborts signal -> await request.closed -> fail-safe skip)
        script.push(toolCallChunks('call-3', 'dec03_gated_action', { z: 6, a: 5 }))
        script.push(textChunks('aborted-done'))
        const send3 = sessionClient.command('send', {
          sessionId,
          requestId: 'dec03-send-3',
          content: 'run gated 3',
        })
        const dec3 = await waitForDecision(3)
        const closedPromise = waitForRequestClosed(dec3.nativeRequestId)
        await sessionClient.command('interrupt', { sessionId, requestId: 'dec03-int-3' })
        await send3
        await closedPromise
        const applyLost = await bridge.applyDecision({
          ...dec3,
          revision: 2,
          status: 'approved',
          applyState: 'pending',
          decision: { action: 'approve', decisionId: dec3.id },
        })
        record(tracePath, 'lost_volatile_callback', {
          toolOutcome: approvalOutcomes[3]?.outcome ?? null,
          applyOk: applyLost.ok,
          applyKind: applyLost.ok ? applyLost.value.kind : applyLost.error.code,
        })

        record(tracePath, 'probe/done', { ok: true })
      } catch (err) {
        record(tracePath, 'probe/error', { message: err instanceof Error ? err.message : String(err) })
      }
    })()
  })
}
`

describe('DEC-03 real DSH host decision bridge (scripted model)', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const h = hosts.pop()
      if (h) await h.cleanup()
    }
  })

  it('binds real DSH ctx.approval requests to Decisions by live id, RFC 8785 actionDigest, and generation, and fails safe on lost callback', async () => {
    expect(existsSync(SESSION_PLUGIN), 'build @conductable/session before running host test').toBe(true)
    expect(existsSync(PROVIDER_DSH_PLUGIN), 'build @conductable/provider-dsh before running host test').toBe(true)

    const host = await createIsolatedDshHost({ prefix: 'dec03-decision-bridge' })
    hosts.push(host)
    const tracePath = join(host.homeDir, 'dec03-trace.jsonl')
    const driverFile = join(host.homeDir, 'dec03-driver.mjs')
    writeFileSync(driverFile, DEC03_DRIVER_CODE, 'utf8')

    const pluginsPatch = join(host.homeDir, 'conductable-plugins.patch.yml')
    writeFileSync(
      pluginsPatch,
      [
        '- insert:',
        '    - id: conductable-session',
        `      name: ${JSON.stringify(SESSION_PLUGIN)}`,
        '      config:',
        '        dbPath: ":memory:"',
        '        allowStandaloneRecovery: true',
        '    - id: conductable-provider-dsh',
        `      name: ${JSON.stringify(PROVIDER_DSH_PLUGIN)}`,
        '      config:',
        '        defaultLlmProvider: dec03-probe',
        '        defaultLlmModel: dec03-scripted-1',
        '    - id: conductable-dec03-host-driver',
        `      name: ${JSON.stringify(driverFile)}`,
        '',
      ].join('\n'),
      'utf8',
    )

    const booted = await host.boot({
      patches: [pluginsPatch],
      extraEnv: { CONDUCTABLE_PROBE_TRACE: tracePath },
    })

    const events = await waitForProbeTrace(tracePath, 25_000)
    await booted.shutdown()

    const errEvent = events.find((e) => e.event === 'probe/error')
    expect(errEvent, `DEC-03 host driver error: ${JSON.stringify(errEvent)}`).toBeUndefined()
    expect(events.find((e) => e.event === 'probe/done')?.ok).toBe(true)

    const approve = events.find((e) => e.event === 'roundtrip_approve')
    expect(approve).toMatchObject({
      generation: 1,
      digestMatchesRfc8785: true,
      applyOk: true,
      applyKind: 'applied',
      toolOutcome: 'allowed-once',
    })
    expect(['completed', 'dispatched']).toContain(approve?.sendState)
    expect(String(approve?.nativeRequestId ?? '')).toMatch(/^dsh-appr-/)

    const argMutation = events.find((e) => e.event === 'arg_mutation_changes_digest')
    expect(argMutation).toMatchObject({
      digestMatchesIndependent: true,
      distinctFromCall1: true,
    })

    const denyAndGuards = events.find((e) => e.event === 'roundtrip_deny_and_guards')
    expect(denyAndGuards).toMatchObject({
      badDigestCode: 'CONFLICT',
      badGenCode: 'EXPIRED',
      applyOk: true,
      applyKind: 'applied',
      toolOutcome: 'rejected',
    })
    expect(['completed', 'dispatched']).toContain(denyAndGuards?.sendState)

    const lost = events.find((e) => e.event === 'lost_volatile_callback')
    expect(lost).toMatchObject({
      toolOutcome: 'cancelled',
      applyOk: true,
      applyKind: 'skipped',
    })
  }, 45_000)
})
