/**
 * P0-C real-host probe (spec p.23; docs/lanes/L4-provider-dsh.md).
 *
 * Runs inside the unmodified pinned DSH 0.4.1-alpha.1 host in an isolated DSH_HOME to prove:
 * create/send/interrupt/resume, approval & user-question round trips, ToolExecution.agent
 * caller identity enforcement (missing agent fails closed), and scoped dispose without
 * disposing non-owned agent handles.
 */
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createIsolatedDshHost,
  getDshVersion,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import { waitForProbeTrace, writeProbePlugin, writeRedactedTraceFixture } from './probe-plugin.js'

const P0_C_PLUGIN_CODE = `
import { appendFileSync } from 'node:fs'

export const name = 'conductable-p0-c-probe'
export const inject = ['agents', 'sessions', 'sessionPersistence', 'llm', 'tools', 'approval', 'userQuestions']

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

function userMsg(text, id) {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
    timestamp: Date.now(),
  }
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
    async resolveModel(provider, model) {
      return { provider, id: model, name: model }
    },
    async prepareCall(provider, model, signal) {
      return { model: await this.resolveModel(provider, model, signal), stream: (opts) => this.stream(opts) }
    },
    async *stream(options) {
      const next = script.shift()
      if (!next) throw new Error('probe adapter script exhausted')
      if (next === 'hang') {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'streaming...' }
        await new Promise((_res, rej) => {
          if (options.signal?.aborted) { rej(new Error('aborted')); return }
          options.signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true })
        })
        return
      }
      for (const chunk of next) {
        if (options.signal?.aborted) throw new Error('aborted')
        yield chunk
      }
    },
  }

  ctx.effect(() => ctx.llm.registerAdapter(['probe'], adapter))

  const runProbe = async () => {
    try {
      // 1. Register identity-sensitive tool + approval-gated tool
      const identityCalls = []
      const approvalToolExecutions = []
      const disposeIdentityTool = ctx.tools.register({
        name: 'conductable_probe_identity',
        description: 'Identity-sensitive probe tool requiring ToolExecution.agent.',
        parameters: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] },
        output: {
          schema: { type: 'object', properties: { callerId: { type: 'string' } }, required: ['callerId'] },
          render(_args, value) { return [{ type: 'text', text: JSON.stringify(value) }] },
        },
        async execute(_args, exec) {
          if (!exec.agent) {
            throw new Error('MISSING_AGENT_CALLER: identity-sensitive operation refused')
          }
          identityCalls.push(exec.agent.id)
          return { callerId: exec.agent.id }
        },
      })

      const disposeGuardedTool = ctx.tools.register({
        name: 'conductable_probe_guarded',
        description: 'Probe tool gated by approval/request.',
        parameters: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] },
        output: {
          schema: { type: 'object', properties: { executed: { type: 'boolean' } }, required: ['executed'] },
          render(_args, value) { return [{ type: 'text', text: JSON.stringify(value) }] },
        },
        async execute(args) {
          approvalToolExecutions.push(args.action)
          return { executed: true }
        },
      })

      const disposePre = ctx.on('tools/pre-execute', (exec, next) => {
        if (exec.name === 'conductable_probe_guarded') {
          return { kind: 'ask', reason: 'probe approval required' }
        }
        return next()
      }, { prepend: true })

      const approvalDecisions = ['allowed-once', 'rejected']
      const seenApprovalIds = []
      const disposeApproval = ctx.on('approval/request', (req, _next) => {
        seenApprovalIds.push(req.requestId)
        return approvalDecisions.shift() ?? 'rejected'
      }, { prepend: true })

      const disposeQuestions = ctx.on('user-questions/request', (req, _next) => {
        return {
          answers: req.questions.map((q) => ({ id: q.id, selected: [q.options[0].label] })),
        }
      }, { prepend: true })

      // 2. Native create + send + tool caller identity + approval allow + approval reject
      script.push(
        toolCallChunks('call-id-1', 'conductable_probe_identity', { note: 'hello' }),
        textChunks('identity-ok'),
        toolCallChunks('call-appr-1', 'conductable_probe_guarded', { action: 'allow-me' }),
        textChunks('approved-ok'),
        toolCallChunks('call-appr-2', 'conductable_probe_guarded', { action: 'reject-me' }),
        textChunks('rejected-ok'),
      )

      const handle = await ctx.agents.create({
        agentOptions: { provider: 'probe', model: 'probe-1' },
      })
      const nativeId = handle.agent.id
      record(tracePath, 'p0-c/create', { nativeId })

      handle.agent.followup(userMsg('turn 1: identity tool', 'msg-1'))
      await handle.agent.whenIdle()
      record(tracePath, 'p0-c/send-identity', {
        nativeId,
        identityCallerIds: [...identityCalls],
        callerMatchesAgent: identityCalls[0] === nativeId,
        status: handle.agent.status,
      })

      // 3. Approval allow round trip
      handle.agent.followup(userMsg('turn 2: guarded allow', 'msg-2'))
      await handle.agent.whenIdle()

      // 4. Approval reject round trip
      handle.agent.followup(userMsg('turn 3: guarded reject', 'msg-3'))
      await handle.agent.whenIdle()

      const auditEvents = handle.agent.session
        .snapshotEvents()
        .filter((e) => e.type === 'approval/asked' || e.type === 'approval/decided')
        .map((e) => ({ type: e.type, outcome: e.data?.outcome ?? null }))
      record(tracePath, 'p0-c/approval-roundtrip', {
        seenApprovalCount: seenApprovalIds.length,
        executedActions: [...approvalToolExecutions],
        auditEvents,
      })

      // 5. User question round trip
      const questionAnswer = await ctx.userQuestions.ask({
        agent: handle.agent,
        questions: [
          {
            id: 'q1',
            header: 'Deploy target',
            question: 'Select target?',
            options: [{ label: 'staging', description: 'Staging env' }],
          },
        ],
      })
      record(tracePath, 'p0-c/user-question-roundtrip', {
        answered: questionAnswer.answers,
      })

      // 6. Identity-sensitive tool WITHOUT ToolExecution.agent must fail closed
      const agentlessAbort = new AbortController()
      const agentlessBatch = await ctx.tools.execute({
        calls: [
          {
            type: 'tool-call',
            id: 'call-no-agent',
            name: 'conductable_probe_identity',
            arguments: JSON.stringify({ note: 'spoof' }),
          },
        ],
        signal: agentlessAbort.signal,
      })
      const agentlessResult = agentlessBatch.results[0]
      const inner = agentlessResult?.result ?? agentlessResult
      record(tracePath, 'p0-c/agentless-tool-refused', {
        isError: Boolean(inner?.isError),
        text: JSON.stringify(inner?.content ?? []),
      })

      // 7. Interrupt active turn
      script.push('hang')
      handle.agent.followup(userMsg('turn 4: hang then interrupt', 'msg-4'))
      await new Promise((r) => setTimeout(r, 80))
      const statusBeforeCancel = handle.agent.status
      handle.agent.cancel('user')
      await handle.agent.whenIdle()
      record(tracePath, 'p0-c/interrupt', {
        statusBeforeCancel,
        statusAfterCancel: handle.agent.status,
      })

      // 8. Flush, dispose owned handle, and resume same nativeId
      await ctx.parallel('session/flush', handle.agent.session)
      const seqBeforeDispose = handle.agent.session.seq
      await handle.dispose()
      const statAfterDispose = await ctx.sessionPersistence.stat(nativeId)

      const resumedHandle = await ctx.agents.resume({
        resumeSessionId: nativeId,
        agentOptions: { provider: 'probe', model: 'probe-1' },
      })
      record(tracePath, 'p0-c/resume', {
        nativeId,
        resumedId: resumedHandle.agent.id,
        idPreserved: resumedHandle.agent.id === nativeId,
        persistedFound: Boolean(statAfterDispose),
        seqBeforeDispose,
        seqAfterResume: resumedHandle.agent.session.seq,
      })

      // 9. Scoped registration + dispose / hot-reload without disposing non-owned handle
      let externalEventCount = 0
      const childFork = ctx.plugin({
        name: 'conductable-p0-c-ephemeral',
        apply(subCtx) {
          subCtx.effect(() => subCtx.tools.register({
            name: 'conductable_probe_ephemeral',
            description: 'Ephemeral tool for dispose test.',
            parameters: { type: 'object', properties: {} },
            output: {
              schema: { type: 'object', properties: {} },
              render() { return [{ type: 'text', text: '{}' }] },
            },
            async execute() { return {} },
          }))
          subCtx.on('agent/status', () => { externalEventCount += 1 })
        },
      })
      await childFork.ready
      const toolPresentBefore = Boolean(ctx.tools.get('conductable_probe_ephemeral'))
      await childFork.dispose()
      const toolPresentAfter = Boolean(ctx.tools.get('conductable_probe_ephemeral'))
      const nonOwnedStillAlive = Boolean(ctx.agents.get(nativeId))

      script.push(textChunks('after-reload'))
      const countBeforeTurn = externalEventCount
      resumedHandle.agent.followup(userMsg('turn 5: after reload', 'msg-5'))
      await resumedHandle.agent.whenIdle()
      const countAfterTurn = externalEventCount

      record(tracePath, 'p0-c/dispose-and-ownership', {
        toolPresentBefore,
        toolPresentAfter,
        nonOwnedStillAlive,
        listenerSilentAfterDispose: countBeforeTurn === countAfterTurn,
      })

      await resumedHandle.dispose()
      disposeQuestions()
      disposeApproval()
      disposePre()
      disposeGuardedTool()
      disposeIdentityTool()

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
    const timer = setTimeout(() => { void runProbe() }, 50)
    return () => { clearTimeout(timer) }
  })
}
`

describe('P0-C: native DSH session, request round trip, caller identity, and dispose', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
  })

  it('proves all P0-C requirements against pinned DSH 0.4.1-alpha.1 and records trace', async () => {
    const version = getDshVersion()
    const host = await createIsolatedDshHost({ prefix: 'p0-c-native' })
    hosts.push(host)

    const tracePath = join(host.homeDir, 'p0-c-trace.jsonl')
    const pluginDir = writeProbePlugin(host.homeDir, {
      dirName: 'p0-c-plugin',
      pkgName: 'conductable-p0-c-probe',
      id: 'conductable-p0-c-probe',
      code: P0_C_PLUGIN_CODE,
    })

    await host.pluginAdd(pluginDir)
    const booted = await host.boot({
      extraEnv: { CONDUCTABLE_PROBE_TRACE: tracePath },
    })

    const events = await waitForProbeTrace(tracePath, 25_000)
    await booted.shutdown()

    const errorEvent = events.find((e) => e.event === 'probe/error')
    expect(errorEvent).toBeUndefined()
    expect(events.find((e) => e.event === 'probe/done')?.ok).toBe(true)

    const sendIdentity = events.find((e) => e.event === 'p0-c/send-identity')
    expect(sendIdentity?.callerMatchesAgent).toBe(true)
    expect(sendIdentity?.status).toBe('idle')

    const approval = events.find((e) => e.event === 'p0-c/approval-roundtrip')
    expect(approval?.seenApprovalCount).toBe(2)
    expect(approval?.executedActions).toEqual(['allow-me'])
    expect(approval?.auditEvents).toEqual([
      { type: 'approval/asked', outcome: null },
      { type: 'approval/decided', outcome: 'allowed-once' },
      { type: 'approval/asked', outcome: null },
      { type: 'approval/decided', outcome: 'rejected' },
    ])

    const question = events.find((e) => e.event === 'p0-c/user-question-roundtrip')
    expect(question?.answered).toEqual([{ id: 'q1', selected: ['staging'] }])

    const agentless = events.find((e) => e.event === 'p0-c/agentless-tool-refused')
    expect(agentless?.isError).toBe(true)
    expect(String(agentless?.text)).toContain('MISSING_AGENT_CALLER')

    const interrupt = events.find((e) => e.event === 'p0-c/interrupt')
    expect(interrupt?.statusBeforeCancel).toBe('running')
    expect(interrupt?.statusAfterCancel).toBe('idle')

    const resume = events.find((e) => e.event === 'p0-c/resume')
    expect(resume?.idPreserved).toBe(true)
    expect(resume?.persistedFound).toBe(true)
    expect(Number(resume?.seqAfterResume)).toBeGreaterThanOrEqual(Number(resume?.seqBeforeDispose))

    const dispose = events.find((e) => e.event === 'p0-c/dispose-and-ownership')
    expect(dispose?.toolPresentBefore).toBe(true)
    expect(dispose?.toolPresentAfter).toBe(false)
    expect(dispose?.nonOwnedStillAlive).toBe(true)
    expect(dispose?.listenerSilentAfterDispose).toBe(true)

    writeRedactedTraceFixture(version, 'p0-c-native', events)
  }, 45_000)
})
