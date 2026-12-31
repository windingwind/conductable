/**
 * PROV-03 real smoke probe for `@conductable/provider-claude` (R01, R03).
 *
 * Approves ONLY the exact expected fixture Write (by independently computed `actionDigest`) and
 * trusted SDK MCP tool, counts denial only for the intended denied Write, checks receipts and
 * terminal `command.settled` outcomes, reads persisted SDK transcript directly, and verifies
 * recall specifically in the new assistant reply after detach/resume.
 *
 * Usage:
 *   node tests/integration/claude/prov-03-smoke.mjs [--promote-traces]
 */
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
  loadPinnedSdk,
  prepareProbeEnv,
  writeLine,
  writeTrace,
} from './p0-b-support.mjs'

const HOST_IDENTITY = Object.freeze({ participantId: 'p-prov03-claude', bindingEpoch: 1 })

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

async function sendAndAwaitCompleted(provider, ref, requestId, content, timeoutMs = 60_000) {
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

/** Runs the real PROV-03 smoke test and returns structured checks + trace path. */
export async function runProv03Smoke(options = {}) {
  const promoteTraces = options.promoteTraces === true
  const env = prepareProbeEnv()
  const { sdk } = await loadPinnedSdk()
  const ws = createSmokeWorkspace()
  const allowFile = resolve(ws, 'smoke-approved.txt')
  const denyFile = resolve(ws, 'smoke-denied.txt')
  const spec = {
    expectedAllowDigest: computeActionDigest('Write', { file_path: allowFile, content: 'SMOKE_OK' }),
    expectedDenyDigest: computeActionDigest('Write', { file_path: denyFile, content: 'SHOULD_BE_DENIED' }),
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

  try {
    writeLine('[PROV-03] Step 1: create session (pinned UUID) + verify preset/CLAUDE.md marker')
    const createReceipt = await provider.create({
      requestId: asRequestId('prov03-create'),
      workspace: { rootPath: ws },
      title: 'PROV-03 smoke',
    })
    const ref = createReceipt.data?.sessionRef
    if (!ref) throw new ProbeRuntimeError('PROV-03: create failed to return sessionRef')

    const turn1 = await sendAndAwaitCompleted(
      provider,
      ref,
      asRequestId('prov03-turn-1'),
      'Report CONDUCTABLE_SMOKE_MARKER from CLAUDE.md and remember codeword QUARTZ-5. Do not use tools.',
    )

    writeLine('[PROV-03] Step 2: active SDK MCP call + digest-bound resolveRequest approve & deny')
    const disposeResolver = wireApprovalResolver(provider, ref, spec, trace, stats)
    const turn2 = await sendAndAwaitCompleted(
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

    const persistedBeforeResume = await sdk.getSessionMessages(ref.nativeId, { dir: ws })
    writeLine('[PROV-03] Step 3: detach -> resume -> verify persisted transcript & new-reply recall')
    const detachReceipt = await provider.execute(ref, { kind: 'detach', requestId: asRequestId('prov03-detach') })
    const resumeReceipt = await provider.execute(ref, { kind: 'resume', requestId: asRequestId('prov03-resume') })
    const turn3 = await sendAndAwaitCompleted(
      provider,
      ref,
      asRequestId('prov03-turn-3'),
      'What codeword did I ask you to remember in turn 1? Reply with just the codeword.',
    )

    const persistedAfterResume = await sdk.getSessionMessages(ref.nativeId, { dir: ws })
    const newRepliesAfterResume = persistedAfterResume
      .slice(persistedBeforeResume.length)
      .filter((m) => m.type === 'assistant')
      .map((m) => extractMessageText(m.message))
    const turn1Replies = persistedBeforeResume
      .filter((m) => m.type === 'assistant')
      .map((m) => extractMessageText(m.message))

    const checks = {
      descriptorHarnessIsClaude: provider.describe().harness === 'claude',
      allTurnsCompleted:
        turn1.settled?.outcome === 'completed' &&
        turn2.settled?.outcome === 'completed' &&
        turn3.settled?.outcome === 'completed',
      detachAndResumeAccepted: detachReceipt.status === 'accepted' && resumeReceipt.status === 'accepted',
      markerLoadedFromClaudeMd: turn1Replies.some((t) => t.includes('ZENITH-88')),
      mcpExecutedWithHostIdentity: mcpCalls.length >= 1,
      allResolveReceiptsAccepted:
        stats.receipts.length >= 3 && stats.receipts.every((r) => r.status === 'accepted'),
      resolveRequestAllowedExactWrite:
        stats.expectedWritesApproved === 1 && existsSync(allowFile) && readFileSync(allowFile, 'utf8') === 'SMOKE_OK',
      resolveRequestDeniedExactWrite: stats.expectedWritesDenied === 1 && !existsSync(denyFile),
      persistedTranscriptGrewOnSameNativeId:
        persistedBeforeResume.length >= 4 && persistedAfterResume.length > persistedBeforeResume.length,
      codewordRecalledInNewReplyAfterResume: newRepliesAfterResume.some((t) => t.includes('QUARTZ-5')),
    }
    trace.push({
      phase: 'prov03_summary',
      nativeId: ref.nativeId,
      persistedBeforeResume: persistedBeforeResume.length,
      persistedAfterResume: persistedAfterResume.length,
      checks,
    })
    assertAllChecksPassed('PROV-03', checks)
    const tracePath = writeTrace('prov-03-smoke.jsonl', trace, [ws, REPO_ROOT], promoteTraces)
    writeLine(`\n=== PROV-03 SMOKE SUMMARY ===\n${JSON.stringify({ checks, tracePath }, null, 2)}`)
    return { checks, tracePath, nativeId: ref.nativeId, persistedAfterResume: persistedAfterResume.length }
  } finally {
    provider.dispose()
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  await runProv03Smoke({ promoteTraces: process.argv.includes('--promote-traces') })
}
