/**
 * Live real-model MSG-03 ring runner (DSH <-> Codex <-> Claude via `@conductable/agent-tools`
 * without conductor relay, R03 / ADR-0006).
 *
 * Orchestrates real provider sessions in isolated test homes (never `~/.dsh`, `~/.codex`, or
 * `~/.claude`) and verifies every hop against the real `@conductable/messaging` SQLite ledger:
 * - Full 3-harness mode exercises BOTH forward (`DSH -> Codex -> Claude -> DSH`) and reverse
 *   (`DSH -> Claude -> Codex -> DSH`) rings with a linked `conductable_reply` for every direct
 *   send (12 hops total), capturing distinct `accepted -> delivered -> processed` transitions.
 * - Partial mode (DSH + Claude isolated homes ready, Codex unauthenticated) exercises live
 *   `DSH -> Claude` send + linked `Claude -> DSH` reply with `accepted -> delivered -> processed`
 *   and records overall `NOT_VERIFIED` with the exact Codex blocker.
 * - Injected/scripted test factories ALWAYS write `mode: 'deterministic'` and `kind: 'scripted'`
 *   (never `mode: 'real'` or `kind: 'real'`).
 * - Any missing hop, unlinked reply, or missing state transition records `status: 'FAIL'`.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asRequestId } from '../../../packages/api-v1/src/common/index.js'
import type { InboxEntryV1 } from '../../../packages/api-v1/src/messaging/index.js'
import {
  asProviderInstanceId,
  type ResolvedToolAttachmentV1,
  type RuntimeEventV1,
  type SessionRef,
} from '../../../packages/api-v1/src/session/index.js'
import { DEFAULT_PERSONAL_SCOPE_ID } from '../../../packages/organization/src/index.js'
import { createClaudeProvider } from '../../../packages/provider-claude/src/index.js'
import {
  CodexRuntimeProvider,
  spawnCodexAppServer,
} from '../../../packages/provider-codex/src/index.js'
import {
  applyIsolatedClaudeProcessEnv,
  assertNotDesignatedClaudeTestHome,
  cloneClaudeAuthToDisposableConfigDir,
} from '../../integration/claude/p0-b-support.mjs'
import {
  writeMissingCredentialsEvidence,
  writeProbeEvidence,
  type ModelIdentity,
  type WrittenProbeEvidence,
} from '../support/index.js'
import { createRealDshLiveSession } from './dsh-live-session.js'
import { createRingEnvironment, type RingEnvironment } from './ring-orchestrator.js'
import {
  findAmbientClaudeOverrideVars,
  type RingHopRecord,
  type RingPreflightReport,
} from './ring-preflight.js'

/** One live harness session able to execute prompts with conductable tools attached. */
export interface LiveHarnessSession {
  readonly harness: 'dsh' | 'codex' | 'claude'
  readonly nativeId: string
  readonly modelId: string
  runPrompt(prompt: string, requestId: string): Promise<void>
  dispose(): Promise<void>
}

/** Factory creating a session for a ready harness; injectable for deterministic tests. */
export type LiveSessionFactory = (params: {
  readonly harness: 'dsh' | 'codex' | 'claude'
  readonly env: RingEnvironment
  readonly homeDir: string
  readonly attachment: ResolvedToolAttachmentV1 | null
}) => Promise<LiveHarnessSession>

/** Result of executing `runLiveMsg03Ring`. */
export interface LiveMsg03Result {
  readonly status: 'PASS' | 'NOT_VERIFIED' | 'FAIL'
  readonly executedHarnesses: readonly ('dsh' | 'codex' | 'claude')[]
  readonly harnessStatus: Readonly<Record<'dsh' | 'codex' | 'claude', 'PASS' | 'NOT_VERIFIED' | 'FAIL'>>
  readonly conductorTurns: 0
  readonly models: readonly ModelIdentity[]
  readonly verifiedHops: readonly RingHopRecord[]
  readonly evidence: WrittenProbeEvidence
}

const DEFAULT_CLAUDE_MODEL = 'claude-haiku-4-5-20251001'
const ALLOWED_RING_TOOLS = new Set([
  'conductable_send',
  'conductable_reply',
  'conductable_inbox',
  'conductable_ack',
])
const REQUIRED_STATES: readonly ('accepted' | 'delivered' | 'processed')[] = [
  'accepted',
  'delivered',
  'processed',
]

/**
 * Checks whether a `request.opened` detail targets one of the four `conductable_*` ring tools
 * strictly on the attached conductable MCP server (`serverName`). Denies missing or foreign
 * server provenance so tools on unrelated MCP servers are never auto-approved.
 */
export function isAllowedRingToolRequest(
  harness: 'codex' | 'claude',
  expectedServerName: string,
  detail: Readonly<Record<string, unknown>> | undefined,
): boolean {
  const server = expectedServerName.trim()
  if (!server || !detail) return false
  const rawTool = typeof detail['toolName'] === 'string' ? detail['toolName'].trim() : ''
  if (!rawTool) return false

  if (harness === 'codex') {
    const reqServer = typeof detail['serverName'] === 'string' ? detail['serverName'].trim() : ''
    return reqServer === server && ALLOWED_RING_TOOLS.has(rawTool)
  }

  // Claude Code qualifies MCP tools as `mcp__<serverName>__<toolName>`.
  const prefix = `mcp__${server}__`
  if (!rawTool.startsWith(prefix)) return false
  return ALLOWED_RING_TOOLS.has(rawTool.slice(prefix.length))
}

function installConductableToolApprover(
  provider: {
    subscribe(cb: (ev: RuntimeEventV1) => void): () => void
    execute(
      ref: SessionRef,
      command: {
        readonly kind: 'resolveRequest'
        readonly requestId: ReturnType<typeof asRequestId>
        readonly nativeRequestId: string
        readonly actionDigest: string
        readonly generation: number
        readonly decision: { readonly action: 'approve' | 'deny'; readonly reason: string }
      },
    ): Promise<unknown>
  },
  harness: 'codex' | 'claude',
  expectedServerName: string,
): () => void {
  let seq = 0
  return provider.subscribe((ev) => {
    if (ev.kind !== 'request.opened') return
    const req = ev.request
    const toolName = String(req.detail?.['toolName'] ?? '')
    const allowed = isAllowedRingToolRequest(harness, expectedServerName, req.detail)
    seq += 1
    const reqId = asRequestId(`ring-${harness}-resolve-${seq}`)
    void provider
      .execute(req.sessionRef, {
        kind: 'resolveRequest',
        requestId: reqId,
        nativeRequestId: req.nativeRequestId,
        actionDigest: req.actionDigest,
        generation: req.generation,
        decision: allowed
          ? { action: 'approve', reason: `Approved conductable ring tool ${toolName} on ${expectedServerName}` }
          : { action: 'deny', reason: `Denied non-ring or foreign-server tool ${toolName || 'unknown'}` },
      })
      .catch(() => {
        // Provider may have already disposed or settled this request.
      })
  })
}

function waitForSettledEvent(
  subscribe: (cb: (ev: RuntimeEventV1) => void) => () => void,
  match: (ev: RuntimeEventV1) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<RuntimeEventV1> {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      dispose()
      rejectPromise(new Error(`Timed out after ${timeoutMs}ms waiting for live harness turn (${label})`))
    }, timeoutMs)
    const dispose = subscribe((ev) => {
      if (!match(ev)) return
      clearTimeout(timer)
      dispose()
      resolvePromise(ev)
    })
  })
}

function findNewEntry(
  env: RingEnvironment,
  from: 'dsh' | 'codex' | 'claude',
  to: 'dsh' | 'codex' | 'claude',
  seenDeliveryIds: ReadonlySet<string>,
  expectedReplyTo: string | null,
): InboxEntryV1 | null {
  const entries = env.listInboxFor(`p_${to}`)
  return (
    entries.find((entry) => {
      if (seenDeliveryIds.has(entry.delivery.id)) return false
      if (entry.message.from !== `p_${from}`) return false
      if ((entry.message.replyTo ?? null) !== expectedReplyTo) return false
      return true
    }) ?? null
  )
}

function hasFullLifecycle(hop: RingHopRecord | null): hop is RingHopRecord {
  if (!hop) return false
  return (
    hop.observedStates.length === REQUIRED_STATES.length &&
    REQUIRED_STATES.every((s, idx) => hop.observedStates[idx] === s)
  )
}

/** Creates a live Claude Code session pinned to a disposable mode-0700 clone of `homeDir` (never `homeDir` itself or `~/.claude`). */
export async function createRealClaudeLiveSession(params: {
  readonly homeDir: string
  readonly attachment: ResolvedToolAttachmentV1
}): Promise<LiveHarnessSession> {
  const disposable = cloneClaudeAuthToDisposableConfigDir(params.homeDir)
  let restoreEnv: (() => void) | null = null
  let workspace: string | null = null
  let provider: ReturnType<typeof createClaudeProvider> | null = null
  let disposeApprover: (() => void) | null = null

  const cleanupAll = () => {
    try {
      disposeApprover?.()
    } finally {
      try {
        provider?.dispose()
      } finally {
        try {
          restoreEnv?.()
        } finally {
          try {
            disposable.dispose()
          } finally {
            if (workspace) rmSync(workspace, { recursive: true, force: true })
          }
        }
      }
    }
  }

  try {
    assertNotDesignatedClaudeTestHome(disposable.configDir)
    restoreEnv = applyIsolatedClaudeProcessEnv(disposable.configDir)
    workspace = mkdtempSync(join(tmpdir(), 'conductable-ring-claude-'))
    provider = createClaudeProvider({
      configDir: disposable.configDir,
      defaultWorkspace: { rootPath: workspace },
      model: DEFAULT_CLAUDE_MODEL,
      settingSources: ['user', 'project'],
      permissionMode: 'default',
    })
    const created = await provider.create(
      { requestId: asRequestId('ring-claude-create'), workspace: { rootPath: workspace } },
      { toolAttachment: params.attachment },
    )
    const ref: SessionRef | undefined = created.data?.sessionRef
    if (!ref) {
      throw new Error(`Claude live create failed: ${created.error?.code ?? 'UNKNOWN'}`)
    }

    const activeProvider = provider
    disposeApprover = installConductableToolApprover(
      activeProvider,
      'claude',
      params.attachment.launch.serverName,
    )

    return {
      harness: 'claude',
      nativeId: ref.nativeId,
      modelId: DEFAULT_CLAUDE_MODEL,
      async runPrompt(prompt: string, requestId: string): Promise<void> {
        const reqId = asRequestId(requestId)
        const settled = waitForSettledEvent(
          (cb) => activeProvider.subscribe(cb),
          (ev) => ev.kind === 'command.settled' && ev.requestId === reqId,
          `claude:${requestId}`,
        )
        const receipt = await activeProvider.execute(
          ref,
          { kind: 'send', requestId: reqId, content: prompt },
          { toolAttachment: params.attachment },
        )
        if (receipt.status !== 'accepted') {
          throw new Error(`Claude send rejected: ${receipt.error?.code ?? 'UNKNOWN'}`)
        }
        await settled
      },
      async dispose(): Promise<void> {
        cleanupAll()
      },
    }
  } catch (err) {
    cleanupAll()
    throw err
  }
}

/** Creates a live Codex session pinned to `CONDUCTABLE_TEST_CODEX_HOME` and captures its reported thread model. */
export async function createRealCodexLiveSession(params: {
  readonly homeDir: string
  readonly attachment: ResolvedToolAttachmentV1
}): Promise<LiveHarnessSession> {
  const workspace = mkdtempSync(join(tmpdir(), 'conductable-ring-codex-'))
  const childEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? params.homeDir,
    CODEX_HOME: params.homeDir,
  }
  let reportedModelId: string | null = null
  const provider = new CodexRuntimeProvider({
    providerInstanceId: asProviderInstanceId('codex:ring-live'),
    defaultCwd: workspace,
    createTransport: () => spawnCodexAppServer({ cwd: workspace, env: childEnv }),
    onTrace: (frame) => {
      if (frame.dir !== 'in' || !frame.frame || typeof frame.frame !== 'object') return
      const result = (frame.frame as Record<string, unknown>)['result']
      if (!result || typeof result !== 'object') return
      const model = (result as Record<string, unknown>)['model']
      if (typeof model === 'string' && model.trim().length > 0) {
        reportedModelId = model.trim()
      }
    },
  })
  await provider.connect()
  const created = await provider.create(
    { requestId: asRequestId('ring-codex-create'), workspace: { rootPath: workspace } },
    { toolAttachment: params.attachment },
  )
  const ref = created.data?.sessionRef
  if (!ref || !reportedModelId) {
    await provider.dispose()
    rmSync(workspace, { recursive: true, force: true })
    throw new Error(
      !ref
        ? `Codex live create failed: ${created.error?.code ?? 'UNKNOWN'}`
        : 'Codex app-server did not report a thread model ID in thread/start response',
    )
  }

  const disposeApprover = installConductableToolApprover(
    provider,
    'codex',
    params.attachment.launch.serverName,
  )

  return {
    harness: 'codex',
    nativeId: ref.nativeId,
    modelId: reportedModelId,
    async runPrompt(prompt: string, requestId: string): Promise<void> {
      const reqId = asRequestId(requestId)
      const done = waitForSettledEvent(
        (cb) => provider.subscribe(cb),
        (ev) => ev.kind === 'turn.completed' && ev.sessionRef.id === ref.id,
        `codex:${requestId}`,
      )
      const receipt = await provider.execute(
        ref,
        { kind: 'send', requestId: reqId, content: prompt },
        { toolAttachment: params.attachment },
      )
      if (receipt.status !== 'accepted') {
        throw new Error(`Codex send rejected: ${receipt.error?.code ?? 'UNKNOWN'}`)
      }
      await done
    },
    async dispose(): Promise<void> {
      disposeApprover()
      await provider.dispose()
      rmSync(workspace, { recursive: true, force: true })
    },
  }
}

async function executeAndVerifyHop(params: {
  readonly env: RingEnvironment
  readonly sessionsByHarness: Readonly<Record<'dsh' | 'codex' | 'claude', LiveHarnessSession | null>>
  readonly seenDeliveryIds: Set<string>
  readonly direction: 'forward' | 'reverse'
  readonly from: 'dsh' | 'codex' | 'claude'
  readonly to: 'dsh' | 'codex' | 'claude'
  readonly replyTo: string | null
  readonly sendRequestId: string
  readonly ackRequestId: string
  readonly text: string
}): Promise<RingHopRecord | null> {
  const sender = params.sessionsByHarness[params.from]
  const receiver = params.sessionsByHarness[params.to]
  if (!sender || !receiver) return null

  const scope = DEFAULT_PERSONAL_SCOPE_ID
  const sendPrompt = params.replyTo
    ? `Call conductable_reply replyTo="${params.replyTo}" delivery="inbox" content=[{"kind":"text","text":"${params.text}"}].`
    : `Call conductable_send to="p_${params.to}" scopeId="${scope}" kind="direct" delivery="inbox" content=[{"kind":"text","text":"${params.text}"}].`

  await sender.runPrompt(sendPrompt, params.sendRequestId)

  const entry = findNewEntry(
    params.env,
    params.from,
    params.to,
    params.seenDeliveryIds,
    params.replyTo,
  )
  if (!entry) return null
  params.seenDeliveryIds.add(entry.delivery.id)

  const observedStates: ('accepted' | 'delivered' | 'processed')[] = []
  if (params.env.getDeliveryState(entry.delivery.id) === 'accepted') {
    observedStates.push('accepted')
  }

  await params.env.drainOutboxOnce()
  if (params.env.getDeliveryState(entry.delivery.id) === 'delivered') {
    observedStates.push('delivered')
  }

  await receiver.runPrompt(
    `Call conductable_inbox scopeId="${scope}" and acknowledge delivery "${entry.delivery.id}" via conductable_ack.`,
    params.ackRequestId,
  )
  if (params.env.getDeliveryState(entry.delivery.id) === 'processed') {
    observedStates.push('processed')
  }

  return {
    direction: params.direction,
    kind: params.replyTo ? 'reply' : 'send',
    from: params.from,
    to: params.to,
    messageId: entry.message.id,
    deliveryId: entry.delivery.id,
    replyTo: entry.message.replyTo ?? null,
    observedStates,
  }
}

/**
 * Runs the live MSG-03 ring over whatever isolated test homes are authenticated, and verifies
 * every expected hop (send + linked reply, `accepted -> delivered -> processed`) against the real
 * `@conductable/messaging` ledger.
 */
export async function runLiveMsg03Ring(options: {
  readonly report: RingPreflightReport
  readonly createSession?: LiveSessionFactory
  readonly env?: NodeJS.ProcessEnv
  readonly rootDir?: string
}): Promise<LiveMsg03Result> {
  const { report } = options
  const isInjected = Boolean(options.createSession)
  const evidenceMode = isInjected ? 'deterministic' : 'real'
  const modelKind = isInjected ? 'scripted' : 'real'
  const command = 'pnpm test:probes tests/probes/ring/three-harness-ring.test.ts'
  const expected = {
    forwardSends: ['dsh->codex', 'codex->claude', 'claude->dsh'],
    forwardReplies: ['codex->dsh', 'claude->codex', 'dsh->claude'],
    reverseSends: ['dsh->claude', 'claude->codex', 'codex->dsh'],
    reverseReplies: ['claude->dsh', 'codex->claude', 'dsh->codex'],
    requiredStates: REQUIRED_STATES,
    conductorTurns: 0,
  }

  const dshStatus = report.harnesses.find((h) => h.harness === 'dsh')
  const codexStatus = report.harnesses.find((h) => h.harness === 'codex')
  const claudeStatus = report.harnesses.find((h) => h.harness === 'claude')

  const missingIsolatedHomes =
    !dshStatus?.homeDir || !claudeStatus?.homeDir || (report.ready && !codexStatus?.homeDir)
  const ambientClaudeOverrides = isInjected
    ? []
    : findAmbientClaudeOverrideVars(options.env ?? process.env)

  if ((!report.dshClaudeReady && !report.ready) || missingIsolatedHomes || ambientClaudeOverrides.length > 0) {
    const reasons = [...report.missingReasons]
    if (!claudeStatus?.homeDir) {
      reasons.push('claude: isolated CONDUCTABLE_TEST_CLAUDE_HOME is required (never ~/.claude).')
    }
    if (!dshStatus?.homeDir) {
      reasons.push('dsh: isolated CONDUCTABLE_TEST_DSH_HOME is required (never ~/.dsh).')
    }
    if (ambientClaudeOverrides.length > 0) {
      reasons.push(
        `claude: ambient override env vars present (${ambientClaudeOverrides.join(', ')}); refusing live Claude run to protect isolated profile.`,
      )
    }
    const evidence = writeMissingCredentialsEvidence({
      requirement: 'R03',
      testId: 'MSG-03',
      caseSlug: 'live-ring-missing-credentials',
      command,
      versions: report.versions,
      reason: reasons.join(' | '),
      expected,
      actual: {
        ready: false,
        dshClaudeReady: false,
        harnesses: report.harnesses,
      },
      ...(options.rootDir ? { rootDir: options.rootDir } : {}),
    })
    return {
      status: 'NOT_VERIFIED',
      executedHarnesses: [],
      harnessStatus: { dsh: 'NOT_VERIFIED', codex: 'NOT_VERIFIED', claude: 'NOT_VERIFIED' },
      conductorTurns: 0,
      models: [],
      verifiedHops: [],
      evidence,
    }
  }

  const env = await createRingEnvironment({
    dshNativeId: 'dsh-live-ring-1',
    codexNativeId: 'codex-live-ring-1',
    claudeNativeId: 'claude-live-ring-1',
  })

  const sessions: LiveHarnessSession[] = []
  try {
    const factory: LiveSessionFactory =
      options.createSession ??
      (async ({ harness, homeDir, attachment }) => {
        if (harness === 'dsh') {
          return await createRealDshLiveSession({ homeDir, env })
        }
        if (harness === 'claude' && attachment) {
          return await createRealClaudeLiveSession({ homeDir, attachment })
        }
        if (harness === 'codex' && attachment) {
          return await createRealCodexLiveSession({ homeDir, attachment })
        }
        throw new Error(`Missing isolated home or attachment for live harness "${harness}"`)
      })

    const dshSession = await factory({
      harness: 'dsh',
      env,
      homeDir: dshStatus.homeDir,
      attachment: null,
    })
    sessions.push(dshSession)

    const claudeSession = await factory({
      harness: 'claude',
      env,
      homeDir: claudeStatus.homeDir,
      attachment: env.claudeAttachment,
    })
    sessions.push(claudeSession)

    const codexSession =
      report.ready && codexStatus?.homeDir
        ? await factory({
            harness: 'codex',
            env,
            homeDir: codexStatus.homeDir,
            attachment: env.codexAttachment,
          })
        : null
    if (codexSession) sessions.push(codexSession)

    const sessionsByHarness = { dsh: dshSession, codex: codexSession, claude: claudeSession } as const
    const seenDeliveryIds = new Set<string>()

    if (codexSession) {
      // Forward ring: 3 direct sends + 3 linked replies.
      const f1 = await executeAndVerifyHop({
        env, sessionsByHarness, seenDeliveryIds, direction: 'forward', from: 'dsh', to: 'codex',
        replyTo: null, sendRequestId: 'live-fwd-send-1', ackRequestId: 'live-fwd-ack-1', text: 'live-fwd-1',
      })
      const fr1 = f1
        ? await executeAndVerifyHop({
            env, sessionsByHarness, seenDeliveryIds, direction: 'forward', from: 'codex', to: 'dsh',
            replyTo: f1.messageId, sendRequestId: 'live-fwd-reply-1', ackRequestId: 'live-fwd-reply-ack-1', text: 'live-fwd-reply-1',
          })
        : null
      const f2 = await executeAndVerifyHop({
        env, sessionsByHarness, seenDeliveryIds, direction: 'forward', from: 'codex', to: 'claude',
        replyTo: null, sendRequestId: 'live-fwd-send-2', ackRequestId: 'live-fwd-ack-2', text: 'live-fwd-2',
      })
      const fr2 = f2
        ? await executeAndVerifyHop({
            env, sessionsByHarness, seenDeliveryIds, direction: 'forward', from: 'claude', to: 'codex',
            replyTo: f2.messageId, sendRequestId: 'live-fwd-reply-2', ackRequestId: 'live-fwd-reply-ack-2', text: 'live-fwd-reply-2',
          })
        : null
      const f3 = await executeAndVerifyHop({
        env, sessionsByHarness, seenDeliveryIds, direction: 'forward', from: 'claude', to: 'dsh',
        replyTo: null, sendRequestId: 'live-fwd-send-3', ackRequestId: 'live-fwd-ack-3', text: 'live-fwd-3',
      })
      const fr3 = f3
        ? await executeAndVerifyHop({
            env, sessionsByHarness, seenDeliveryIds, direction: 'forward', from: 'dsh', to: 'claude',
            replyTo: f3.messageId, sendRequestId: 'live-fwd-reply-3', ackRequestId: 'live-fwd-reply-ack-3', text: 'live-fwd-reply-3',
          })
        : null

      // Reverse ring: 3 direct sends + 3 linked replies.
      const r1 = await executeAndVerifyHop({
        env, sessionsByHarness, seenDeliveryIds, direction: 'reverse', from: 'dsh', to: 'claude',
        replyTo: null, sendRequestId: 'live-rev-send-1', ackRequestId: 'live-rev-ack-1', text: 'live-rev-1',
      })
      const rr1 = r1
        ? await executeAndVerifyHop({
            env, sessionsByHarness, seenDeliveryIds, direction: 'reverse', from: 'claude', to: 'dsh',
            replyTo: r1.messageId, sendRequestId: 'live-rev-reply-1', ackRequestId: 'live-rev-reply-ack-1', text: 'live-rev-reply-1',
          })
        : null
      const r2 = await executeAndVerifyHop({
        env, sessionsByHarness, seenDeliveryIds, direction: 'reverse', from: 'claude', to: 'codex',
        replyTo: null, sendRequestId: 'live-rev-send-2', ackRequestId: 'live-rev-ack-2', text: 'live-rev-2',
      })
      const rr2 = r2
        ? await executeAndVerifyHop({
            env, sessionsByHarness, seenDeliveryIds, direction: 'reverse', from: 'codex', to: 'claude',
            replyTo: r2.messageId, sendRequestId: 'live-rev-reply-2', ackRequestId: 'live-rev-reply-ack-2', text: 'live-rev-reply-2',
          })
        : null
      const r3 = await executeAndVerifyHop({
        env, sessionsByHarness, seenDeliveryIds, direction: 'reverse', from: 'codex', to: 'dsh',
        replyTo: null, sendRequestId: 'live-rev-send-3', ackRequestId: 'live-rev-ack-3', text: 'live-rev-3',
      })
      const rr3 = r3
        ? await executeAndVerifyHop({
            env, sessionsByHarness, seenDeliveryIds, direction: 'reverse', from: 'dsh', to: 'codex',
            replyTo: r3.messageId, sendRequestId: 'live-rev-reply-3', ackRequestId: 'live-rev-reply-ack-3', text: 'live-rev-reply-3',
          })
        : null

      const allCandidates = [f1, fr1, f2, fr2, f3, fr3, r1, rr1, r2, rr2, r3, rr3]
      const verifiedHops = allCandidates.filter(hasFullLifecycle)
      const allVerified = verifiedHops.length === 12
      const status = allVerified ? 'PASS' : 'FAIL'
      const models: ModelIdentity[] = [
        { provider: 'dsh', modelId: dshSession.modelId, kind: modelKind },
        { provider: 'codex', modelId: codexSession.modelId, kind: modelKind },
        { provider: 'claude', modelId: claudeSession.modelId, kind: modelKind },
      ]
      const harnessStatus = {
        dsh: allVerified ? 'PASS' : 'FAIL',
        codex: allVerified ? 'PASS' : 'FAIL',
        claude: allVerified ? 'PASS' : 'FAIL',
      } as const

      const evidence = writeProbeEvidence({
        requirement: 'R03',
        testId: 'MSG-03',
        caseSlug: allVerified ? 'live-three-harness-ring' : 'live-three-harness-ring-failed',
        status,
        mode: evidenceMode,
        ...(evidenceMode === 'real' ? { credentialsPresent: true } : {}),
        command,
        versions: report.versions,
        models,
        expected,
        actual: {
          executedHarnesses: ['dsh', 'codex', 'claude'],
          harnessStatus,
          verifiedHopCount: verifiedHops.length,
          conductorTurns: 0,
        },
        trace: verifiedHops,
        redaction: { secrets: env.secretsToRedact },
        notes: allVerified
          ? isInjected
            ? 'Scripted/injected three-harness ring verified all 12 forward+reverse sends and linked replies with accepted->delivered->processed transitions (not a live LLM run).'
            : 'Live three-harness ring completed across isolated DSH, Codex, and Claude test homes with all 12 forward+reverse sends and linked replies verified accepted->delivered->processed and conductorTurns=0.'
          : `Three-harness ring failed ledger verification: observed ${verifiedHops.length}/12 complete hops (forward+reverse sends, linked replies, accepted->delivered->processed).`,
        ...(options.rootDir ? { rootDir: options.rootDir } : {}),
      })
      return {
        status,
        executedHarnesses: ['dsh', 'codex', 'claude'],
        harnessStatus,
        conductorTurns: 0,
        models,
        verifiedHops,
        evidence,
      }
    }

    // Partial live ring: DSH <-> Claude send + linked reply, Codex stays NOT_VERIFIED.
    const p1 = await executeAndVerifyHop({
      env, sessionsByHarness, seenDeliveryIds, direction: 'forward', from: 'dsh', to: 'claude',
      replyTo: null, sendRequestId: 'live-partial-send-1', ackRequestId: 'live-partial-ack-1', text: 'live-dsh-to-claude',
    })
    const p2 = p1
      ? await executeAndVerifyHop({
          env, sessionsByHarness, seenDeliveryIds, direction: 'forward', from: 'claude', to: 'dsh',
          replyTo: p1.messageId, sendRequestId: 'live-partial-reply-1', ackRequestId: 'live-partial-reply-ack-1', text: 'live-claude-to-dsh-reply',
        })
      : null

    const verifiedHops = [p1, p2].filter(hasFullLifecycle)
    const partialVerified = verifiedHops.length === 2
    const overallStatus = partialVerified ? 'NOT_VERIFIED' : 'FAIL'
    const models: ModelIdentity[] = [
      { provider: 'dsh', modelId: dshSession.modelId, kind: modelKind },
      { provider: 'claude', modelId: claudeSession.modelId, kind: modelKind },
    ]
    const codexBlocker = codexStatus?.reason ?? 'CONDUCTABLE_TEST_CODEX_HOME is not logged in.'
    const harnessStatus = {
      dsh: partialVerified ? 'PASS' : 'FAIL',
      codex: 'NOT_VERIFIED',
      claude: partialVerified ? 'PASS' : 'FAIL',
    } as const

    const evidence = writeProbeEvidence({
      requirement: 'R03',
      testId: 'MSG-03',
      caseSlug: partialVerified
        ? 'live-dsh-claude-codex-not-verified'
        : 'live-dsh-claude-failed',
      status: overallStatus,
      mode: evidenceMode,
      credentialsPresent: false,
      command,
      versions: report.versions,
      models,
      expected,
      actual: {
        executedHarnesses: ['dsh', 'claude'],
        harnessStatus,
        verifiedHopCount: verifiedHops.length,
        codexBlocker,
        conductorTurns: 0,
      },
      trace: verifiedHops,
      redaction: { secrets: env.secretsToRedact },
      notes: partialVerified
        ? `DSH <-> Claude send and linked reply verified accepted->delivered->processed; overall 3-harness MSG-03 stays NOT_VERIFIED until Codex login is provisioned: ${codexBlocker}`
        : `DSH <-> Claude ring failed ledger verification: observed ${verifiedHops.length}/2 complete hops.`,
      ...(options.rootDir ? { rootDir: options.rootDir } : {}),
    })
    return {
      status: overallStatus,
      executedHarnesses: ['dsh', 'claude'],
      harnessStatus,
      conductorTurns: 0,
      models,
      verifiedHops,
      evidence,
    }
  } finally {
    for (const session of sessions.toReversed()) {
      await session.dispose()
    }
    await env.close()
  }
}
