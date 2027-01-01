/**
 * Live real-model MSG-03 ring runner (DSH <-> Codex <-> Claude via `@conductable/agent-tools`
 * without conductor relay, R03).
 *
 * Orchestrates real provider sessions in isolated test homes (never `~/.dsh`, `~/.codex`, or
 * `~/.claude`) and verifies every hop against the real `@conductable/messaging` SQLite ledger:
 * - All 3 isolated harnesses ready + all ring hops verified `processed`: writes `status: 'PASS'`,
 *   `mode: 'real'`, `credentialsPresent: true` with all 3 real model IDs.
 * - DSH + Claude ready, Codex not logged in + DSH <-> Claude send/reply verified `processed`:
 *   writes overall `status: 'NOT_VERIFIED'` with `harnessStatus: { dsh: 'PASS', claude: 'PASS',
 *   codex: 'NOT_VERIFIED' }` and the exact Codex blocker in `notes`.
 * - Any required live hop missing or unacknowledged: writes `status: 'FAIL'` (never `PASS`).
 * - Fewer than DSH + Claude ready: writes `status: 'NOT_VERIFIED'`, `credentialsPresent: false`
 *   with exact per-harness blockers.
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
  writeMissingCredentialsEvidence,
  writeProbeEvidence,
  type ModelIdentity,
  type WrittenProbeEvidence,
} from '../support/index.js'
import { createRealDshLiveSession } from './dsh-live-session.js'
import { createRingEnvironment, type RingEnvironment } from './ring-orchestrator.js'
import type { RingPreflightReport } from './ring-preflight.js'

/** One live harness session able to execute real prompts with conductable tools attached. */
export interface LiveHarnessSession {
  readonly harness: 'dsh' | 'codex' | 'claude'
  readonly nativeId: string
  readonly modelId: string
  runPrompt(prompt: string, requestId: string): Promise<void>
  dispose(): Promise<void>
}

/** Factory creating a live session for a ready harness; injectable for deterministic tests. */
export type LiveSessionFactory = (params: {
  readonly harness: 'dsh' | 'codex' | 'claude'
  readonly env: RingEnvironment
  readonly homeDir: string | null
  readonly attachment: ResolvedToolAttachmentV1 | null
}) => Promise<LiveHarnessSession>

/** One verified ledger hop observed after live model tool calls. */
export interface VerifiedLiveHop {
  readonly from: 'dsh' | 'codex' | 'claude'
  readonly to: 'dsh' | 'codex' | 'claude'
  readonly messageId: string
  readonly deliveryId: string
  readonly replyTo: string | null
  readonly state: string
}

/** Result of executing `runLiveMsg03Ring`. */
export interface LiveMsg03Result {
  readonly status: 'PASS' | 'NOT_VERIFIED' | 'FAIL'
  readonly executedHarnesses: readonly ('dsh' | 'codex' | 'claude')[]
  readonly harnessStatus: Readonly<Record<'dsh' | 'codex' | 'claude', 'PASS' | 'NOT_VERIFIED' | 'FAIL'>>
  readonly conductorTurns: 0
  readonly models: readonly ModelIdentity[]
  readonly verifiedHops: readonly VerifiedLiveHop[]
  readonly evidence: WrittenProbeEvidence
}

const DEFAULT_CLAUDE_MODEL = 'claude-haiku-4-5-20251001'

function waitForSettledEvent(
  subscribe: (cb: (ev: RuntimeEventV1) => void) => () => void,
  match: (ev: RuntimeEventV1) => boolean,
  timeoutMs = 120_000,
): Promise<RuntimeEventV1> {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      dispose()
      rejectPromise(new Error(`Timed out after ${timeoutMs}ms waiting for live harness turn`))
    }, timeoutMs)
    const dispose = subscribe((ev) => {
      if (!match(ev)) return
      clearTimeout(timer)
      dispose()
      resolvePromise(ev)
    })
  })
}

function findProcessedHop(
  env: RingEnvironment,
  from: 'dsh' | 'codex' | 'claude',
  to: 'dsh' | 'codex' | 'claude',
  expectedReplyTo?: string,
): VerifiedLiveHop | null {
  const entries: readonly InboxEntryV1[] = env.listInboxFor(`p_${to}`)
  const match = entries.find((entry) => {
    if (entry.message.from !== `p_${from}`) return false
    if (entry.delivery.state !== 'processed') return false
    if (expectedReplyTo !== undefined && entry.message.replyTo !== expectedReplyTo) return false
    return true
  })
  if (!match) return null
  return {
    from,
    to,
    messageId: match.message.id,
    deliveryId: match.delivery.id,
    replyTo: match.message.replyTo ?? null,
    state: match.delivery.state,
  }
}

/** Creates a live Claude Code session using `@conductable/provider-claude` + `ResolvedToolAttachmentV1`. */
export async function createRealClaudeLiveSession(params: {
  readonly homeDir: string | null
  readonly attachment: ResolvedToolAttachmentV1
}): Promise<LiveHarnessSession> {
  const workspace = mkdtempSync(join(tmpdir(), 'conductable-ring-claude-'))
  const provider = createClaudeProvider({
    ...(params.homeDir ? { configDir: params.homeDir } : {}),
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
    provider.dispose()
    rmSync(workspace, { recursive: true, force: true })
    throw new Error(`Claude live create failed: ${created.error?.code ?? 'UNKNOWN'}`)
  }

  return {
    harness: 'claude',
    nativeId: ref.nativeId,
    modelId: DEFAULT_CLAUDE_MODEL,
    async runPrompt(prompt: string, requestId: string): Promise<void> {
      const reqId = asRequestId(requestId)
      const settled = waitForSettledEvent(
        (cb) => provider.subscribe(cb),
        (ev) => ev.kind === 'command.settled' && ev.requestId === reqId,
      )
      const receipt = await provider.execute(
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
      provider.dispose()
      rmSync(workspace, { recursive: true, force: true })
    },
  }
}

/** Creates a live Codex session pinned to `CONDUCTABLE_TEST_CODEX_HOME` with `ResolvedToolAttachmentV1`. */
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
  const provider = new CodexRuntimeProvider({
    providerInstanceId: asProviderInstanceId('codex:ring-live'),
    defaultCwd: workspace,
    createTransport: () => spawnCodexAppServer({ cwd: workspace, env: childEnv }),
  })
  await provider.connect()
  const created = await provider.create(
    { requestId: asRequestId('ring-codex-create'), workspace: { rootPath: workspace } },
    { toolAttachment: params.attachment },
  )
  const ref = created.data?.sessionRef
  if (!ref) {
    await provider.dispose()
    rmSync(workspace, { recursive: true, force: true })
    throw new Error(`Codex live create failed: ${created.error?.code ?? 'UNKNOWN'}`)
  }

  return {
    harness: 'codex',
    nativeId: ref.nativeId,
    modelId: 'codex-app-server',
    async runPrompt(prompt: string, requestId: string): Promise<void> {
      const reqId = asRequestId(requestId)
      const done = waitForSettledEvent(
        (cb) => provider.subscribe(cb),
        (ev) => ev.kind === 'turn.completed' && ev.sessionRef.id === ref.id,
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
      await provider.dispose()
      rmSync(workspace, { recursive: true, force: true })
    },
  }
}

/**
 * Runs the live MSG-03 ring over whatever isolated test homes are authenticated, and verifies
 * every expected hop against the real `@conductable/messaging` ledger.
 */
export async function runLiveMsg03Ring(options: {
  readonly report: RingPreflightReport
  readonly createSession?: LiveSessionFactory
  readonly rootDir?: string
}): Promise<LiveMsg03Result> {
  const { report } = options
  const command = 'pnpm test:probes tests/probes/ring/three-harness-ring.test.ts'
  const expected = {
    forward: ['dsh->codex', 'codex->claude', 'claude->dsh'],
    reverse: ['dsh->claude', 'claude->codex', 'codex->dsh'],
    conductorTurns: 0,
  }

  if (!report.dshClaudeReady && !report.ready) {
    const evidence = writeMissingCredentialsEvidence({
      requirement: 'R03',
      testId: 'MSG-03',
      caseSlug: 'live-ring-missing-credentials',
      command,
      versions: report.versions,
      reason: report.missingReasons.join(' | '),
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

  const dshStatus = report.harnesses.find((h) => h.harness === 'dsh')
  const codexStatus = report.harnesses.find((h) => h.harness === 'codex')
  const claudeStatus = report.harnesses.find((h) => h.harness === 'claude')

  const sessions: LiveHarnessSession[] = []
  try {
    const factory: LiveSessionFactory =
      options.createSession ??
      (async ({ harness, homeDir, attachment }) => {
        if (harness === 'dsh' && homeDir) {
          return await createRealDshLiveSession({ homeDir, env })
        }
        if (harness === 'claude' && attachment) {
          return await createRealClaudeLiveSession({ homeDir, attachment })
        }
        if (harness === 'codex' && homeDir && attachment) {
          return await createRealCodexLiveSession({ homeDir, attachment })
        }
        throw new Error(`Missing isolated home or attachment for live harness "${harness}"`)
      })

    const dshSession = await factory({
      harness: 'dsh',
      env,
      homeDir: dshStatus?.homeDir ?? null,
      attachment: null,
    })
    sessions.push(dshSession)

    const claudeSession = await factory({
      harness: 'claude',
      env,
      homeDir: claudeStatus?.homeDir ?? null,
      attachment: env.claudeAttachment,
    })
    sessions.push(claudeSession)

    const codexSession = report.ready
      ? await factory({
          harness: 'codex',
          env,
          homeDir: codexStatus?.homeDir ?? null,
          attachment: env.codexAttachment,
        })
      : null
    if (codexSession) sessions.push(codexSession)

    const scope = DEFAULT_PERSONAL_SCOPE_ID

    if (codexSession) {
      await dshSession.runPrompt(
        `Call conductable_send to="p_codex" scopeId="${scope}" kind="direct" delivery="inbox" content=[{"kind":"text","text":"live-ring-fwd-1"}].`,
        'live-fwd-1',
      )
      await env.drainOutboxOnce()
      await codexSession.runPrompt(
        `Call conductable_inbox scopeId="${scope}", ack the latest delivery via conductable_ack, and call conductable_send to="p_claude" scopeId="${scope}" kind="direct" delivery="inbox" content=[{"kind":"text","text":"live-ring-fwd-2"}].`,
        'live-fwd-2',
      )
      await env.drainOutboxOnce()
      await claudeSession.runPrompt(
        `Call conductable_inbox scopeId="${scope}", ack the latest delivery via conductable_ack, and call conductable_send to="p_dsh" scopeId="${scope}" kind="direct" delivery="inbox" content=[{"kind":"text","text":"live-ring-fwd-3"}].`,
        'live-fwd-3',
      )
      await env.drainOutboxOnce()
      await dshSession.runPrompt(
        `Call conductable_inbox scopeId="${scope}" and ack the latest delivery via conductable_ack.`,
        'live-fwd-4',
      )

      const h1 = findProcessedHop(env, 'dsh', 'codex')
      const h2 = findProcessedHop(env, 'codex', 'claude')
      const h3 = findProcessedHop(env, 'claude', 'dsh')
      const verifiedHops = [h1, h2, h3].filter((h): h is VerifiedLiveHop => h !== null)
      const allVerified = h1 !== null && h2 !== null && h3 !== null
      const status = allVerified ? 'PASS' : 'FAIL'
      const models: ModelIdentity[] = [
        { provider: 'dsh', modelId: dshSession.modelId, kind: 'real' },
        { provider: 'codex', modelId: codexSession.modelId, kind: 'real' },
        { provider: 'claude', modelId: claudeSession.modelId, kind: 'real' },
      ]
      const harnessStatus = {
        dsh: h1 && h3 ? 'PASS' : 'FAIL',
        codex: h1 && h2 ? 'PASS' : 'FAIL',
        claude: h2 && h3 ? 'PASS' : 'FAIL',
      } as const

      const evidence = writeProbeEvidence({
        requirement: 'R03',
        testId: 'MSG-03',
        caseSlug: allVerified ? 'live-three-harness-ring' : 'live-three-harness-ring-failed',
        status,
        mode: 'real',
        credentialsPresent: true,
        command,
        versions: report.versions,
        models,
        expected,
        actual: {
          executedHarnesses: ['dsh', 'codex', 'claude'],
          harnessStatus,
          verifiedHops,
          conductorTurns: 0,
        },
        trace: verifiedHops,
        redaction: { secrets: env.secretsToRedact },
        notes: allVerified
          ? 'Live three-harness ring completed across isolated DSH, Codex, and Claude test homes with all 3 ledger hops verified processed and conductorTurns=0.'
          : `Live three-harness ring failed ledger verification: observed ${verifiedHops.length}/3 processed hops.`,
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

    // Partial live ring: DSH <-> Claude real, Codex stays NOT_VERIFIED.
    await dshSession.runPrompt(
      `Call conductable_send to="p_claude" scopeId="${scope}" kind="direct" delivery="inbox" content=[{"kind":"text","text":"live-ring-dsh-to-claude"}].`,
      'live-partial-1',
    )
    await env.drainOutboxOnce()
    await claudeSession.runPrompt(
      `Call conductable_inbox scopeId="${scope}", reply to the message via conductable_reply, and ack via conductable_ack.`,
      'live-partial-2',
    )
    await env.drainOutboxOnce()
    await dshSession.runPrompt(
      `Call conductable_inbox scopeId="${scope}" and ack the reply via conductable_ack.`,
      'live-partial-3',
    )

    const p1 = findProcessedHop(env, 'dsh', 'claude')
    const p2 = p1 ? findProcessedHop(env, 'claude', 'dsh', p1.messageId) : null
    const verifiedHops = [p1, p2].filter((h): h is VerifiedLiveHop => h !== null)
    const partialVerified = p1 !== null && p2 !== null
    const overallStatus = partialVerified ? 'NOT_VERIFIED' : 'FAIL'
    const models: ModelIdentity[] = [
      { provider: 'dsh', modelId: dshSession.modelId, kind: 'real' },
      { provider: 'claude', modelId: claudeSession.modelId, kind: 'real' },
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
      mode: 'real',
      credentialsPresent: false,
      command,
      versions: report.versions,
      models,
      expected,
      actual: {
        executedHarnesses: ['dsh', 'claude'],
        harnessStatus,
        verifiedHops,
        codexBlocker,
        conductorTurns: 0,
      },
      trace: verifiedHops,
      redaction: { secrets: env.secretsToRedact },
      notes: partialVerified
        ? `Live DSH <-> Claude send and linked reply verified processed with real models; overall 3-harness MSG-03 stays NOT_VERIFIED until Codex login is provisioned: ${codexBlocker}`
        : `Live DSH <-> Claude ring failed ledger verification: observed ${verifiedHops.length}/2 processed hops.`,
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
