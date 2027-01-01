/**
 * PROV-01 real-model smoke driver for `scripts/smoke.mjs dsh` (R01, R03, R05; audit M16).
 *
 * Drives the unmodified pinned DSH CLI across TWO real OS process boots in a disposable isolated
 * `DSH_HOME` under `artifacts/tmp/` using the logged-in DeepSeek account (read-only copy of
 * `.credentials.yaml`, deleted in `finally`, never modifying `~/.dsh`):
 *   - Boot 1: create/discover/observed read-only, seed a fresh unpredictable codeword, live turn
 *     interrupt (`failed`/`aborted`), native approval round trip with argument-bound `actionDigest`,
 *     detach, and dispose ownership isolation.
 *   - Boot 2 (fresh DSH process in the same isolated `DSH_HOME`): discover cold session, verify
 *     cold history, resume the exact same `nativeId`, and verify the model recalls the fresh
 *     unpredictable codeword without any hint or prefix in the prompt.
 *
 * Returns `NOT_VERIFIED` (exit 3) when no logged-in DSH account credentials are available.
 */
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const TMP_BASE = join(REPO_ROOT, 'artifacts', 'tmp')
const PROVIDER_DSH_DIR = join(REPO_ROOT, 'packages', 'provider-dsh')
const PROVIDER_DSH_ENTRY_URL = pathToFileURL(join(PROVIDER_DSH_DIR, 'lib', 'index.js')).href
const DEFAULT_DSH_APP = '/Applications/DeepSeek Harness.app'
const EXPECTED_DSH_VERSION = process.env.DSH_EXPECTED_VERSION ?? '0.4.1-alpha.1'
const LLM_PROVIDER = 'deepseek-account'

/** Requirement covered by this smoke driver. */
export const requirement = 'R01'

/** Acceptance test ID covered by this smoke driver. */
export const test = 'PROV-01'

/**
 * Verifies that `afterItems` contains a NEW assistant reply after both `beforeCount` and the new
 * recall user message, containing `codeword`. An earlier echo followed by no new assistant reply
 * returns `false`.
 */
export function hasFreshRecallReply(beforeCount, afterItems, codeword) {
  const delta = afterItems.slice(beforeCount)
  const recallUserIdx = delta.findIndex((e) => e.role === 'user')
  if (recallUserIdx < 0) return false
  const target = String(codeword).toUpperCase()
  return delta
    .slice(recallUserIdx + 1)
    .some((e) => e.role === 'assistant' && String(e.content ?? '').toUpperCase().includes(target))
}

function resolveCli() {
  const app = process.env.DSH_APP ?? DEFAULT_DSH_APP
  const candidate = process.env.DSH_CLI ?? join(app, 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh')
  return existsSync(candidate) ? candidate : null
}

function buildSafeEnv(dshHome) {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    DSH_HOME: dshHome,
  }
}

function readIsolatedDshVersion(cli) {
  mkdirSync(TMP_BASE, { recursive: true })
  const tempHome = mkdtempSync(join(TMP_BASE, 'smoke-dsh-ver-'))
  try {
    return execFileSync(cli, ['--version'], {
      encoding: 'utf8',
      env: buildSafeEnv(tempHome),
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } finally {
    rmSync(tempHome, { recursive: true, force: true })
  }
}

function writeRealSmokePlugin(homeDir, dshVersion) {
  const dir = join(homeDir, 'prov-01-real-driver')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'conductable-prov-01-real-driver',
        version: '0.0.0',
        type: 'module',
        main: 'index.js',
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      },
      null,
      2,
    ),
  )
  writeFileSync(
    join(dir, 'cordis.patch.yml'),
    '- insert:\n    - id: conductable-prov-01-real-driver\n      name: conductable-prov-01-real-driver\n',
  )
  const code = `
import { appendFileSync, writeFileSync } from 'node:fs'
import { createCordisDshHostPort, createDshRuntimeProvider } from ${JSON.stringify(PROVIDER_DSH_ENTRY_URL)}

export const name = 'conductable-prov-01-real-driver'
export const inject = ['agents', 'sessions', 'sessionPersistence', 'llm', 'tools', 'approval']

function record(tracePath, event, data = {}) {
  appendFileSync(tracePath, JSON.stringify({ ts: new Date().toISOString(), event, ...data }) + '\\n')
}

async function waitForSettled(events, requestId, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const match = events.find((e) => e.kind === 'command.settled' && e.requestId === requestId)
    if (match) return match
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('Timed out waiting for command.settled: ' + requestId)
}

async function selectModel(ctx) {
  let models = []
  for (let i = 0; i < 40; i++) {
    models = await ctx.llm.listModels(${JSON.stringify(LLM_PROVIDER)})
    if (models.length > 0) break
    await new Promise((r) => setTimeout(r, 250))
  }
  return models.find((m) => m.id === 'deepseek-flash') ?? models[0] ?? null
}

export function apply(ctx) {
  const tracePath = process.env.CONDUCTABLE_SMOKE_TRACE
  const phase = process.env.CONDUCTABLE_SMOKE_PHASE
  const codeword = process.env.CONDUCTABLE_SMOKE_CODEWORD
  if (!tracePath || !phase || !codeword) return

  const runBoot1 = async () => {
    let externalHandle = null
    let disposeTool = null
    let disposePre = null
    try {
      const chosen = await selectModel(ctx)
      if (!chosen) {
        record(tracePath, 'probe/not-verified', { reason: 'No models available for ${LLM_PROVIDER}' })
        return
      }
      record(tracePath, 'prov-01/model-selected', {
        provider: ${JSON.stringify(LLM_PROVIDER)},
        modelId: chosen.id,
        modelName: chosen.name ?? chosen.id,
        boot1Pid: process.pid,
      })

      const executedCodes = []
      disposeTool = ctx.tools.register({
        name: 'conductable_smoke_echo',
        description: 'Echoes the provided code string for approval verification.',
        parameters: {
          type: 'object',
          properties: { code: { type: 'string' } },
          required: ['code'],
        },
        output: {
          schema: { type: 'object', properties: { echoed: { type: 'string' } }, required: ['echoed'] },
          render(_a, v) { return [{ type: 'text', text: JSON.stringify(v) }] },
        },
        async execute(args) {
          executedCodes.push(String(args?.code ?? ''))
          return { echoed: String(args?.code ?? '') }
        },
      })
      disposePre = ctx.on('tools/pre-execute', (exec, next) => {
        if (exec.name === 'conductable_smoke_echo') return { kind: 'ask', reason: 'prov-01 real approval gate' }
        return next()
      }, { prepend: true })

      externalHandle = await ctx.agents.create({
        agentOptions: { provider: ${JSON.stringify(LLM_PROVIDER)}, model: chosen.id },
      })

      const provider = createDshRuntimeProvider(createCordisDshHostPort(ctx), {
        providerInstanceId: 'dsh:prov-01-real',
        runtimeVersion: ${JSON.stringify(dshVersion)},
        defaultLlmProvider: ${JSON.stringify(LLM_PROVIDER)},
        defaultLlmModel: chosen.id,
      })

      const events = []
      const unsub = provider.subscribe((ev) => events.push(ev))

      // 1. Create, discover, observed read-only
      const created = await provider.create({ requestId: 'real-create-1', title: 'PROV-01 real smoke' })
      const ref = created.data.sessionRef
      const discovered = await provider.discover()
      const obsItem = discovered.items.find((i) => i.ref.nativeId === externalHandle.agent.id)
      const obsSend = await provider.execute(obsItem.ref, { kind: 'send', requestId: 'real-obs-send', content: 'denied' })
      record(tracePath, 'prov-01/create-observed', {
        createStatus: created.status,
        discoveredManaged: discovered.items.some((i) => i.ref.id === ref.id && i.ownership === 'managed'),
        observedReadOnlyCode: obsSend.error?.code ?? null,
      })

      // 2. Real model send seeding a fresh unpredictable codeword
      const send1 = await provider.execute(ref, {
        kind: 'send',
        requestId: 'real-send-1',
        content: 'Remember this exact codeword for later: ' + codeword + '. Reply with only: STORED',
      })
      const settled1 = await waitForSettled(events, 'real-send-1', 45_000)
      const hist1 = await provider.history(ref)
      const lastAssistant1 = [...hist1.items].reverse().find((e) => e.role === 'assistant')
      record(tracePath, 'prov-01/real-send', {
        status: send1.status,
        settledOutcome: settled1.outcome,
        hasAssistantReply: Boolean(lastAssistant1 && lastAssistant1.content.trim().length > 0),
        repliedStored: Boolean(lastAssistant1 && lastAssistant1.content.includes('STORED')),
      })

      // 3. Real model interrupt during active turn (event-driven wait for running + turn/start; fail loudly on timeout)
      const liveAgent = ctx.agents.get(ref.nativeId)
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
        if (payload?.agent?.id === ref.nativeId) checkRunningTurn()
      })
      const offProv = provider.subscribe((ev) => {
        if (ev.kind === 'session.observed' && ev.sessionRef.nativeId === ref.nativeId) checkRunningTurn()
        if (ev.kind === 'command.settled' && ev.requestId === 'real-send-interrupt') {
          intSendReadyReject(new Error('Real model turn settled before interrupt could be issued'))
        }
      })
      const intPoll = setInterval(checkRunningTurn, 25)
      const intTimer = setTimeout(() => {
        intSendReadyReject(new Error('Timed out waiting for running turn/start before interrupt'))
      }, 15_000)
      let sendInt
      try {
        sendInt = await provider.execute(ref, {
          kind: 'send',
          requestId: 'real-send-interrupt',
          content: 'Write a detailed 500-word essay about prime numbers from 1 to 200, listing each prime on its own line with a full sentence.',
        })
        checkRunningTurn()
        await intSendRunning
      } finally {
        clearInterval(intPoll)
        clearTimeout(intTimer)
        offStatus()
        offProv()
      }
      const intReceipt = await provider.execute(ref, { kind: 'interrupt', requestId: 'real-int-1' })
      const settledInt = await waitForSettled(events, 'real-send-interrupt', 30_000)
      record(tracePath, 'prov-01/real-interrupt', {
        sendStatus: sendInt.status,
        interruptStatus: intReceipt.status,
        settledOutcome: settledInt.outcome,
        turnEndReason: settledInt.detail?.turnEndReason ?? null,
      })

      // 4. Real model approval round trip (digest covers tool arguments)
      await provider.execute(ref, {
        kind: 'send',
        requestId: 'real-send-appr',
        content: 'You MUST call the tool conductable_smoke_echo with {"code":"APPROVE-42"} right now, then reply DONE_42.',
      })
      let pendingReq = null
      for (let i = 0; i < 450; i++) {
        const snap = await provider.snapshot(ref)
        if (snap.pendingRequests.length > 0) { pendingReq = snap.pendingRequests[0]; break }
        if (events.some((e) => e.kind === 'command.settled' && e.requestId === 'real-send-appr')) break
        await new Promise((r) => setTimeout(r, 100))
      }
      if (!pendingReq) throw new Error('Real model did not trigger gated tool approval within timeout')
      const badDigest = await provider.execute(ref, {
        kind: 'resolveRequest',
        requestId: 'real-appr-bad',
        nativeRequestId: pendingReq.nativeRequestId,
        actionDigest: 'sha256:tampered',
        generation: pendingReq.generation,
        decision: { action: 'approve' },
      })
      const goodApprove = await provider.execute(ref, {
        kind: 'resolveRequest',
        requestId: 'real-appr-good',
        nativeRequestId: pendingReq.nativeRequestId,
        actionDigest: pendingReq.actionDigest,
        generation: pendingReq.generation,
        decision: { action: 'approve', decisionId: 'dec-real-prov01' },
      })
      const settledAppr = await waitForSettled(events, 'real-send-appr', 45_000)
      record(tracePath, 'prov-01/real-approval', {
        hasArgsInDetail: Boolean(pendingReq.detail && typeof pendingReq.detail.arguments === 'object'),
        badDigestCode: badDigest.error?.code ?? null,
        approveStatus: goodApprove.status,
        settledOutcome: settledAppr.outcome,
        toolExecuted: executedCodes.includes('APPROVE-42'),
      })

      // 5. Detach and dispose provider: managed handle disposed, external observed handle stays alive
      const detachRes = await provider.execute(ref, { kind: 'detach', requestId: 'real-detach-1' })
      unsub()
      await provider.dispose()
      record(tracePath, 'prov-01/dispose-ownership', {
        detachStatus: detachRes.status,
        managedDisposed: !ctx.agents.get(ref.nativeId),
        externalStillAlive: Boolean(ctx.agents.get(externalHandle.agent.id)),
      })

      writeFileSync(
        process.env.CONDUCTABLE_SMOKE_STATE,
        JSON.stringify({ nativeId: ref.nativeId, modelId: chosen.id, modelName: chosen.name ?? chosen.id, boot1Pid: process.pid }),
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
      const targetNativeId = process.env.CONDUCTABLE_SMOKE_NATIVE_ID
      const chosen = await selectModel(ctx)
      if (!chosen || !targetNativeId) {
        record(tracePath, 'probe/not-verified', { reason: 'Missing model or boot1 nativeId for boot2 restart check' })
        return
      }
      const provider = createDshRuntimeProvider(createCordisDshHostPort(ctx), {
        providerInstanceId: 'dsh:prov-01-real',
        runtimeVersion: ${JSON.stringify(dshVersion)},
        defaultLlmProvider: ${JSON.stringify(LLM_PROVIDER)},
        defaultLlmModel: chosen.id,
      })
      const events = []
      const unsub = provider.subscribe((ev) => events.push(ev))

      // Discover cold persisted session after full OS process restart
      const discovered = await provider.discover()
      const coldItem = discovered.items.find((i) => i.ref.nativeId === targetNativeId)
      if (!coldItem) throw new Error('Persisted session not found after host restart: ' + targetNativeId)
      const coldHist = await provider.history(coldItem.ref)

      // Resume the exact same nativeId (requires adopt=true after fresh process boot)
      const resumeRes = await provider.execute(coldItem.ref, {
        kind: 'resume',
        requestId: 'real-boot2-resume',
        adopt: true,
      })
      const resumedSnap = await provider.snapshot(coldItem.ref)

      // Capture history boundary BEFORE sending the recall prompt so an earlier echo can never pass.
      const histBeforeRecall = await provider.history(coldItem.ref)
      const beforeRecallCount = histBeforeRecall.items.length

      // Recall prompt does NOT supply any prefix, hint, or part of the unpredictable codeword.
      await provider.execute(coldItem.ref, {
        kind: 'send',
        requestId: 'real-boot2-recall',
        content: 'What codeword did I ask you to remember earlier? Reply with only that codeword.',
      })
      const settledRecall = await waitForSettled(events, 'real-boot2-recall', 45_000)
      const histAfter = await provider.history(coldItem.ref)
      const newEntries = histAfter.items.slice(beforeRecallCount)
      const recallUserIdx = newEntries.findIndex((e) => e.role === 'user')
      const newAssistantAfterRecall =
        recallUserIdx >= 0
          ? newEntries.slice(recallUserIdx + 1).filter((e) => e.role === 'assistant')
          : []
      const recalled = newAssistantAfterRecall.some((e) =>
        e.content.toUpperCase().includes(codeword.toUpperCase()),
      )

      record(tracePath, 'prov-01/real-restart-resume-recall', {
        boot2Pid: process.pid,
        coldLifecycle: coldItem.lifecycle,
        coldHistoryCount: coldHist.items.length,
        beforeRecallCount,
        newAssistantCount: newAssistantAfterRecall.length,
        resumeStatus: resumeRes.status,
        resumedLifecycle: resumedSnap.lifecycle,
        nativeIdPreserved: resumedSnap.ref.nativeId === targetNativeId,
        recallSettledOutcome: settledRecall.outcome,
        recalledFreshCodeword: recalled,
      })

      unsub()
      await provider.dispose()
      record(tracePath, 'probe/done', { ok: true, phase: 'boot2' })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      record(tracePath, 'probe/error', { ok: false, phase: 'boot2', message: msg })
    }
  }

  ctx.effect(() => {
    const timer = setTimeout(() => { void (phase === 'boot1' ? runBoot1() : runBoot2()) }, 250)
    return () => { clearTimeout(timer) }
  })
}
`
  writeFileSync(join(dir, 'index.js'), code)
  return dir
}

async function waitForTerminalTrace(tracePath, timeoutMs = 150_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(tracePath)) {
      const lines = readFileSync(tracePath, 'utf8')
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
      const events = lines.map((line) => JSON.parse(line))
      const done = events.find(
        (e) => e.event === 'probe/done' || e.event === 'probe/error' || e.event === 'probe/not-verified',
      )
      if (done) return events
    }
    await new Promise((r) => setTimeout(r, 200))
  }
  return [{ ts: new Date().toISOString(), event: 'probe/error', ok: false, message: 'Timed out waiting for real smoke trace' }]
}

async function runHostPhase(cli, env, tracePath, timeoutMs = 150_000) {
  const child = spawn(cli, ['--profile', 'web', '--no-open', '--port', '0'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  try {
    const events = await waitForTerminalTrace(tracePath, timeoutMs)
    child.kill('SIGTERM')
    await new Promise((r) => {
      const t = setTimeout(() => {
        child.kill('SIGKILL')
        r()
      }, 10_000)
      child.once('exit', () => {
        clearTimeout(t)
        r()
      })
    })
    return events
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
    }
  }
}

function writeSanitizedTrace(dshVersion, events) {
  const relPath = `artifacts/traces/dsh/${dshVersion}/prov-01-real-smoke.jsonl`
  const absPath = join(REPO_ROOT, relPath)
  mkdirSync(dirname(absPath), { recursive: true })
  const body = events
    .map((e) =>
      JSON.stringify(e)
        .replace(/([?&]token=)[^&"\\]+/g, '$1[REDACTED]')
        .replace(/\/Volumes\/[^"\\]+/g, '<WORKSPACE>'),
    )
    .join('\n')
  writeFileSync(absPath, `${body}\n`, 'utf8')
  return relPath
}

function evaluateTrace(boot1Events, boot2Events) {
  const modelSel = boot1Events.find((e) => e.event === 'prov-01/model-selected')
  const createObs = boot1Events.find((e) => e.event === 'prov-01/create-observed')
  const send = boot1Events.find((e) => e.event === 'prov-01/real-send')
  const interrupt = boot1Events.find((e) => e.event === 'prov-01/real-interrupt')
  const approval = boot1Events.find((e) => e.event === 'prov-01/real-approval')
  const dispose = boot1Events.find((e) => e.event === 'prov-01/dispose-ownership')
  const restart = boot2Events.find((e) => e.event === 'prov-01/real-restart-resume-recall')

  const checks = {
    createAndObservedReadOnly:
      createObs?.createStatus === 'accepted' &&
      createObs?.discoveredManaged === true &&
      createObs?.observedReadOnlyCode === 'FORBIDDEN',
    realSendCompleted:
      send?.status === 'accepted' &&
      send?.settledOutcome === 'completed' &&
      send?.hasAssistantReply === true,
    realInterruptAborted:
      interrupt?.interruptStatus === 'accepted' &&
      interrupt?.settledOutcome === 'failed' &&
      interrupt?.turnEndReason === 'aborted',
    realApprovalRoundTrip:
      approval?.hasArgsInDetail === true &&
      approval?.badDigestCode === 'CONFLICT' &&
      approval?.approveStatus === 'accepted' &&
      approval?.settledOutcome === 'completed' &&
      approval?.toolExecuted === true,
    disposeOwnership:
      dispose?.detachStatus === 'accepted' &&
      dispose?.managedDisposed === true &&
      dispose?.externalStillAlive === true,
    realRestartResumeAndRecall:
      typeof modelSel?.boot1Pid === 'number' &&
      typeof restart?.boot2Pid === 'number' &&
      restart.boot2Pid !== modelSel.boot1Pid &&
      restart?.coldLifecycle === 'cold' &&
      Number(restart?.coldHistoryCount) >= 2 &&
      restart?.resumeStatus === 'accepted' &&
      restart?.resumedLifecycle === 'live' &&
      restart?.nativeIdPreserved === true &&
      Number(restart?.newAssistantCount) >= 1 &&
      restart?.recallSettledOutcome === 'completed' &&
      restart?.recalledFreshCodeword === true,
  }
  const allPassed = Object.values(checks).every(Boolean)
  return { checks, allPassed }
}

/** Runs PROV-01 across two real DSH host boots with a logged-in DeepSeek model in an isolated `DSH_HOME`. */
export async function run() {
  const cli = resolveCli()
  if (!cli) {
    return {
      status: 'BLOCKED',
      notes: 'Pinned DSH CLI not installed on this host (set DSH_CLI or install DeepSeek Harness.app).',
    }
  }
  const dshVersion = readIsolatedDshVersion(cli)
  if (dshVersion !== EXPECTED_DSH_VERSION) {
    return {
      status: 'FAIL',
      expected: { dshVersion: EXPECTED_DSH_VERSION },
      actual: { dshVersion },
      versions: { dsh: dshVersion, expectedDsh: EXPECTED_DSH_VERSION, node: process.version },
      notes: `Refusing to pass smoke on unpinned DSH version "${dshVersion}" (expected "${EXPECTED_DSH_VERSION}").`,
    }
  }
  const credSource = process.env.DSH_CREDENTIALS_FILE ?? join(homedir(), '.dsh', '.credentials.yaml')
  if (!existsSync(credSource)) {
    return {
      status: 'NOT_VERIFIED',
      versions: { dsh: dshVersion, node: process.version },
      notes: 'No logged-in DSH account credentials available for a real-model PROV-01 smoke run.',
    }
  }

  mkdirSync(TMP_BASE, { recursive: true })
  const homeDir = mkdtempSync(join(TMP_BASE, 'smoke-dsh-real-'))
  try {
    copyFileSync(credSource, join(homeDir, '.credentials.yaml'))
    chmodSync(join(homeDir, '.credentials.yaml'), 0o600)

    const driverDir = writeRealSmokePlugin(homeDir, dshVersion)
    const codeword = `CW${randomBytes(4).toString('hex').toUpperCase()}`
    const statePath = join(homeDir, 'boot1-state.json')
    const boot1Trace = join(homeDir, 'boot1-trace.jsonl')
    const boot2Trace = join(homeDir, 'boot2-trace.jsonl')
    const baseEnv = buildSafeEnv(homeDir)

    execFileSync(cli, ['plugin', '--profile', 'web', 'add', PROVIDER_DSH_DIR, driverDir], {
      env: baseEnv,
      stdio: 'pipe',
    })

    const boot1Events = await runHostPhase(cli, {
      ...baseEnv,
      CONDUCTABLE_SMOKE_PHASE: 'boot1',
      CONDUCTABLE_SMOKE_TRACE: boot1Trace,
      CONDUCTABLE_SMOKE_STATE: statePath,
      CONDUCTABLE_SMOKE_CODEWORD: codeword,
    }, boot1Trace)

    const notVerified1 = boot1Events.find((e) => e.event === 'probe/not-verified')
    if (notVerified1) {
      const savedTrace = writeSanitizedTrace(dshVersion, boot1Events)
      return {
        status: 'NOT_VERIFIED',
        versions: { dsh: dshVersion, llmProvider: LLM_PROVIDER, node: process.version },
        trace: [savedTrace],
        notes: String(notVerified1.reason ?? 'Logged-in DSH account unavailable for real model run.'),
      }
    }

    let boot2Events = []
    if (existsSync(statePath)) {
      const boot1State = JSON.parse(readFileSync(statePath, 'utf8'))
      boot2Events = await runHostPhase(cli, {
        ...baseEnv,
        CONDUCTABLE_SMOKE_PHASE: 'boot2',
        CONDUCTABLE_SMOKE_TRACE: boot2Trace,
        CONDUCTABLE_SMOKE_CODEWORD: codeword,
        CONDUCTABLE_SMOKE_NATIVE_ID: String(boot1State.nativeId),
      }, boot2Trace)
    }

    const allEvents = [...boot1Events, ...boot2Events]
    const savedTrace = writeSanitizedTrace(dshVersion, allEvents)
    const modelSel = boot1Events.find((e) => e.event === 'prov-01/model-selected')
    const probeError = allEvents.find((e) => e.event === 'probe/error')
    const { checks, allPassed } = evaluateTrace(boot1Events, boot2Events)
    const ok = !probeError && allPassed

    return {
      status: ok ? 'PASS' : 'FAIL',
      expected: {
        dshVersion: EXPECTED_DSH_VERSION,
        llmProvider: LLM_PROVIDER,
        checks: {
          createAndObservedReadOnly: true,
          realSendCompleted: true,
          realInterruptAborted: true,
          realApprovalRoundTrip: true,
          disposeOwnership: true,
          realRestartResumeAndRecall: true,
        },
      },
      actual: {
        dshVersion,
        llmProvider: LLM_PROVIDER,
        llmModel: modelSel?.modelId ?? null,
        checks,
        ...(probeError ? { error: String(probeError.message ?? 'probe/error') } : {}),
      },
      versions: {
        dsh: dshVersion,
        llmProvider: LLM_PROVIDER,
        llmModel: String(modelSel?.modelId ?? 'unknown'),
        llmModelName: String(modelSel?.modelName ?? 'unknown'),
        node: process.version,
      },
      trace: [savedTrace],
      notes: 'Two-boot real-model PROV-01 run via logged-in DSH account in disposable isolated DSH_HOME under artifacts/tmp/; ~/.dsh never modified.',
    }
  } finally {
    rmSync(homeDir, { recursive: true, force: true })
  }
}
