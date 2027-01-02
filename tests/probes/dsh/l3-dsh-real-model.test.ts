/**
 * L3 real-model DSH probes (R01, PROV-01, directive §9).
 *
 * Drives the unmodified pinned DSH 0.4.1-alpha.1 CLI and logged-in DeepSeek account across TWO
 * real OS process boots in a disposable isolated `DSH_HOME` under `artifacts/tmp/` (read-only
 * copy of `.credentials.yaml`, deleted in `finally`, never modifying `~/.dsh`), verifying:
 *   1. Real-model live turn interrupt (`command.settled` -> `failed`/`aborted`).
 *   2. Real-model native approval round trip with parameter-bound `actionDigest`.
 *   3. Same-process detach + cold history + resume preserving `nativeId`.
 *   4. Real OS host restart with `restoreOwnership` (`managed`, `adopted`, and `reserved` sessions).
 *   5. Non-trivial unpredictable memory recall across the real OS host restart (pre-send history
 *      boundary enforced; zero hints/prefixes in the recall prompt).
 *
 * Missing credentials record `status: 'NOT_VERIFIED'` under `artifacts/evidence/PROV-01/<ts>/`,
 * never `PASS`.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { IsolatedDshHost } from '../../integration/support/index.js'
import {
  createCredentialedIsolatedDshHost,
  recordBootNotVerifiedIfPresent,
  resolveDshL3Environment,
  waitForL3Trace,
  writeL3ProbePlugin,
  type L3TraceEvent,
} from './l3-support.js'
import { writeMissingCredentialsEvidence, writeProbeEvidence } from '../support/index.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const PROVIDER_DSH_DIR = join(REPO_ROOT, 'packages', 'provider-dsh')
const PROVIDER_DSH_ENTRY_URL = pathToFileURL(join(PROVIDER_DSH_DIR, 'lib', 'index.js')).href
const PROBE_COMMAND = 'pnpm test:probes tests/probes/dsh/l3-dsh-real-model.test.ts'
const EXPECTED_DSH_VERSION = process.env['DSH_EXPECTED_VERSION'] ?? '0.4.1-alpha.1'
const LLM_PROVIDER = 'deepseek-account'

const CITIES = ['Reykjavik', 'Valparaiso', 'Samarkand', 'Kanazawa', 'Oaxaca', 'Bergen'] as const

function buildL3DriverPluginCode(dshVersion: string): string {
  return `
import { appendFileSync, writeFileSync } from 'node:fs'
import { computeActionDigest, createCordisDshHostPort, createDshRuntimeProvider } from ${JSON.stringify(PROVIDER_DSH_ENTRY_URL)}

export const name = 'conductable-l3-dsh-probe'
export const inject = ['agents', 'sessions', 'sessionPersistence', 'llm', 'tools', 'approval']

function record(tracePath, event, data = {}) {
  appendFileSync(tracePath, JSON.stringify({ ts: new Date().toISOString(), event, ...data }) + '\\n')
}

async function waitForSettled(events, requestId, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const match = events.find((e) => e.kind === 'command.settled' && e.requestId === requestId)
    if (match) return match
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('Timed out waiting for command.settled: ' + requestId)
}

async function selectRealModel(ctx) {
  let models = []
  for (let i = 0; i < 40; i++) {
    models = await ctx.llm.listModels(${JSON.stringify(LLM_PROVIDER)})
    if (models.length > 0) break
    await new Promise((r) => setTimeout(r, 250))
  }
  return models.find((m) => m.id === 'deepseek-flash') ?? models[0] ?? null
}

export function apply(ctx) {
  const tracePath = process.env.CONDUCTABLE_L3_TRACE
  const phase = process.env.CONDUCTABLE_L3_PHASE
  const codeword = process.env.CONDUCTABLE_L3_CODEWORD
  const city = process.env.CONDUCTABLE_L3_CITY
  if (!tracePath || !phase || !codeword || !city) return

  const runBoot1 = async () => {
    let externalHandle = null
    let disposeTool = null
    let disposePre = null
    try {
      const chosen = await selectRealModel(ctx)
      if (!chosen) {
        record(tracePath, 'probe/not-verified', { reason: 'No models available for ${LLM_PROVIDER}' })
        return
      }
      record(tracePath, 'l3/model-selected', {
        provider: ${JSON.stringify(LLM_PROVIDER)},
        modelId: chosen.id,
        modelName: chosen.name ?? chosen.id,
        boot1Pid: process.pid,
      })

      const executedCalls = []
      disposeTool = ctx.tools.register({
        name: 'conductable_l3_echo',
        description: 'Echoes code and tag for L3 parameter-bound approval verification.',
        parameters: {
          type: 'object',
          properties: {
            code: { type: 'string' },
            tag: { type: 'string' },
          },
          required: ['code', 'tag'],
        },
        output: {
          schema: {
            type: 'object',
            properties: { code: { type: 'string' }, tag: { type: 'string' } },
            required: ['code', 'tag'],
          },
          render(_a, v) { return [{ type: 'text', text: JSON.stringify(v) }] },
        },
        async execute(args) {
          const entry = { code: String(args?.code ?? ''), tag: String(args?.tag ?? '') }
          executedCalls.push(entry)
          return entry
        },
      })
      disposePre = ctx.on('tools/pre-execute', (exec, next) => {
        if (exec.name === 'conductable_l3_echo') return { kind: 'ask', reason: 'l3 parameter-bound gate' }
        return next()
      }, { prepend: true })

      // Create an external native DSH session to test adoption + post-restart restoreOwnership('adopted').
      externalHandle = await ctx.agents.create({
        agentOptions: { provider: ${JSON.stringify(LLM_PROVIDER)}, model: chosen.id },
      })
      await ctx.parallel('session/flush', externalHandle.agent.session)

      const provider = createDshRuntimeProvider(createCordisDshHostPort(ctx), {
        providerInstanceId: 'dsh:l3-probe',
        runtimeVersion: ${JSON.stringify(dshVersion)},
        defaultLlmProvider: ${JSON.stringify(LLM_PROVIDER)},
        defaultLlmModel: chosen.id,
      })
      const events = []
      const unsub = provider.subscribe((ev) => events.push(ev))

      // 1. Create managed session and seed fresh unpredictable multi-part fact (codeword + city).
      const created = await provider.create({ requestId: 'l3-create-1', title: 'L3 DSH probe' })
      const managedRef = created.data.sessionRef
      const sendSeed = await provider.execute(managedRef, {
        kind: 'send',
        requestId: 'l3-seed-1',
        content: 'Memorize two facts for later: codeword is ' + codeword + ' and city is ' + city + '. Reply with only: MEMORIZED',
      })
      const settledSeed = await waitForSettled(events, 'l3-seed-1', 60_000)
      record(tracePath, 'l3/seed-memory', {
        createStatus: created.status,
        nativeState: created.data?.nativeState ?? null,
        sendStatus: sendSeed.status,
        settledOutcome: settledSeed.outcome,
      })

      // 2. Real-model live turn interrupt -> command.settled(failed, aborted).
      // Event-driven wait for running + turn/start (fails loudly on timeout; no fixed sleep).
      const liveAgent = ctx.agents.get(managedRef.nativeId)
      const preIntSeq = liveAgent.session.seq
      let intSendReadyResolve
      let intSendReadyReject
      const intSendRunning = new Promise((res, rej) => {
        intSendReadyResolve = res
        intSendReadyReject = rej
      })
      const checkRunningTurn = () => {
        const started = liveAgent.session.snapshotEvents().some((e) => e.seq > preIntSeq && e.type === 'turn/start')
        if (started && liveAgent.status === 'running') intSendReadyResolve()
      }
      const offStatus = ctx.on('agent/status', (payload) => {
        if (payload?.agent?.id === managedRef.nativeId) checkRunningTurn()
      })
      const offProv = provider.subscribe((ev) => {
        if (ev.kind === 'session.observed' && ev.sessionRef.nativeId === managedRef.nativeId) checkRunningTurn()
        if (ev.kind === 'command.settled' && ev.requestId === 'l3-interrupt-send') {
          intSendReadyReject(new Error('Real model turn settled before interrupt could be issued'))
        }
      })
      const intPoll = setInterval(checkRunningTurn, 25)
      const intTimer = setTimeout(() => {
        intSendReadyReject(new Error('Timed out waiting for running turn/start before interrupt'))
      }, 15_000)
      let sendInt
      try {
        sendInt = await provider.execute(managedRef, {
          kind: 'send',
          requestId: 'l3-interrupt-send',
          content: 'Write a 600-word essay listing every prime number from 1 to 200 with a full paragraph for each.',
        })
        checkRunningTurn()
        await intSendRunning
      } finally {
        clearInterval(intPoll)
        clearTimeout(intTimer)
        offStatus()
        offProv()
      }
      const intReceipt = await provider.execute(managedRef, { kind: 'interrupt', requestId: 'l3-interrupt-cmd' })
      const settledInt = await waitForSettled(events, 'l3-interrupt-send', 30_000)
      const postIntSnap = await provider.snapshot(managedRef)
      record(tracePath, 'l3/interrupt', {
        sendStatus: sendInt.status,
        interruptStatus: intReceipt.status,
        settledOutcome: settledInt.outcome,
        turnEndReason: settledInt.detail?.turnEndReason ?? null,
        postInterruptActivity: postIntSnap.activity,
        postInterruptLifecycle: postIntSnap.lifecycle,
        postInterruptPendingCount: postIntSnap.pendingRequests.length,
      })

      // 2b. Detach and resume immediately after interrupt, preserving nativeId and history.
      const detach1 = await provider.execute(managedRef, { kind: 'detach', requestId: 'l3-detach-1' })
      const coldSnap = await provider.snapshot(managedRef)
      const coldHist = await provider.history(managedRef)
      const resume1 = await provider.execute(managedRef, { kind: 'resume', requestId: 'l3-resume-1' })
      const resumedSnap = await provider.snapshot(managedRef)
      record(tracePath, 'l3/detach-resume', {
        detachStatus: detach1.status,
        coldLifecycle: coldSnap.lifecycle,
        coldHistoryCount: coldHist.items.length,
        resumeStatus: resume1.status,
        resumedLifecycle: resumedSnap.lifecycle,
        resumedOwnership: resumedSnap.ownership,
        nativeIdPreserved: resumedSnap.ref.nativeId === managedRef.nativeId,
      })

      // 3. Real-model native approval round trip with parameter-bound actionDigest on the resumed session.
      await provider.execute(managedRef, {
        kind: 'send',
        requestId: 'l3-appr-send',
        content: 'You MUST call conductable_l3_echo with {"code":"L3-BIND-91","tag":"alpha"} now, then reply DONE_L3.',
      })
      let pendingReq = null
      for (let i = 0; i < 450; i++) {
        const snap = await provider.snapshot(managedRef)
        if (snap.pendingRequests.length > 0) { pendingReq = snap.pendingRequests[0]; break }
        if (events.some((e) => e.kind === 'command.settled' && e.requestId === 'l3-appr-send')) break
        await new Promise((r) => setTimeout(r, 100))
      }
      if (!pendingReq) throw new Error('Real model did not trigger conductable_l3_echo approval')
      const detailArgs = pendingReq.detail?.arguments ?? null
      const expectedDetail = {
        toolName: 'conductable_l3_echo',
        ...(pendingReq.detail?.callId !== undefined ? { callId: pendingReq.detail.callId } : {}),
        arguments: { code: 'L3-BIND-91', tag: 'alpha' },
        ...(pendingReq.detail?.reason !== undefined ? { reason: pendingReq.detail.reason } : {}),
      }
      const expectedCanonicalDigest = await computeActionDigest('approval', expectedDetail)
      const mutatedTagDigest = await computeActionDigest('approval', {
        ...expectedDetail,
        arguments: { code: 'L3-BIND-91', tag: 'beta' },
      })
      const badDigest = await provider.execute(managedRef, {
        kind: 'resolveRequest',
        requestId: 'l3-appr-bad',
        nativeRequestId: pendingReq.nativeRequestId,
        actionDigest: mutatedTagDigest,
        generation: pendingReq.generation,
        decision: { action: 'approve' },
      })
      const callsBeforeApprove = executedCalls.length
      const goodApprove = await provider.execute(managedRef, {
        kind: 'resolveRequest',
        requestId: 'l3-appr-good',
        nativeRequestId: pendingReq.nativeRequestId,
        actionDigest: pendingReq.actionDigest,
        generation: pendingReq.generation,
        decision: { action: 'approve', decisionId: 'dec-l3-bind-91' },
      })
      const settledAppr = await waitForSettled(events, 'l3-appr-send', 60_000)
      record(tracePath, 'l3/approval-param-binding', {
        argsBoundInDetail: detailArgs?.code === 'L3-BIND-91' && detailArgs?.tag === 'alpha',
        digestMatchesCanonicalDetail: pendingReq.actionDigest === expectedCanonicalDigest,
        mutatedTagDigestDiffers: mutatedTagDigest !== pendingReq.actionDigest,
        badDigestCode: badDigest.error?.code ?? null,
        zeroCallsBeforeApprove: callsBeforeApprove === 0,
        approveStatus: goodApprove.status,
        settledOutcome: settledAppr.outcome,
        toolExecutedWithParams: executedCalls.some((c) => c.code === 'L3-BIND-91' && c.tag === 'alpha'),
      })

      // Adopt the external live session in Boot 1 so Boot 2 can test restoreOwnership('adopted').
      const disc = await provider.discover()
      const extItem = disc.items.find((i) => i.ref.nativeId === externalHandle.agent.id)
      const adoptRes = await provider.execute(extItem.ref, { kind: 'resume', requestId: 'l3-adopt-ext', adopt: true })
      const adoptedSnap = await provider.snapshot(extItem.ref)
      record(tracePath, 'l3/adopt-external', {
        adoptStatus: adoptRes.status,
        ownership: adoptedSnap.ownership,
      })

      // Flush and dispose cleanly before OS process restart.
      await provider.execute(managedRef, { kind: 'detach', requestId: 'l3-detach-pre-restart' })
      unsub()
      await provider.dispose()
      await externalHandle.dispose()
      externalHandle = null

      writeFileSync(
        process.env.CONDUCTABLE_L3_STATE,
        JSON.stringify({
          managedNativeId: managedRef.nativeId,
          adoptedNativeId: extItem.ref.nativeId,
          modelId: chosen.id,
          modelName: chosen.name ?? chosen.id,
          boot1Pid: process.pid,
          staleApproval: {
            nativeRequestId: pendingReq.nativeRequestId,
            actionDigest: pendingReq.actionDigest,
            generation: pendingReq.generation,
          },
        }),
      )
      record(tracePath, 'probe/done', { ok: true, phase: 'boot1' })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('ACCOUNT_SIGN_IN_REQUIRED') || msg.includes('Sign in to DeepSeek')) {
        record(tracePath, 'probe/not-verified', { reason: 'DeepSeek account sign-in required or expired' })
      } else {
        record(tracePath, 'probe/error', { ok: false, phase: 'boot1', message: msg })
      }
    } finally {
      if (externalHandle) await externalHandle.dispose().catch(() => {})
      if (disposePre) disposePre()
      if (disposeTool) disposeTool()
    }
  }

  const runBoot2 = async () => {
    try {
      const managedNativeId = process.env.CONDUCTABLE_L3_MANAGED_ID
      const adoptedNativeId = process.env.CONDUCTABLE_L3_ADOPTED_ID
      const reservedNativeId = process.env.CONDUCTABLE_L3_RESERVED_ID
      if (!managedNativeId || !adoptedNativeId || !reservedNativeId) {
        record(tracePath, 'probe/error', { ok: false, phase: 'boot2', message: 'Missing boot1 session IDs for boot2' })
        return
      }
      const chosen = await selectRealModel(ctx)
      if (!chosen) {
        record(tracePath, 'probe/not-verified', { phase: 'boot2', reason: 'No models available for ${LLM_PROVIDER} during boot2' })
        return
      }

      const provider = createDshRuntimeProvider(createCordisDshHostPort(ctx), {
        providerInstanceId: 'dsh:l3-probe',
        runtimeVersion: ${JSON.stringify(dshVersion)},
        defaultLlmProvider: ${JSON.stringify(LLM_PROVIDER)},
        defaultLlmModel: chosen.id,
      })
      const events = []
      const unsub = provider.subscribe((ev) => events.push(ev))

      // 5. Restore persisted managed, adopted, and reserved ownership after OS process restart.
      await provider.restoreOwnership([
        { nativeId: managedNativeId, ownership: 'managed', nativeState: 'created' },
        { nativeId: adoptedNativeId, ownership: 'adopted', nativeState: 'created' },
        { nativeId: reservedNativeId, ownership: 'managed', nativeState: 'reserved' },
      ])

      const discovered = await provider.discover()
      const managedObs = discovered.items.find((i) => i.ref.nativeId === managedNativeId)
      const adoptedObs = discovered.items.find((i) => i.ref.nativeId === adoptedNativeId)
      const reservedObs = discovered.items.find((i) => i.ref.nativeId === reservedNativeId)
      if (!managedObs || !adoptedObs || !reservedObs) {
        throw new Error('Missing restored sessions in discover() after restart')
      }

      // Plain resume (without adopt=true) must succeed for restored managed, adopted, and reserved sessions.
      const resManaged = await provider.execute(managedObs.ref, { kind: 'resume', requestId: 'l3-b2-res-m' })
      const snapManaged = await provider.snapshot(managedObs.ref)
      const resAdopted = await provider.execute(adoptedObs.ref, { kind: 'resume', requestId: 'l3-b2-res-a' })
      const snapAdopted = await provider.snapshot(adoptedObs.ref)
      const resReserved = await provider.execute(reservedObs.ref, { kind: 'resume', requestId: 'l3-b2-res-r' })
      const snapReserved = await provider.snapshot(reservedObs.ref)

      // Prove the materialized reserved session can run a real turn under its pre-allocated nativeId.
      await provider.execute(reservedObs.ref, {
        kind: 'send',
        requestId: 'l3-b2-reserved-send',
        content: 'Reply with only: RESERVED_OK',
      })
      const settledReserved = await waitForSettled(events, 'l3-b2-reserved-send', 60_000)

      record(tracePath, 'l3/restart-restore-ownership', {
        boot2Pid: process.pid,
        managedColdOwnership: managedObs.ownership,
        adoptedColdOwnership: adoptedObs.ownership,
        reservedColdOwnership: reservedObs.ownership,
        reservedColdState: reservedObs.nativeState,
        managedResumeStatus: resManaged.status,
        managedLiveOwnership: snapManaged.ownership,
        adoptedResumeStatus: resAdopted.status,
        adoptedLiveOwnership: snapAdopted.ownership,
        reservedResumeStatus: resReserved.status,
        reservedLiveState: snapReserved.nativeState,
        reservedNativeIdPreserved: snapReserved.ref.nativeId === reservedNativeId,
        reservedTurnOutcome: settledReserved.outcome,
      })

      // 5b. Refuse a stale pre-restart approval decision after reboot.
      const staleRaw = process.env.CONDUCTABLE_L3_STALE_APPROVAL
      const staleApproval = staleRaw ? JSON.parse(staleRaw) : null
      let staleRestartCode = null
      if (staleApproval) {
        const staleRes = await provider.execute(managedObs.ref, {
          kind: 'resolveRequest',
          requestId: 'l3-b2-stale-appr',
          nativeRequestId: staleApproval.nativeRequestId,
          actionDigest: staleApproval.actionDigest,
          generation: staleApproval.generation,
          decision: { action: 'approve', decisionId: 'dec-stale-replay' },
        })
        staleRestartCode = staleRes.status === 'rejected' ? (staleRes.error?.code ?? null) : staleRes.status
      }

      // 6. Non-trivial memory recall across OS restart with strict pre-send history boundary.
      const histBefore = await provider.history(managedObs.ref)
      const beforeRecallCount = histBefore.items.length
      await provider.execute(managedObs.ref, {
        kind: 'send',
        requestId: 'l3-b2-recall',
        content: 'What codeword and city did I ask you to memorize earlier? Reply with only those two values.',
      })
      const settledRecall = await waitForSettled(events, 'l3-b2-recall', 60_000)
      const histAfter = await provider.history(managedObs.ref)
      const delta = histAfter.items.slice(beforeRecallCount)
      const recallUserIdx = delta.findIndex((e) => e.role === 'user')
      const newAssistants = recallUserIdx >= 0 ? delta.slice(recallUserIdx + 1).filter((e) => e.role === 'assistant') : []
      const recalledCodeword = newAssistants.some((e) => e.content.toUpperCase().includes(codeword.toUpperCase()))
      const recalledCity = newAssistants.some((e) => e.content.toLowerCase().includes(city.toLowerCase()))

      record(tracePath, 'l3/restart-memory-recall', {
        staleRestartCode,
        beforeRecallCount,
        newAssistantCount: newAssistants.length,
        recallSettledOutcome: settledRecall.outcome,
        recalledCodeword,
        recalledCity,
      })

      unsub()
      await provider.dispose()
      record(tracePath, 'probe/done', { ok: true, phase: 'boot2' })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('ACCOUNT_SIGN_IN_REQUIRED') || msg.includes('Sign in to DeepSeek')) {
        record(tracePath, 'probe/not-verified', { phase: 'boot2', reason: 'DeepSeek account sign-in required or expired during boot2' })
      } else {
        record(tracePath, 'probe/error', { ok: false, phase: 'boot2', message: msg })
      }
    }
  }

  ctx.effect(() => {
    const timer = setTimeout(() => { void (phase === 'boot1' ? runBoot1() : runBoot2()) }, 250)
    return () => { clearTimeout(timer) }
  })
}
`
}

describe('L3 DSH real-model probes (R01, PROV-01, directive §9)', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
  })

  it('records NOT_VERIFIED (never PASS) when logged-in DSH credentials are absent', () => {
    const env = resolveDshL3Environment('/nonexistent/dsh-credentials-missing.yaml')
    expect(env.credentialsPath).toBeNull()

    const tmpRoot = join(REPO_ROOT, 'artifacts', 'tmp')
    mkdirSync(tmpRoot, { recursive: true })
    const tempEvidenceRoot = mkdtempSync(join(tmpRoot, 'l3-missing-cred-evidence-'))
    try {
      const { manifestPath } = writeMissingCredentialsEvidence({
        requirement: 'R01',
        testId: 'PROV-01',
        command: PROBE_COMMAND,
        versions: {
          dsh: env.dshVersion ?? 'unavailable',
          node: process.version,
        },
        expected: { realModelProbe: 'requires logged-in DSH account credentials' },
        reason: 'Missing DSH account credentials file',
        notes: 'Missing DSH account credentials; L3 probe honestly records NOT_VERIFIED (directive §9).',
        caseSlug: 'dsh-l3-missing-creds',
        rootDir: tempEvidenceRoot,
      })
      const written = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        status: string
        mode: string
        credentialsPresent: boolean
      }
      expect(written.status).toBe('NOT_VERIFIED')
      expect(written.mode).toBe('real')
      expect(written.credentialsPresent).toBe(false)
    } finally {
      rmSync(tempEvidenceRoot, { recursive: true, force: true })
    }
  })

  it('records NOT_VERIFIED with credentialsPresent=false when Boot 1 succeeds but Boot 2 reports account/model unavailable', () => {
    const tmpRoot = join(REPO_ROOT, 'artifacts', 'tmp')
    mkdirSync(tmpRoot, { recursive: true })
    const tempEvidenceRoot = mkdtempSync(join(tmpRoot, 'l3-boot2-unavail-evidence-'))
    try {
      const boot1Events: L3TraceEvent[] = [
        { ts: new Date().toISOString(), event: 'l3/model-selected', modelId: 'deepseek-flash' },
        { ts: new Date().toISOString(), event: 'probe/done', ok: true, phase: 'boot1' },
      ]
      const boot2Events: L3TraceEvent[] = [
        {
          ts: new Date().toISOString(),
          event: 'probe/not-verified',
          phase: 'boot2',
          reason: 'No models available for deepseek-account during boot2',
        },
      ]
      const recorded = recordBootNotVerifiedIfPresent({
        bootEvents: boot2Events,
        trace: [...boot1Events, ...boot2Events],
        phase: 'boot2',
        dshVersion: EXPECTED_DSH_VERSION,
        expectedDshVersion: EXPECTED_DSH_VERSION,
        llmProvider: LLM_PROVIDER,
        command: PROBE_COMMAND,
        rootDir: tempEvidenceRoot,
      })
      expect(recorded).not.toBeNull()
      if (!recorded) throw new Error('expected NOT_VERIFIED evidence for boot2 unavailability')
      const written = JSON.parse(readFileSync(recorded.manifestPath, 'utf8')) as {
        status: string
        mode: string
        credentialsPresent: boolean
        actual: { phase: string; reason: string }
        traceCount: number
      }
      expect(written.status).toBe('NOT_VERIFIED')
      expect(written.mode).toBe('real')
      expect(written.credentialsPresent).toBe(false)
      expect(written.actual.phase).toBe('boot2')
      expect(written.actual.reason).toContain('No models available')
      expect(written.traceCount).toBe(3)
    } finally {
      rmSync(tempEvidenceRoot, { recursive: true, force: true })
    }
  })

  it('verifies interrupt, post-interrupt resume, parameter-bound and stale approval refusal, real restart restoreOwnership (managed/adopted/reserved), and non-trivial memory on real DeepSeek model', async (testCtx) => {
    const env = resolveDshL3Environment()
    if (!env.cliPath || !env.dshVersion) {
      const { manifestPath } = writeProbeEvidence({
        requirement: 'R01',
        testId: 'PROV-01',
        status: 'BLOCKED',
        mode: 'real',
        command: PROBE_COMMAND,
        credentialsPresent: false,
        versions: { node: process.version },
        expected: { dshVersion: EXPECTED_DSH_VERSION },
        actual: { dshInstalled: false },
        caseSlug: 'dsh-l3-cli-missing',
        notes: 'Pinned DSH CLI not installed on this host.',
      })
      const written = JSON.parse(readFileSync(manifestPath, 'utf8')) as { status: string }
      expect(written.status).toBe('BLOCKED')
      testCtx.skip('Pinned DSH CLI not installed; cannot pass live L3 gate')
      return
    }
    expect(env.dshVersion).toBe(EXPECTED_DSH_VERSION)

    if (!env.credentialsPath) {
      const { manifestPath } = writeMissingCredentialsEvidence({
        requirement: 'R01',
        testId: 'PROV-01',
        command: PROBE_COMMAND,
        versions: { dsh: env.dshVersion, node: process.version },
        expected: { dshVersion: EXPECTED_DSH_VERSION, llmProvider: LLM_PROVIDER },
        reason: 'No logged-in DSH account credentials found',
        caseSlug: 'dsh-l3-missing-creds',
        notes: 'No logged-in DSH account credentials found; recording NOT_VERIFIED (never PASS).',
      })
      const written = JSON.parse(readFileSync(manifestPath, 'utf8')) as { status: string }
      expect(written.status).toBe('NOT_VERIFIED')
      testCtx.skip('No logged-in DSH account credentials; cannot pass live L3 gate')
      return
    }

    const host = await createCredentialedIsolatedDshHost(env.credentialsPath, 'l3-dsh-real')
    hosts.push(host)

    const driverDir = writeL3ProbePlugin(host.homeDir, {
      dirName: 'l3-dsh-probe',
      pkgName: 'conductable-l3-dsh-probe',
      id: 'conductable-l3-dsh-probe',
      code: buildL3DriverPluginCode(env.dshVersion),
    })
    await host.pluginAdd([PROVIDER_DSH_DIR, driverDir])

    const codeword = `CW${randomBytes(4).toString('hex').toUpperCase()}`
    const city = CITIES[(randomBytes(1)[0] ?? 0) % CITIES.length] ?? 'Reykjavik'
    const reservedNativeId = randomUUID()
    const statePath = join(host.homeDir, 'boot1-state.json')
    const boot1TracePath = join(host.homeDir, 'boot1-trace.jsonl')
    const boot2TracePath = join(host.homeDir, 'boot2-trace.jsonl')

    // Boot 1: seed memory, interrupt, parameter-bound approval, detach/resume, adopt external.
    const boot1 = await host.boot({
      extraEnv: {
        CONDUCTABLE_L3_PHASE: 'boot1',
        CONDUCTABLE_L3_TRACE: boot1TracePath,
        CONDUCTABLE_L3_STATE: statePath,
        CONDUCTABLE_L3_CODEWORD: codeword,
        CONDUCTABLE_L3_CITY: city,
      },
    })
    const boot1Events = await waitForL3Trace(boot1TracePath, 180_000)
    await boot1.shutdown()

    const boot1NotVerified = recordBootNotVerifiedIfPresent({
      bootEvents: boot1Events,
      trace: boot1Events,
      phase: 'boot1',
      dshVersion: env.dshVersion,
      expectedDshVersion: EXPECTED_DSH_VERSION,
      llmProvider: LLM_PROVIDER,
      command: PROBE_COMMAND,
    })
    if (boot1NotVerified) {
      const written = JSON.parse(readFileSync(boot1NotVerified.manifestPath, 'utf8')) as {
        status: string
        credentialsPresent: boolean
      }
      expect(written.status).toBe('NOT_VERIFIED')
      expect(written.credentialsPresent).toBe(false)
      testCtx.skip('Logged-in DeepSeek account unavailable during Boot 1 L3 probe; cannot pass live L3 gate')
      return
    }

    expect(boot1Events.find((e) => e.event === 'probe/error')).toBeUndefined()
    expect(existsSync(statePath)).toBe(true)
    const boot1State = JSON.parse(readFileSync(statePath, 'utf8')) as {
      managedNativeId: string
      adoptedNativeId: string
      modelId: string
      modelName: string
      boot1Pid: number
      staleApproval: { nativeRequestId: string; actionDigest: string; generation: number }
    }

    // Boot 2: fresh OS process in the same isolated DSH_HOME -> restoreOwnership + stale refusal + memory recall.
    const boot2 = await host.boot({
      extraEnv: {
        CONDUCTABLE_L3_PHASE: 'boot2',
        CONDUCTABLE_L3_TRACE: boot2TracePath,
        CONDUCTABLE_L3_CODEWORD: codeword,
        CONDUCTABLE_L3_CITY: city,
        CONDUCTABLE_L3_MANAGED_ID: boot1State.managedNativeId,
        CONDUCTABLE_L3_ADOPTED_ID: boot1State.adoptedNativeId,
        CONDUCTABLE_L3_RESERVED_ID: reservedNativeId,
        CONDUCTABLE_L3_STALE_APPROVAL: JSON.stringify(boot1State.staleApproval),
      },
    })
    const boot2Events = await waitForL3Trace(boot2TracePath, 150_000)
    await boot2.shutdown()

    const allEvents: L3TraceEvent[] = [...boot1Events, ...boot2Events]

    const boot2NotVerified = recordBootNotVerifiedIfPresent({
      bootEvents: boot2Events,
      trace: allEvents,
      phase: 'boot2',
      dshVersion: env.dshVersion,
      expectedDshVersion: EXPECTED_DSH_VERSION,
      llmProvider: LLM_PROVIDER,
      command: PROBE_COMMAND,
    })
    if (boot2NotVerified) {
      const written = JSON.parse(readFileSync(boot2NotVerified.manifestPath, 'utf8')) as {
        status: string
        credentialsPresent: boolean
      }
      expect(written.status).toBe('NOT_VERIFIED')
      expect(written.credentialsPresent).toBe(false)
      testCtx.skip('Logged-in DeepSeek account unavailable during Boot 2 L3 probe; cannot pass live L3 gate')
      return
    }

    const interrupt = boot1Events.find((e) => e.event === 'l3/interrupt')
    const approval = boot1Events.find((e) => e.event === 'l3/approval-param-binding')
    const detachResume = boot1Events.find((e) => e.event === 'l3/detach-resume')
    const restoreOwn = boot2Events.find((e) => e.event === 'l3/restart-restore-ownership')
    const memory = boot2Events.find((e) => e.event === 'l3/restart-memory-recall')

    const checks = {
      interrupt:
        interrupt?.['interruptStatus'] === 'accepted' &&
        interrupt?.['settledOutcome'] === 'failed' &&
        interrupt?.['turnEndReason'] === 'aborted' &&
        interrupt?.['postInterruptActivity'] === 'idle' &&
        interrupt?.['postInterruptLifecycle'] === 'live' &&
        interrupt?.['postInterruptPendingCount'] === 0,
      approvalParamBinding:
        approval?.['argsBoundInDetail'] === true &&
        approval?.['digestMatchesCanonicalDetail'] === true &&
        approval?.['mutatedTagDigestDiffers'] === true &&
        approval?.['badDigestCode'] === 'CONFLICT' &&
        approval?.['zeroCallsBeforeApprove'] === true &&
        approval?.['approveStatus'] === 'accepted' &&
        approval?.['settledOutcome'] === 'completed' &&
        approval?.['toolExecutedWithParams'] === true &&
        memory?.['staleRestartCode'] === 'EXPIRED',
      detachResume:
        detachResume?.['detachStatus'] === 'accepted' &&
        detachResume?.['coldLifecycle'] === 'cold' &&
        Number(detachResume?.['coldHistoryCount']) >= 2 &&
        detachResume?.['resumeStatus'] === 'accepted' &&
        detachResume?.['nativeIdPreserved'] === true,
      restartRestoreOwnership:
        typeof restoreOwn?.['boot2Pid'] === 'number' &&
        restoreOwn['boot2Pid'] !== boot1State.boot1Pid &&
        restoreOwn?.['managedColdOwnership'] === 'managed' &&
        restoreOwn?.['adoptedColdOwnership'] === 'adopted' &&
        restoreOwn?.['reservedColdOwnership'] === 'managed' &&
        restoreOwn?.['reservedColdState'] === 'reserved' &&
        restoreOwn?.['managedResumeStatus'] === 'accepted' &&
        restoreOwn?.['managedLiveOwnership'] === 'managed' &&
        restoreOwn?.['adoptedResumeStatus'] === 'accepted' &&
        restoreOwn?.['adoptedLiveOwnership'] === 'adopted' &&
        restoreOwn?.['reservedResumeStatus'] === 'accepted' &&
        restoreOwn?.['reservedLiveState'] === 'created' &&
        restoreOwn?.['reservedNativeIdPreserved'] === true &&
        restoreOwn?.['reservedTurnOutcome'] === 'completed' &&
        Number(memory?.['beforeRecallCount']) >= 4,
      nonTrivialMemory:
        Number(memory?.['newAssistantCount']) >= 1 &&
        memory?.['recallSettledOutcome'] === 'completed' &&
        memory?.['recalledCodeword'] === true &&
        memory?.['recalledCity'] === true,
    }
    const allPassed =
      !allEvents.some((e) => e.event === 'probe/error') && Object.values(checks).every(Boolean)

    const evidence = writeProbeEvidence({
      requirement: 'R01',
      testId: 'PROV-01',
      status: allPassed ? 'PASS' : 'FAIL',
      mode: 'real',
      command: PROBE_COMMAND,
      credentialsPresent: true,
      models: [{ provider: LLM_PROVIDER, modelId: boot1State.modelId, kind: 'real' }],
      versions: {
        dsh: env.dshVersion,
        llmProvider: LLM_PROVIDER,
        llmModel: boot1State.modelId,
        llmModelName: boot1State.modelName,
        node: process.version,
      },
      expected: {
        dshVersion: EXPECTED_DSH_VERSION,
        llmProvider: LLM_PROVIDER,
        checks: {
          interrupt: true,
          approvalParamBinding: true,
          detachResume: true,
          restartRestoreOwnership: true,
          nonTrivialMemory: true,
        },
      },
      actual: {
        dshVersion: env.dshVersion,
        llmModel: boot1State.modelId,
        boot1Pid: boot1State.boot1Pid,
        boot2Pid: restoreOwn?.['boot2Pid'] ?? null,
        checks,
      },
      trace: allEvents,
      caseSlug: 'dsh-l3-real-model',
      notes: 'L3 two-boot real-model DSH probe in disposable isolated DSH_HOME under artifacts/tmp/; ~/.dsh never modified.',
    })
    expect(existsSync(evidence.manifestPath)).toBe(true)
    expect(evidence.tracePath && existsSync(evidence.tracePath)).toBe(true)

    expect(boot2Events.find((e) => e.event === 'probe/error')).toBeUndefined()
    expect(checks).toEqual({
      interrupt: true,
      approvalParamBinding: true,
      detachResume: true,
      restartRestoreOwnership: true,
      nonTrivialMemory: true,
    })
  }, 300_000)
})
