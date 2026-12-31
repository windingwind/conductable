/**
 * PROV-01 real-model smoke driver for `scripts/smoke.mjs dsh` (R01, R03, R05; audit M16).
 *
 * Drives the unmodified pinned DSH CLI in a disposable isolated `DSH_HOME` under `artifacts/tmp/`
 * using the logged-in DeepSeek account (read-only copy of `.credentials.yaml`, deleted in `finally`,
 * never modifying `~/.dsh`). Covers create/discover/observed read-only, real model send + history,
 * live turn interrupt (`command.settled` -> `failed`/`aborted`), native approval round trip with
 * argument-bound `actionDigest`, detach + cold history + resume with real recall, and dispose
 * ownership. Returns `NOT_VERIFIED` when no logged-in DSH account credentials are available.
 */
import { execFileSync, spawn } from 'node:child_process'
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
import { appendFileSync } from 'node:fs'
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

export function apply(ctx) {
  const tracePath = process.env.CONDUCTABLE_SMOKE_TRACE
  if (!tracePath) return

  const runRealSmoke = async () => {
    let externalHandle = null
    let disposeTool = null
    let disposePre = null
    try {
      let models = []
      for (let i = 0; i < 40; i++) {
        models = await ctx.llm.listModels(${JSON.stringify(LLM_PROVIDER)})
        if (models.length > 0) break
        await new Promise((r) => setTimeout(r, 250))
      }
      const chosen = models.find((m) => m.id === 'deepseek-flash') ?? models[0]
      if (!chosen) {
        record(tracePath, 'probe/not-verified', { reason: 'No models available for ${LLM_PROVIDER}' })
        return
      }
      record(tracePath, 'prov-01/model-selected', {
        provider: ${JSON.stringify(LLM_PROVIDER)},
        modelId: chosen.id,
        modelName: chosen.name ?? chosen.id,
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

      // 2. Real model send + recall seed
      const send1 = await provider.execute(ref, {
        kind: 'send',
        requestId: 'real-send-1',
        content: 'Remember the exact token CONDUCTABLE-SMOKE-77 and reply with only: ACK_77',
      })
      const settled1 = await waitForSettled(events, 'real-send-1', 45_000)
      const hist1 = await provider.history(ref)
      const lastAssistant1 = [...hist1.items].reverse().find((e) => e.role === 'assistant')
      record(tracePath, 'prov-01/real-send', {
        status: send1.status,
        settledOutcome: settled1.outcome,
        hasAssistantReply: Boolean(lastAssistant1 && lastAssistant1.content.trim().length > 0),
        repliedAck: Boolean(lastAssistant1 && lastAssistant1.content.includes('ACK_77')),
      })

      // 3. Real model interrupt during active turn
      const liveAgent = ctx.agents.get(ref.nativeId)
      const preIntSeq = liveAgent.session.seq
      const sendInt = await provider.execute(ref, {
        kind: 'send',
        requestId: 'real-send-interrupt',
        content: 'Write a detailed 500-word essay about prime numbers from 1 to 200, listing each prime on its own line with a full sentence.',
      })
      for (let i = 0; i < 100; i++) {
        const started = liveAgent.session.snapshotEvents().some((e) => e.seq > preIntSeq && e.type === 'turn/start')
        if (started && liveAgent.status === 'running') break
        await new Promise((r) => setTimeout(r, 25))
      }
      await new Promise((r) => setTimeout(r, 200))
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
      for (let i = 0; i < 200; i++) {
        const snap = await provider.snapshot(ref)
        if (snap.pendingRequests.length > 0) { pendingReq = snap.pendingRequests[0]; break }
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

      // 5. Detach + cold history + resume + real recall turn
      const detachRes = await provider.execute(ref, { kind: 'detach', requestId: 'real-detach-1' })
      const coldSnap = await provider.snapshot(ref)
      const coldHist = await provider.history(ref)
      const resumeRes = await provider.execute(ref, { kind: 'resume', requestId: 'real-resume-1' })
      const resumedSnap = await provider.snapshot(ref)
      await provider.execute(ref, {
        kind: 'send',
        requestId: 'real-send-recall',
        content: 'What exact token starting with CONDUCTABLE-SMOKE- did I ask you to remember earlier? Reply with only the token.',
      })
      const settledRecall = await waitForSettled(events, 'real-send-recall', 45_000)
      const histAfter = await provider.history(ref)
      const lastRecall = [...histAfter.items].reverse().find((e) => e.role === 'assistant')
      record(tracePath, 'prov-01/real-resume-recall', {
        detachStatus: detachRes.status,
        coldLifecycle: coldSnap.lifecycle,
        coldHistoryCount: coldHist.items.length,
        resumeStatus: resumeRes.status,
        nativeIdPreserved: resumedSnap.ref.nativeId === ref.nativeId,
        recallSettledOutcome: settledRecall.outcome,
        recalledToken: Boolean(lastRecall && lastRecall.content.includes('CONDUCTABLE-SMOKE-77')),
      })

      // 6. Dispose ownership isolation
      unsub()
      await provider.dispose()
      record(tracePath, 'prov-01/dispose-ownership', {
        managedDisposed: !ctx.agents.get(ref.nativeId),
        externalStillAlive: Boolean(ctx.agents.get(externalHandle.agent.id)),
      })

      record(tracePath, 'probe/done', { ok: true })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('ACCOUNT_SIGN_IN_REQUIRED') || msg.includes('Sign in to DeepSeek')) {
        record(tracePath, 'probe/not-verified', { reason: 'DeepSeek account sign-in required or expired' })
      } else {
        record(tracePath, 'probe/error', { ok: false, message: msg })
      }
    } finally {
      if (externalHandle) await externalHandle.dispose().catch(() => {})
      if (disposePre) disposePre()
      if (disposeTool) disposeTool()
    }
  }

  ctx.effect(() => {
    const timer = setTimeout(() => { void runRealSmoke() }, 250)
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

function evaluateTrace(events) {
  const createObs = events.find((e) => e.event === 'prov-01/create-observed')
  const send = events.find((e) => e.event === 'prov-01/real-send')
  const interrupt = events.find((e) => e.event === 'prov-01/real-interrupt')
  const approval = events.find((e) => e.event === 'prov-01/real-approval')
  const resume = events.find((e) => e.event === 'prov-01/real-resume-recall')
  const dispose = events.find((e) => e.event === 'prov-01/dispose-ownership')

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
    realResumeAndRecall:
      resume?.detachStatus === 'accepted' &&
      resume?.coldLifecycle === 'cold' &&
      Number(resume?.coldHistoryCount) >= 2 &&
      resume?.resumeStatus === 'accepted' &&
      resume?.nativeIdPreserved === true &&
      resume?.recallSettledOutcome === 'completed' &&
      resume?.recalledToken === true,
    disposeOwnership:
      dispose?.managedDisposed === true && dispose?.externalStillAlive === true,
  }
  const allPassed = Object.values(checks).every(Boolean)
  return { checks, allPassed }
}

/** Runs PROV-01 against the pinned DSH CLI and real logged-in DeepSeek model in an isolated `DSH_HOME`. */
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
  let child = null
  try {
    copyFileSync(credSource, join(homeDir, '.credentials.yaml'))
    chmodSync(join(homeDir, '.credentials.yaml'), 0o600)

    const driverDir = writeRealSmokePlugin(homeDir, dshVersion)
    const tracePath = join(homeDir, 'trace.jsonl')
    const env = { ...buildSafeEnv(homeDir), CONDUCTABLE_SMOKE_TRACE: tracePath }

    execFileSync(cli, ['plugin', '--profile', 'web', 'add', PROVIDER_DSH_DIR, driverDir], {
      env,
      stdio: 'pipe',
    })

    child = spawn(cli, ['--profile', 'web', '--no-open', '--port', '0'], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const events = await waitForTerminalTrace(tracePath, 150_000)
    child.kill('SIGINT')
    await new Promise((r) => {
      const t = setTimeout(() => {
        child?.kill('SIGKILL')
        r()
      }, 10_000)
      child?.once('exit', () => {
        clearTimeout(t)
        r()
      })
    })
    child = null

    const savedTrace = writeSanitizedTrace(dshVersion, events)
    const notVerified = events.find((e) => e.event === 'probe/not-verified')
    if (notVerified) {
      return {
        status: 'NOT_VERIFIED',
        versions: { dsh: dshVersion, llmProvider: LLM_PROVIDER, node: process.version },
        trace: [savedTrace],
        notes: String(notVerified.reason ?? 'Logged-in DSH account unavailable for real model run.'),
      }
    }

    const modelSel = events.find((e) => e.event === 'prov-01/model-selected')
    const probeError = events.find((e) => e.event === 'probe/error')
    const { checks, allPassed } = evaluateTrace(events)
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
          realResumeAndRecall: true,
          disposeOwnership: true,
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
      notes: 'Real-model PROV-01 run via logged-in DSH account in disposable isolated DSH_HOME under artifacts/tmp/; ~/.dsh never modified.',
    }
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
    }
    rmSync(homeDir, { recursive: true, force: true })
  }
}
