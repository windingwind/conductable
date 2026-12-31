/**
 * P0-E (DSH lifecycle & restart) real-host probe (spec pp.23, 25; docs/lanes/L4-provider-dsh.md).
 *
 * Boots two sequential pinned DSH 0.4.1-alpha.1 host processes against the same isolated DSH_HOME:
 * - Boot 1: creates a native session, executes a side-effecting tool (count=1), flushes, then
 *   opens a pending native approval and stops the host mid-approval.
 * - Boot 2: verifies nativeId + durable cursor survive restart, pre-restart pending approval is
 *   runtime-only (does not resurrect), resumes nativeId, completes a new turn, and confirms the
 *   pre-restart side effect is never replayed (count remains 1).
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createIsolatedDshHost,
  getDshVersion,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import {
  waitForProbeTrace,
  writeProbePlugin,
  writeRedactedTraceFixture,
  type ProbeTraceEvent,
} from './probe-plugin.js'

const P0_E_PLUGIN_CODE = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'

export const name = 'conductable-p0-e-lifecycle-probe'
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
  const phase = process.env.CONDUCTABLE_P0E_PHASE
  const statePath = process.env.CONDUCTABLE_P0E_STATE
  if (!tracePath || !phase || !statePath) return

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
      if (!next) throw new Error('p0-e adapter script exhausted')
      for (const chunk of next) {
        if (options.signal?.aborted) throw new Error('aborted')
        yield chunk
      }
    },
  }

  ctx.effect(() => ctx.llm.registerAdapter(['probe'], adapter))

  const readState = () => existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { sideEffects: 0 }
  const writeState = (st) => writeFileSync(statePath, JSON.stringify(st))

  const runProbe = async () => {
    try {
      ctx.effect(() => ctx.tools.register({
        name: 'conductable_p0e_side_effect',
        description: 'Records one durable external side effect.',
        parameters: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
        output: {
          schema: { type: 'object', properties: { count: { type: 'number' } }, required: ['count'] },
          render(_args, value) { return [{ type: 'text', text: JSON.stringify(value) }] },
        },
        async execute() {
          const st = readState()
          st.sideEffects = (st.sideEffects ?? 0) + 1
          writeState(st)
          return { count: st.sideEffects }
        },
      }))

      ctx.effect(() => ctx.tools.register({
        name: 'conductable_p0e_gated',
        description: 'Gated tool that pauses for approval.',
        parameters: { type: 'object', properties: {} },
        output: {
          schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
          render(_args, value) { return [{ type: 'text', text: JSON.stringify(value) }] },
        },
        async execute() { return { ok: true } },
      }))

      ctx.on('tools/pre-execute', (exec, next) => {
        if (exec.name === 'conductable_p0e_side_effect') {
          return { kind: 'allow' }
        }
        if (exec.name === 'conductable_p0e_gated') {
          return { kind: 'ask', reason: 'p0-e mid-approval host stop' }
        }
        return next()
      }, { prepend: true })

      if (phase === 'boot1') {
        script.push(
          toolCallChunks('call-se-1', 'conductable_p0e_side_effect', { tag: 'once' }),
          textChunks('turn-1-done'),
        )

        ctx.on('approval/request', (req, _next) => {
          const st = readState()
          st.pendingCallId = req.callId ?? 'unknown'
          writeState(st)
          record(tracePath, 'p0-e/boot1-approval-pending', {
            nativeId: req.agent.id,
            toolName: req.toolName,
            callId: req.callId ?? null,
          })
          // Intentionally stay pending until host shutdown aborts the signal.
          return new Promise((resolve) => {
            req.signal?.addEventListener('abort', () => resolve('cancelled'), { once: true })
          })
        }, { prepend: true })

        const handle = await ctx.agents.create({
          agentOptions: { provider: 'probe', model: 'probe-1' },
        })
        const nativeId = handle.agent.id
        record(tracePath, 'p0-e/boot1-created', { nativeId })
        handle.agent.followup(userMsg('turn 1: side effect', 'p0e-msg-1'))
        await handle.agent.whenIdle()
        await ctx.parallel('session/flush', handle.agent.session)

        const st = readState()
        st.nativeId = nativeId
        st.seqAfterTurn1 = handle.agent.session.seq
        writeState(st)
        record(tracePath, 'p0-e/boot1-turn1-flushed', {
          nativeId,
          seqAfterTurn1: handle.agent.session.seq,
          sideEffects: st.sideEffects,
        })

        // Trigger turn 2 which will pause on approval/request until host is killed.
        script.push(
          toolCallChunks('call-gate-1', 'conductable_p0e_gated', {}),
          textChunks('should-not-run'),
        )
        handle.agent.followup(userMsg('turn 2: pause on approval', 'p0e-msg-2'))
      } else if (phase === 'boot2') {
        const st = readState()
        const nativeId = process.env.CONDUCTABLE_P0E_NATIVE_ID || st.nativeId
        const persistedStat = await ctx.sessionPersistence.stat(nativeId)
        let approvalResurrected = false
        ctx.on('approval/request', (_req, _next) => {
          approvalResurrected = true
          return 'rejected'
        }, { prepend: true })

        const resumed = await ctx.agents.resume({
          resumeSessionId: nativeId,
          agentOptions: { provider: 'probe', model: 'probe-1' },
        })
        const seqAfterResume = resumed.agent.session.seq
        const approvalAudit = resumed.agent.session
          .snapshotEvents()
          .filter((e) => e.type === 'approval/asked' || e.type === 'approval/decided')
          .map((e) => ({ type: e.type, requestId: e.data?.requestId ?? null, outcome: e.data?.outcome ?? null }))

        script.push(textChunks('turn-3-after-restart'))
        resumed.agent.followup(userMsg('turn 3: after restart', 'p0e-msg-3'))
        await resumed.agent.whenIdle()
        await ctx.parallel('session/flush', resumed.agent.session)

        const finalState = readState()
        record(tracePath, 'p0-e/boot2-recovered', {
          nativeId,
          resumedId: resumed.agent.id,
          idPreserved: resumed.agent.id === nativeId,
          persistedFound: Boolean(persistedStat),
          seqAfterTurn1: st.seqAfterTurn1,
          seqAfterResume,
          seqAfterTurn3: resumed.agent.session.seq,
          sideEffectsAfterRestart: finalState.sideEffects,
          approvalResurrected,
          approvalAudit,
        })

        await resumed.dispose()
        record(tracePath, 'probe/done', { ok: true })
      }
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

async function waitForEvent(
  tracePath: string,
  eventName: string,
  timeoutMs = 20_000,
): Promise<ProbeTraceEvent[]> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(tracePath)) {
      const events = readFileSync(tracePath, 'utf8')
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l) as ProbeTraceEvent)
      if (events.some((e) => e.event === eventName || e.event === 'probe/error')) {
        return events
      }
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`Timed out waiting for "${eventName}" in ${tracePath}`)
}

describe('P0-E (DSH): host stop mid-approval, restart recovery, cursor continuity, no replay', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
  })

  it('proves nativeId + cursor survive restart, pre-restart approval does not resurrect, and side effects do not replay', async () => {
    const version = getDshVersion()
    const host = await createIsolatedDshHost({ prefix: 'p0-e-lifecycle' })
    hosts.push(host)

    const trace1Path = join(host.homeDir, 'p0-e-boot1.jsonl')
    const trace2Path = join(host.homeDir, 'p0-e-boot2.jsonl')
    const statePath = join(host.homeDir, 'p0-e-state.json')

    const pluginDir = writeProbePlugin(host.homeDir, {
      dirName: 'p0-e-plugin',
      pkgName: 'conductable-p0-e-lifecycle-probe',
      id: 'conductable-p0-e-lifecycle-probe',
      code: P0_E_PLUGIN_CODE,
    })
    await host.pluginAdd(pluginDir)

    // Boot 1: execute turn 1 (side effect = 1), pause turn 2 mid-approval, then stop host.
    const boot1 = await host.boot({
      extraEnv: {
        CONDUCTABLE_PROBE_TRACE: trace1Path,
        CONDUCTABLE_P0E_PHASE: 'boot1',
        CONDUCTABLE_P0E_STATE: statePath,
      },
    })
    const boot1Events = await waitForEvent(trace1Path, 'p0-e/boot1-approval-pending', 20_000)
    expect(boot1Events.find((e) => e.event === 'probe/error')).toBeUndefined()
    const flushedEv = boot1Events.find((e) => e.event === 'p0-e/boot1-turn1-flushed')
    expect(flushedEv, `boot1Events=${JSON.stringify(boot1Events)}`).toBeDefined()
    const seqAfterTurn1 = Number(flushedEv?.seqAfterTurn1)
    expect(Number.isFinite(seqAfterTurn1)).toBe(true)
    const pendingEv = boot1Events.find((e) => e.event === 'p0-e/boot1-approval-pending')
    const nativeId = String(pendingEv?.nativeId ?? '')
    expect(nativeId.length).toBeGreaterThan(0)
    await boot1.shutdown()

    // Boot 2: fresh host process on the same DSH_HOME.
    const boot2 = await host.boot({
      extraEnv: {
        CONDUCTABLE_PROBE_TRACE: trace2Path,
        CONDUCTABLE_P0E_PHASE: 'boot2',
        CONDUCTABLE_P0E_STATE: statePath,
        CONDUCTABLE_P0E_NATIVE_ID: nativeId,
      },
    })
    const boot2Events = await waitForProbeTrace(trace2Path, 20_000)
    await boot2.shutdown()

    expect(boot2Events.find((e) => e.event === 'probe/error')).toBeUndefined()
    expect(boot2Events.find((e) => e.event === 'probe/done')?.ok).toBe(true)

    const recovered = boot2Events.find((e) => e.event === 'p0-e/boot2-recovered')
    expect(recovered?.idPreserved).toBe(true)
    expect(recovered?.persistedFound).toBe(true)
    expect(Number(recovered?.seqAfterResume)).toBeGreaterThanOrEqual(seqAfterTurn1)
    expect(Number(recovered?.seqAfterTurn3)).toBeGreaterThan(Number(recovered?.seqAfterResume))
    expect(recovered?.sideEffectsAfterRestart).toBe(1)
    expect(recovered?.approvalResurrected).toBe(false)

    writeRedactedTraceFixture(version, 'p0-e-lifecycle', [...boot1Events, ...boot2Events])
  }, 60_000)
})
