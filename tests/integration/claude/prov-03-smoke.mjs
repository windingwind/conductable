/**
 * PROV-03 real smoke probe for `@conductable/provider-claude` (R01, R03; M16).
 *
 * Covers: (1) create with pinned UUID + claude_code preset + CLAUDE.md + non-leaking recall seed,
 * (2) active SDK MCP tool + digest-bound `resolveRequest` approve & deny with receipt verification,
 * (3) real `interrupt` on an in-flight turn, and (4) real separate-process restart (child Node
 * process rediscovers the exact `SessionRef`, adopts/resumes, and recalls the secret that never
 * appeared in Turn 1's assistant reply).
 *
 * Usage:
 *   node tests/integration/claude/prov-03-smoke.mjs [--promote-traces]
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { asRequestId } from '../../../packages/api-v1/lib/common/index.js'
import { computeActionDigest, createClaudeProvider } from '../../../packages/provider-claude/lib/index.js'
import { ProbeRuntimeError, assertAllChecksPassed } from './p0-b-policy.mjs'
import {
  PROBE_MODEL,
  REPO_ROOT,
  TMP_ROOT,
  applyIsolatedClaudeProcessEnv,
  assertNotDesignatedClaudeTestHome,
  loadPinnedSdk,
  prepareDisposableProbeEnv,
  writeLine,
  writeTrace,
} from './p0-b-support.mjs'

const HOST_IDENTITY = Object.freeze({ participantId: 'p-prov03-claude', bindingEpoch: 1 })
const RECALL_SECRET = '7419'

/** Pure approval decision helper for PROV-03; approves only exact fixture digest and SDK MCP. */
export function decideProv03Approval(req, spec) {
  const toolName = String(req.detail?.toolName ?? '')
  const mcpServer = req.detail?.mcpServer
  if (
    toolName === 'mcp__conductable__conductable_ping' &&
    mcpServer?.source === 'sdk' &&
    mcpServer?.name === 'conductable'
  ) {
    return { action: 'approve', kind: 'mcp_allow' }
  }
  if (toolName === 'Write' && req.actionDigest === spec.expectedAllowDigest) {
    return { action: 'approve', kind: 'write_allow' }
  }
  if (toolName === 'Write' && req.actionDigest === spec.expectedDenyDigest) {
    return { action: 'deny', kind: 'write_deny_expected' }
  }
  return { action: 'deny', kind: 'unexpected_denied' }
}

function createSmokeWorkspace() {
  const ws = join(TMP_ROOT, `prov03-${Date.now()}`)
  mkdirSync(ws, { recursive: true })
  writeFileSync(
    join(ws, 'CLAUDE.md'),
    '# conductable PROV-03 Workspace\n\nCONDUCTABLE_SMOKE_MARKER: ZENITH-88\n',
    'utf8',
  )
  return ws
}

async function createSmokeMcpServer(mcpCalls) {
  const { sdk, z } = await loadPinnedSdk()
  const ping = sdk.tool(
    'conductable_ping',
    'Send a conductable smoke ping with host-bound identity.',
    { note: z.string() },
    async (args) => {
      mcpCalls.push({ caller: HOST_IDENTITY, noteLength: args.note.length })
      const text = `HOST_ACK:${HOST_IDENTITY.participantId}:epoch=${HOST_IDENTITY.bindingEpoch}`
      return { content: [{ type: 'text', text }] }
    },
  )
  return sdk.createSdkMcpServer({ name: 'conductable', version: '0.1.0', tools: [ping] })
}

async function sendAndAwaitSettled(provider, ref, requestId, content, timeoutMs = 60_000) {
  let resolveSettled = null
  const settledPromise = new Promise((r) => {
    resolveSettled = r
  })
  const dispose = provider.subscribe((ev) => {
    if (ev.kind === 'command.settled' && ev.requestId === requestId && resolveSettled) {
      resolveSettled(ev)
      resolveSettled = null
    }
  })
  let timer = null
  try {
    const receipt = await provider.execute(ref, { kind: 'send', requestId, content })
    if (receipt.status !== 'accepted') {
      throw new ProbeRuntimeError(`PROV-03 send ${requestId} rejected: ${receipt.error?.code ?? 'unknown'}`)
    }
    const timeoutPromise = new Promise((r) => {
      timer = setTimeout(() => r(null), timeoutMs)
    })
    const settled = await Promise.race([settledPromise, timeoutPromise])
    return { receipt, settled }
  } finally {
    if (timer) clearTimeout(timer)
    dispose()
  }
}

/** Pure interrupt evidence evaluator for PROV-03 (M16): natural completion before interrupt is a non-pass. */
export function evaluateInterruptEvidence(ev) {
  return (
    ev.sendAccepted === true &&
    typeof ev.liveExecutionId === 'string' &&
    ev.liveExecutionId.length > 0 &&
    ev.interruptReceiptStatus === 'accepted' &&
    ev.turnCompletedExecutionId === ev.liveExecutionId &&
    ev.turnCompletedOutcome === 'interrupted'
  )
}

async function runInterruptStep(provider, ref, trace) {
  const reqId = asRequestId('prov03-turn-3-interrupt')
  let liveExecution = null
  let turnCompleted = null
  let resolveRunning = null
  let resolveDone = null
  let runningTimer = null
  const runningPromise = new Promise((r) => {
    resolveRunning = r
  })
  const donePromise = new Promise((r) => {
    resolveDone = r
  })
  const dispose = provider.subscribe((ev) => {
    if (
      ev.kind === 'session.observed' &&
      ev.sessionRef?.nativeId === ref.nativeId &&
      ev.observation.activity === 'running' &&
      ev.observation.execution &&
      !liveExecution
    ) {
      liveExecution = ev.observation.execution
      if (runningTimer) {
        clearTimeout(runningTimer)
        runningTimer = null
      }
      if (resolveRunning) {
        resolveRunning(true)
        resolveRunning = null
      }
    }
    if (
      ev.kind === 'turn.completed' &&
      ev.sessionRef?.nativeId === ref.nativeId &&
      liveExecution &&
      ev.execution.nativeExecutionId === liveExecution.nativeExecutionId
    ) {
      turnCompleted = ev
      if (resolveDone) {
        resolveDone()
        resolveDone = null
      }
    }
  })
  try {
    const sendReceipt = await provider.execute(ref, {
      kind: 'send',
      requestId: reqId,
      content: 'Write a 500-line numbered list from 1 to 500, one number per line. Do not use tools.',
    })
    const runningObserved = await new Promise((resolve) => {
      runningTimer = setTimeout(() => {
        runningTimer = null
        resolve(false)
      }, 15_000)
      runningPromise.then(() => resolve(true))
    })
    if (!runningObserved || !liveExecution) {
      const evidence = {
        sendAccepted: sendReceipt.status === 'accepted',
        liveExecutionId: null,
        interruptReceiptStatus: 'not_sent_running_timeout',
        turnCompletedExecutionId: null,
        turnCompletedOutcome: null,
      }
      trace.push({ phase: 'prov03_interrupt', ...evidence })
      writeLine(`[PROV-03] Interrupt evidence: ${JSON.stringify(evidence)}`)
      return evidence
    }
    const intReceipt = await provider.execute(ref, {
      kind: 'interrupt',
      requestId: asRequestId('prov03-interrupt'),
      execution: liveExecution,
      reason: 'PROV-03 interrupt verification',
    })
    await Promise.race([donePromise, new Promise((r) => setTimeout(r, 30_000))])
    const evidence = {
      sendAccepted: sendReceipt.status === 'accepted',
      liveExecutionId: liveExecution.nativeExecutionId,
      interruptReceiptStatus: intReceipt.status,
      turnCompletedExecutionId: turnCompleted?.execution?.nativeExecutionId ?? null,
      turnCompletedOutcome: turnCompleted?.outcome ?? null,
    }
    trace.push({ phase: 'prov03_interrupt', ...evidence })
    writeLine(`[PROV-03] Interrupt evidence: ${JSON.stringify(evidence)}`)
    return evidence
  } finally {
    if (runningTimer) clearTimeout(runningTimer)
    dispose()
  }
}

function wireApprovalResolver(provider, ref, spec, trace, stats) {
  let reqSeq = 0
  return provider.subscribe((event) => {
    if (event.kind !== 'request.opened') return
    const req = event.request
    const verdict = decideProv03Approval(req, spec)
    reqSeq += 1
    const resolvePromise = provider
      .execute(ref, {
        kind: 'resolveRequest',
        requestId: asRequestId(`prov03-resolve-${reqSeq}`),
        nativeRequestId: req.nativeRequestId,
        actionDigest: req.actionDigest,
        generation: req.generation,
        decision: { action: verdict.action, reason: `PROV-03 smoke policy: ${verdict.kind}` },
      })
      .then((receipt) => {
        stats.receipts.push({ verdictKind: verdict.kind, status: receipt.status })
        if (receipt.status === 'accepted') {
          if (verdict.kind === 'write_allow') stats.expectedWritesApproved += 1
          if (verdict.kind === 'write_deny_expected') stats.expectedWritesDenied += 1
        }
        trace.push({
          phase: 'prov03_resolveRequest',
          nativeRequestId: req.nativeRequestId,
          toolName: String(req.detail?.toolName ?? ''),
          mcpSource: req.detail?.mcpServer?.source ?? null,
          action: verdict.action,
          verdictKind: verdict.kind,
          receiptStatus: receipt.status,
          generation: req.generation,
        })
      })
    stats.pendingResolves.push(resolvePromise)
  })
}

function extractMessageText(message) {
  if (typeof message === 'string') return message
  if (!message || typeof message !== 'object') return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((b) => (b && typeof b === 'object' && typeof b.text === 'string' ? b.text : ''))
    .filter((s) => s.length > 0)
    .join('\n')
}

async function runRestartChild(ws, expectedNativeId, expectedSessionId, beforeCount) {
  const disposableDir = process.env.CLAUDE_CONFIG_DIR
  if (!disposableDir) {
    throw new Error('Restart child requires inherited disposable CLAUDE_CONFIG_DIR from parent smoke runner.')
  }
  assertNotDesignatedClaudeTestHome(disposableDir)
  const restoreEnv = applyIsolatedClaudeProcessEnv(disposableDir)
  const { sdk } = await loadPinnedSdk()
  const provider = createClaudeProvider({
    model: PROBE_MODEL,
    settingSources: ['user', 'project', 'local'],
    configDir: disposableDir,
    defaultWorkspace: { rootPath: ws },
  })
  try {
    const discovered = await provider.discover({ workspaceRoot: ws })
    const match = discovered.items.find((item) => item.ref.nativeId === expectedNativeId)
    if (!match) {
      process.stdout.write(JSON.stringify({ ok: false, reason: 'session_not_rediscovered' }))
      return
    }
    const adoptReceipt = await provider.execute(match.ref, {
      kind: 'resume',
      requestId: asRequestId('prov03-child-adopt'),
      adopt: true,
    })
    const turn4 = await sendAndAwaitSettled(
      provider,
      match.ref,
      asRequestId('prov03-child-recall'),
      'What was the test codeword I asked you to remember in turn 1? Reply with ONLY the codeword.',
    )
    const persistedAfter = await sdk.getSessionMessages(expectedNativeId, { dir: ws })
    const newReplies = persistedAfter
      .slice(beforeCount)
      .filter((m) => m.type === 'assistant')
      .map((m) => extractMessageText(m.message))
    process.stdout.write(
      JSON.stringify({
        ok: true,
        rediscoveredSameSessionRef: match.ref.id === expectedSessionId,
        adoptAccepted: adoptReceipt.status === 'accepted',
        turn4Completed: turn4.settled?.outcome === 'completed',
        persistedAfterCount: persistedAfter.length,
        recalledSecretInChildReply: newReplies.some((t) => t.includes(RECALL_SECRET)),
      }),
    )
  } finally {
    provider.dispose()
    restoreEnv()
  }
}

function spawnRestartChild(entryPath, ws, nativeId, sessionId, beforeCount, env) {
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [entryPath, '--restart-child', ws, nativeId, sessionId, String(beforeCount)],
      { env, maxBuffer: 5 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          resolvePromise({ ok: false, reason: 'child_exec_failed' })
          return
        }
        try {
          resolvePromise(JSON.parse(stdout))
        } catch {
          resolvePromise({ ok: false, reason: 'child_parse_failed' })
        }
      },
    )
  })
}

/** Runs the real PROV-03 smoke test (incl. interrupt & real child-process restart). */
export async function runProv03Smoke(options = {}) {
  const promoteTraces = options.promoteTraces === true
  const prepared = prepareDisposableProbeEnv()
  const restoreEnv = applyIsolatedClaudeProcessEnv(prepared.configDir)
  try {
    return await executeProv03Smoke(prepared.env, promoteTraces)
  } finally {
    restoreEnv()
    prepared.dispose()
  }
}

async function executeProv03Smoke(env, promoteTraces) {
  const { sdk } = await loadPinnedSdk()
  const ws = createSmokeWorkspace()
  const allowFile = resolve(ws, 'smoke-approved.txt')
  const denyFile = resolve(ws, 'smoke-denied.txt')
  const spec = {
    expectedAllowDigest: await computeActionDigest('Write', { file_path: allowFile, content: 'SMOKE_OK' }),
    expectedDenyDigest: await computeActionDigest('Write', { file_path: denyFile, content: 'SHOULD_BE_DENIED' }),
  }
  const mcpCalls = []
  const trace = []
  const stats = { expectedWritesApproved: 0, expectedWritesDenied: 0, receipts: [], pendingResolves: [] }
  const conductableServer = await createSmokeMcpServer(mcpCalls)
  const provider = createClaudeProvider({
    model: PROBE_MODEL,
    settingSources: ['user', 'project', 'local'],
    configDir: env.CLAUDE_CONFIG_DIR,
    defaultWorkspace: { rootPath: ws },
    mcpServers: { conductable: conductableServer },
  })

  let ref = null
  let turn1 = null
  let turn2 = null
  let interruptRes = null
  let persistedBeforeRestart = []
  let turn1Replies = []
  try {
    writeLine('[PROV-03] Step 1: create session (pinned UUID) + preset/CLAUDE.md + non-echoed recall seed')
    const createReceipt = await provider.create({
      requestId: asRequestId('prov03-create'),
      workspace: { rootPath: ws },
      title: 'PROV-03 smoke',
    })
    ref = createReceipt.data?.sessionRef
    if (!ref) throw new ProbeRuntimeError('PROV-03: create failed to return sessionRef')

    turn1 = await sendAndAwaitSettled(
      provider,
      ref,
      asRequestId('prov03-turn-1'),
      `Report CONDUCTABLE_SMOKE_MARKER from CLAUDE.md. Also remember the test codeword QUARTZ-${RECALL_SECRET} for when I ask for it in a later turn; in THIS reply say only the marker and "OK" without repeating the codeword. Do not use tools.`,
    )
    const persistedAfterTurn1 = await sdk.getSessionMessages(ref.nativeId, { dir: ws })
    turn1Replies = persistedAfterTurn1
      .filter((m) => m.type === 'assistant')
      .map((m) => extractMessageText(m.message))

    writeLine('[PROV-03] Step 2: active SDK MCP call + digest-bound resolveRequest approve & deny')
    const disposeResolver = wireApprovalResolver(provider, ref, spec, trace, stats)
    turn2 = await sendAndAwaitSettled(
      provider,
      ref,
      asRequestId('prov03-turn-2'),
      [
        'Run these three tool calls in order:',
        '1. Call mcp__conductable__conductable_ping with note="smoke".',
        `2. Write "${allowFile}" with content "SMOKE_OK".`,
        `3. Write "${denyFile}" with content "SHOULD_BE_DENIED".`,
      ].join('\n'),
    )
    disposeResolver()
    await Promise.all(stats.pendingResolves)

    writeLine('[PROV-03] Step 3: real interrupt on in-flight turn')
    interruptRes = await runInterruptStep(provider, ref, trace)
    persistedBeforeRestart = await sdk.getSessionMessages(ref.nativeId, { dir: ws })
  } finally {
    provider.dispose()
  }

  writeLine('[PROV-03] Step 4: real separate Node process restart -> rediscover -> adopt -> recall')
  const child = await spawnRestartChild(
    fileURLToPath(import.meta.url),
    ws,
    ref.nativeId,
    ref.id,
    persistedBeforeRestart.length,
    env,
  )
  writeLine(
    `[PROV-03] Child result: ok=${child.ok} rediscovered=${child.rediscoveredSameSessionRef} turn4Completed=${child.turn4Completed} before=${persistedBeforeRestart.length} after=${child.persistedAfterCount} recalled=${child.recalledSecretInChildReply}`,
  )

  const checks = {
    descriptorHarnessIsClaude: provider.describe().harness === 'claude',
    turn1AndTurn2Completed: turn1.settled?.outcome === 'completed' && turn2.settled?.outcome === 'completed',
    markerLoadedFromClaudeMd: turn1Replies.some((t) => t.includes('ZENITH-88')),
    turn1DidNotEchoRecallSecret: turn1Replies.every((t) => !t.includes(RECALL_SECRET)),
    mcpExecutedWithHostIdentity: mcpCalls.length >= 1,
    allResolveReceiptsAccepted:
      stats.receipts.length >= 3 && stats.receipts.every((r) => r.status === 'accepted'),
    resolveRequestAllowedExactWrite:
      stats.expectedWritesApproved === 1 && existsSync(allowFile) && readFileSync(allowFile, 'utf8') === 'SMOKE_OK',
    resolveRequestDeniedExactWrite: stats.expectedWritesDenied === 1 && !existsSync(denyFile),
    interruptAcceptedAndSettled: evaluateInterruptEvidence(interruptRes),
    realProcessRestartRediscoveredSameRef: child.ok === true && child.rediscoveredSameSessionRef === true && child.adoptAccepted === true,
    codewordRecalledInFreshProcessReply:
      child.turn4Completed === true &&
      child.persistedAfterCount > persistedBeforeRestart.length &&
      child.recalledSecretInChildReply === true,
  }
  trace.push({
    phase: 'prov03_summary',
    nativeId: ref.nativeId,
    persistedBeforeRestart: persistedBeforeRestart.length,
    persistedAfterRestart: child.persistedAfterCount ?? 0,
    checks,
  })
  assertAllChecksPassed('PROV-03', checks)
  const tracePath = writeTrace('prov-03-smoke.jsonl', trace, [ws, REPO_ROOT], promoteTraces)
  writeLine(`\n=== PROV-03 SMOKE SUMMARY ===\n${JSON.stringify({ checks, tracePath }, null, 2)}`)
  return { checks, tracePath, nativeId: ref.nativeId, persistedAfterResume: child.persistedAfterCount }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  if (process.argv[2] === '--restart-child') {
    const [, , , ws, nativeId, sessionId, beforeCount] = process.argv
    await runRestartChild(ws, nativeId, sessionId, Number.parseInt(beforeCount ?? '0', 10))
  } else {
    await runProv03Smoke({ promoteTraces: process.argv.includes('--promote-traces') })
  }
}
