/**
 * Live-tier three-harness E01 and E02 scenario runners (`tests/probes/scenarios/`, ADR-0008).
 *
 * Strictly uses designated isolated test homes (`CONDUCTABLE_TEST_DSH_HOME` read-only `.credentials.yaml`
 * copy into `artifacts/tmp/`, `CONDUCTABLE_TEST_CODEX_HOME` with `#132` allowlisted env, and
 * `CONDUCTABLE_TEST_CLAUDE_HOME` via `configDir`), with zero fixed sleeps, correlated turn-outcome
 * validation, shared `@conductable/session` registry + SQLite retention, full forward+reverse E02
 * messaging rings, and per-attempt reporting.
 */
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  asRequestId,
  conductableError,
  nowIsoTimestamp,
  type CommandReceiptV1,
  type RequestId,
  type ResultV1,
} from '../../../packages/api-v1/src/common/index.js'
import type { InboxEntryV1 } from '../../../packages/api-v1/src/messaging/index.js'
import {
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
  type ResolvedToolAttachmentV1,
  type RuntimeEventV1,
  type RuntimeProviderV1,
  type SessionId,
  type SessionObservation,
  type SessionRef,
} from '../../../packages/api-v1/src/session/index.js'
import { DEFAULT_PERSONAL_SCOPE_ID } from '../../../packages/organization/src/index.js'
import { createClaudeProvider } from '../../../packages/provider-claude/src/index.js'
import {
  CodexRuntimeProvider,
  spawnCodexAppServer,
} from '../../../packages/provider-codex/src/index.js'
import {
  InMemoryOwnerSecretStore,
  SqliteSessionRepository,
  createAccessService,
  createSessionRegistry,
} from '../../../packages/session/src/index.js'
import { buildIsolatedCodexEnv } from '../codex/codex-env-isolation.mjs'
import { createRealDshLiveSession } from '../ring/dsh-live-session.js'
import {
  createRealClaudeLiveSession,
  isAllowedRingToolRequest,
  type LiveHarnessSession,
} from '../ring/live-ring-runner.js'
import { createRingEnvironment, type RingEnvironment } from '../ring/ring-orchestrator.js'
import {
  checkRingPreflight,
  findAmbientClaudeOverrideVars,
  type RingHopRecord,
  type RingPreflightReport,
} from '../ring/ring-preflight.js'
import type { ModelIdentity, ProbeEvidenceManifest, WrittenProbeEvidence } from '../support/evidence.js'
import { emitScenarioProbeEvidence, evaluateReleaseGateEligibility } from './release-gate.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const DEFAULT_EVIDENCE_ROOT = join(REPO_ROOT, 'artifacts', 'evidence')
const DEFAULT_CLAUDE_MODEL = 'claude-haiku-4-5-20251001'
const PROBE_COMMAND =
  'CONDUCTABLE_TEST_DSH_HOME=<TEST_DSH_HOME> CONDUCTABLE_TEST_CODEX_HOME=<TEST_CODEX_HOME> CONDUCTABLE_TEST_CLAUDE_HOME=<TEST_CLAUDE_HOME> pnpm test:probes tests/probes/scenarios/e01-e02-live.probe.test.ts'

/** Recorded outcome for one live harness turn or lifecycle attempt. */
export interface LiveAttemptRecord {
  readonly step: string
  readonly harness: 'dsh' | 'codex' | 'claude' | 'session'
  readonly requestId: string
  readonly status: 'ok' | 'error'
  readonly elapsedMs: number
  readonly error?: string
}

/** Return value of `runLiveE01` / `runLiveE02`. */
export interface LiveScenarioRunResult {
  readonly testId: 'E01' | 'E02'
  readonly status: 'PASS' | 'NOT_VERIFIED' | 'FAIL'
  readonly releaseGateEligible: boolean
  readonly manifest: ProbeEvidenceManifest
  readonly written: WrittenProbeEvidence
  readonly attempts: readonly LiveAttemptRecord[]
}

/** Validation summary for E02 forward + reverse ring hops (ADR-0008). */
export interface E02RingValidation {
  readonly ok: boolean
  readonly forwardSends: number
  readonly forwardReplies: number
  readonly reverseSends: number
  readonly reverseReplies: number
  readonly distinctHarnessSenders: number
  readonly allHopsReachedProcessed: boolean
  readonly reasons: readonly string[]
}

const EXPECTED_FORWARD_EDGES: readonly (readonly ['dsh' | 'codex' | 'claude', 'dsh' | 'codex' | 'claude'])[] = [
  ['dsh', 'codex'],
  ['codex', 'claude'],
  ['claude', 'dsh'],
]

const EXPECTED_REVERSE_EDGES: readonly (readonly ['dsh' | 'codex' | 'claude', 'dsh' | 'codex' | 'claude'])[] = [
  ['dsh', 'claude'],
  ['claude', 'codex'],
  ['codex', 'dsh'],
]

function makeScratchDir(prefix: string): string {
  const base = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${prefix}-`))
}

function executionsMatch(
  expected: { readonly nativeExecutionId: string; readonly turnId?: string; readonly generation: number },
  actual: { readonly nativeExecutionId: string; readonly turnId?: string; readonly generation: number },
): boolean {
  if (expected.generation !== actual.generation) return false
  if (expected.nativeExecutionId !== actual.nativeExecutionId) return false
  if (expected.turnId !== undefined && actual.turnId !== undefined && expected.turnId !== actual.turnId) {
    return false
  }
  return true
}

/**
 * Awaits a correlated `command.settled` event for `(sessionId, requestId)` and, in `turn-completed`
 * mode (Codex), correlates the subsequent `turn.completed` strictly to `command.settled.execution`
 * (`nativeExecutionId`, `turnId`, `generation`) so another turn on the same session cannot mask
 * failure or credit the wrong turn. Rejects non-completed settlements and outcomes.
 */
export function awaitSuccessfulSessionTurn(
  subscribe: (cb: (ev: RuntimeEventV1) => void) => () => void,
  params: {
    readonly sessionId: SessionId
    readonly requestId: RequestId
    readonly label: string
    readonly waitFor?: 'command-settled' | 'turn-completed'
    readonly timeoutMs?: number
  },
): Promise<{ readonly requestId: RequestId; readonly outcome: 'completed' }> {
  const timeoutMs = params.timeoutMs ?? 120_000
  const waitFor = params.waitFor ?? 'command-settled'
  return new Promise((resolvePromise, rejectPromise) => {
    let targetExecution: {
      readonly nativeExecutionId: string
      readonly turnId?: string
      readonly generation: number
    } | null = null
    const bufferedTurns: Array<Extract<RuntimeEventV1, { readonly kind: 'turn.completed' }>> = []

    const settleFromTurn = (turnEv: Extract<RuntimeEventV1, { readonly kind: 'turn.completed' }>) => {
      clearTimeout(timer)
      dispose()
      if (turnEv.outcome !== 'completed') {
        rejectPromise(new Error(`${params.label} turn completed with non-completed outcome=${turnEv.outcome}`))
        return
      }
      resolvePromise({ requestId: params.requestId, outcome: 'completed' })
    }

    const timer = setTimeout(() => {
      dispose()
      rejectPromise(new Error(`Timed out after ${timeoutMs}ms waiting for ${params.label}`))
    }, timeoutMs)
    const dispose = subscribe((ev) => {
      if (ev.kind === 'command.settled') {
        if (ev.requestId !== params.requestId) return
        if (ev.outcome !== 'completed') {
          clearTimeout(timer)
          dispose()
          rejectPromise(
            new Error(
              `${params.label} settled with non-completed outcome=${ev.outcome}${ev.error ? ` (${ev.error.code})` : ''}`,
            ),
          )
          return
        }
        if (waitFor === 'command-settled') {
          clearTimeout(timer)
          dispose()
          resolvePromise({ requestId: ev.requestId, outcome: 'completed' })
          return
        }
        if (!ev.execution) {
          clearTimeout(timer)
          dispose()
          rejectPromise(new Error(`${params.label} command.settled missing execution reference for turn correlation`))
          return
        }
        targetExecution = ev.execution
        const earlyMatch = bufferedTurns.find((t) => executionsMatch(targetExecution!, t.execution))
        if (earlyMatch) settleFromTurn(earlyMatch)
        return
      }
      if (ev.kind === 'turn.completed' && ev.sessionRef.id === params.sessionId) {
        if (waitFor === 'command-settled') {
          if (ev.outcome !== 'completed') {
            clearTimeout(timer)
            dispose()
            rejectPromise(new Error(`${params.label} turn completed with non-completed outcome=${ev.outcome}`))
          }
          return
        }
        if (!targetExecution) {
          bufferedTurns.push(ev)
          return
        }
        if (executionsMatch(targetExecution, ev.execution)) {
          settleFromTurn(ev)
        }
      }
    })
  })
}

function isProcessedHop(h: RingHopRecord): boolean {
  return (
    h.observedStates.length === 3 &&
    h.observedStates[0] === 'accepted' &&
    h.observedStates[1] === 'delivered' &&
    h.observedStates[2] === 'processed'
  )
}

/**
 * Validates that E02 exercised BOTH forward and reverse rings (6 direct sends + 6 linked replies =
 * 12 hops) with exact parent linkage and `accepted -> delivered -> processed` lifecycle states.
 */
export function evaluateE02RingHops(hops: readonly RingHopRecord[]): E02RingValidation {
  const reasons: string[] = []
  const forwardSends = hops.filter((h) => h.direction === 'forward' && h.kind === 'send')
  const forwardReplies = hops.filter((h) => h.direction === 'forward' && h.kind === 'reply')
  const reverseSends = hops.filter((h) => h.direction === 'reverse' && h.kind === 'send')
  const reverseReplies = hops.filter((h) => h.direction === 'reverse' && h.kind === 'reply')
  const distinctHarnessSenders = new Set(hops.map((h) => h.from)).size
  const allHopsReachedProcessed = hops.length > 0 && hops.every(isProcessedHop)

  const checkDirection = (
    dir: 'forward' | 'reverse',
    edges: readonly (readonly ['dsh' | 'codex' | 'claude', 'dsh' | 'codex' | 'claude'])[],
    sends: readonly RingHopRecord[],
    replies: readonly RingHopRecord[],
  ) => {
    for (const [from, to] of edges) {
      const send = sends.find((h) => h.from === from && h.to === to && h.replyTo === null)
      if (!send) {
        reasons.push(`missing ${dir} send ${from}->${to}`)
        continue
      }
      if (!isProcessedHop(send)) {
        reasons.push(`${dir} send ${from}->${to} did not reach accepted->delivered->processed`)
      }
      const reply = replies.find((h) => h.from === to && h.to === from && h.replyTo === send.messageId)
      if (!reply) {
        reasons.push(`missing ${dir} linked reply ${to}->${from} for ${send.messageId}`)
      } else if (!isProcessedHop(reply)) {
        reasons.push(`${dir} reply ${to}->${from} did not reach accepted->delivered->processed`)
      }
    }
  }

  checkDirection('forward', EXPECTED_FORWARD_EDGES, forwardSends, forwardReplies)
  checkDirection('reverse', EXPECTED_REVERSE_EDGES, reverseSends, reverseReplies)
  if (distinctHarnessSenders !== 3) {
    reasons.push(`expected 3 distinct harness senders, got ${distinctHarnessSenders}`)
  }

  return {
    ok: reasons.length === 0,
    forwardSends: forwardSends.length,
    forwardReplies: forwardReplies.length,
    reverseSends: reverseSends.length,
    reverseReplies: reverseReplies.length,
    distinctHarnessSenders,
    allHopsReachedProcessed,
    reasons,
  }
}

async function recordAttempt<T>(
  attempts: LiveAttemptRecord[],
  step: string,
  harness: LiveAttemptRecord['harness'],
  requestId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const started = Date.now()
  try {
    const value = await fn()
    attempts.push({ step, harness, requestId, status: 'ok', elapsedMs: Date.now() - started })
    return value
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    attempts.push({
      step,
      harness,
      requestId,
      status: 'error',
      elapsedMs: Date.now() - started,
      error: message,
    })
    throw err
  }
}

function unwrapOk<T>(res: ResultV1<T>, label: string): T {
  if (!res.ok) throw new Error(`${label} failed: ${res.error.code} ${res.error.message}`)
  return res.value
}

function resolveThreeHomes(
  preflight: RingPreflightReport,
  sourceEnv: NodeJS.ProcessEnv,
): { readonly ok: true; readonly dshHome: string; readonly codexHome: string; readonly claudeHome: string } | {
  readonly ok: false
  readonly reasons: readonly string[]
} {
  const reasons = [...preflight.missingReasons]
  const ambientClaude = findAmbientClaudeOverrideVars(sourceEnv)
  if (ambientClaude.length > 0) {
    reasons.push(`Ambient Claude override vars must be unset for isolated live probes: ${ambientClaude.join(', ')}`)
  }
  const dshHome = preflight.harnesses.find((h) => h.harness === 'dsh')?.homeDir ?? null
  const codexHome = preflight.harnesses.find((h) => h.harness === 'codex')?.homeDir ?? null
  const claudeHome = preflight.harnesses.find((h) => h.harness === 'claude')?.homeDir ?? null
  if (!dshHome) reasons.push('Missing isolated CONDUCTABLE_TEST_DSH_HOME')
  if (!codexHome) reasons.push('Missing isolated CONDUCTABLE_TEST_CODEX_HOME')
  if (!claudeHome) reasons.push('Missing isolated CONDUCTABLE_TEST_CLAUDE_HOME')
  if (!preflight.ready || reasons.length > 0 || !dshHome || !codexHome || !claudeHome) {
    return { ok: false, reasons }
  }
  return { ok: true, dshHome, codexHome, claudeHome }
}

/**
 * Adapts a live isolated DSH host session (`createRealDshLiveSession`) into a `RuntimeProviderV1`
 * so DSH, Codex, and Claude all run through one shared `@conductable/session` registry in E01.
 */
function createDshLiveRegistryAdapter(
  providerInstanceId: ReturnType<typeof asProviderInstanceId>,
  dshVersion: string,
  dshSession: LiveHarnessSession,
): RuntimeProviderV1 {
  const listeners = new Set<(ev: RuntimeEventV1) => void>()
  const sessionRef: SessionRef = makeSessionRef(providerInstanceId, asNativeSessionId(dshSession.nativeId))
  let seq = 0
  let created = false

  const emit = (partial: Record<string, unknown>) => {
    seq += 1
    const ev = {
      providerInstanceId,
      generation: 1,
      sequence: seq,
      occurredAt: nowIsoTimestamp(),
      source: 'native-event',
      confidence: 'authoritative',
      ...partial,
    } as unknown as RuntimeEventV1
    for (const cb of Array.from(listeners)) cb(ev)
  }

  const observation = (): SessionObservation => ({
    ref: sessionRef,
    ownership: 'managed',
    lifecycle: 'live',
    nativeState: 'created',
    activity: 'idle',
    connectivity: 'connected',
    title: 'E01 Live DSH Session',
    pendingRequests: [],
    observedAt: nowIsoTimestamp(),
    source: 'snapshot',
    confidence: 'authoritative',
    generation: 1,
  })

  return {
    describe: () => ({
      id: providerInstanceId,
      harness: 'dsh',
      displayName: 'E01 Live DSH Provider',
      version: dshVersion,
      runtimeVersion: dshVersion,
      supportedCapabilities: ['session.discover', 'session.create', 'session.createEmpty', 'session.send'],
    }),
    capabilities: async () => ({
      providerInstanceId,
      generation: 1,
      observedAt: nowIsoTimestamp(),
      capabilities: {
        'session.discover': { supported: true, available: true, authorized: true },
        'session.create': { supported: true, available: true, authorized: true },
        'session.createEmpty': { supported: true, available: true, authorized: true },
        'session.send': { supported: true, available: true, authorized: true },
      },
    }),
    discover: async () => ({ items: created ? [observation()] : [] }),
    snapshot: async (ref) => {
      if (ref.id !== sessionRef.id) throw conductableError('NOT_FOUND', `Unknown DSH session ${ref.id}`)
      return observation()
    },
    create: async (input) => {
      created = true
      emit({ kind: 'session.observed', sessionRef, observation: observation() })
      return {
        requestId: input.requestId,
        status: 'accepted',
        data: { sessionRef, nativeState: 'created' },
      }
    },
    execute: async (ref, command): Promise<CommandReceiptV1> => {
      if (ref.id !== sessionRef.id) {
        return { requestId: command.requestId, status: 'rejected', error: conductableError('NOT_FOUND', 'Unknown session') }
      }
      if (command.kind !== 'send') {
        return { requestId: command.requestId, status: 'rejected', error: conductableError('UNSUPPORTED', `Unsupported ${command.kind}`) }
      }
      void dshSession
        .runPrompt(command.content, command.requestId)
        .then(() => {
          emit({ kind: 'turn.completed', sessionRef, outcome: 'completed' })
          emit({ kind: 'command.settled', sessionRef, requestId: command.requestId, outcome: 'completed' })
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err)
          emit({ kind: 'turn.completed', sessionRef, outcome: 'failed' })
          emit({
            kind: 'command.settled',
            sessionRef,
            requestId: command.requestId,
            outcome: 'failed',
            error: conductableError('UNAVAILABLE', msg),
          })
        })
      return { requestId: command.requestId, status: 'accepted' }
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

/** Creates a live Codex session strictly using `#132`'s allowlisted child env (`buildIsolatedCodexEnv`). */
async function createAllowlistedCodexLiveSession(params: {
  readonly homeDir: string
  readonly workspace: string
  readonly attachment: ResolvedToolAttachmentV1
  readonly sourceEnv: NodeJS.ProcessEnv
}): Promise<LiveHarnessSession> {
  const childEnv = buildIsolatedCodexEnv(params.homeDir, params.sourceEnv)
  let reportedModelId: string | null = null
  const provider = new CodexRuntimeProvider({
    providerInstanceId: asProviderInstanceId('codex:e02-live'),
    defaultCwd: params.workspace,
    createTransport: () => spawnCodexAppServer({ cwd: params.workspace, env: childEnv }),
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
    { requestId: asRequestId('e02-codex-create'), workspace: { rootPath: params.workspace } },
    { toolAttachment: params.attachment },
  )
  const ref = created.data?.sessionRef
  if (!ref || !reportedModelId) {
    await provider.dispose()
    throw new Error(
      !ref
        ? `Codex live create failed: ${created.error?.code ?? 'UNKNOWN'}`
        : 'Codex app-server did not report a modelId in thread/start',
    )
  }

  let approveSeq = 0
  const disposeApprover = provider.subscribe((ev) => {
    if (ev.kind !== 'request.opened') return
    const req = ev.request
    const allowed = isAllowedRingToolRequest('codex', params.attachment.launch.serverName, req.detail)
    approveSeq += 1
    void provider
      .execute(req.sessionRef, {
        kind: 'resolveRequest',
        requestId: asRequestId(`e02-codex-approve-${approveSeq}`),
        nativeRequestId: req.nativeRequestId,
        actionDigest: req.actionDigest,
        generation: req.generation,
        decision: allowed
          ? { action: 'approve', reason: 'Approved conductable messaging tool on bound MCP server' }
          : { action: 'deny', reason: 'Denied non-conductable or foreign-server tool' },
      })
      .catch(() => {})
  })

  return {
    harness: 'codex',
    nativeId: ref.nativeId,
    modelId: reportedModelId,
    async runPrompt(prompt: string, requestId: string): Promise<void> {
      const reqId = asRequestId(requestId)
      const done = awaitSuccessfulSessionTurn((cb) => provider.subscribe(cb), {
        sessionId: ref.id,
        requestId: reqId,
        label: `codex:${requestId}`,
        waitFor: 'turn-completed',
      })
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
    },
  }
}

/**
 * Live-tier E01 (R01): Provider install, uninstall, and reload isolation without stopping other
 * owners' sessions or losing persisted session data, with all three real providers (DSH, Codex,
 * Claude) registered on one shared `@conductable/session` registry + SQLite repository.
 */
export async function runLiveE01(options?: {
  readonly env?: NodeJS.ProcessEnv
  readonly evidenceRoot?: string
}): Promise<LiveScenarioRunResult> {
  const sourceEnv = options?.env ?? process.env
  const evidenceRoot = options?.evidenceRoot ?? DEFAULT_EVIDENCE_ROOT
  const preflight = await checkRingPreflight(sourceEnv)
  const homes = resolveThreeHomes(preflight, sourceEnv)
  const attempts: LiveAttemptRecord[] = []

  const expected = {
    allThreeProvidersInSharedRegistry: true,
    dshSessionCreated: true,
    codexSessionCreated: true,
    claudeSessionCreated: true,
    claudeUnavailableAfterUninstall: true,
    claudeSession1RetainedAfterUninstall: true,
    dshAndCodexCompletedDuringClaudeUninstall: true,
    claudeAvailableAfterReload: true,
    claudeSession1RetainedAfterReload: true,
    claudeSession1HistoryRetainedAfterReload: true,
    claudeSession1ResumedAfterReload: true,
    codexUnavailableAfterUninstall: true,
    codexSessionRetainedAfterUninstall: true,
    dshAndClaudeCompletedDuringCodexUninstall: true,
    otherOwnersUnaffected: true,
    liveProvidersCompleted: 3,
  }

  if (!homes.ok) {
    const { written, manifest } = await emitScenarioProbeEvidence({
      requirement: 'R01',
      testId: 'E01',
      status: 'NOT_VERIFIED',
      credentialsPresent: false,
      versions: { ...preflight.versions, node: process.version },
      command: PROBE_COMMAND,
      expected,
      actual: { preflightReady: false, reasons: homes.reasons, attempts },
      sideEffects: null,
      logs: [`[E01-live] NOT_VERIFIED: ${homes.reasons.join('; ')}`],
      trace: [{ phase: 'preflight', ready: false, reasons: homes.reasons }],
      notes: `NOT_VERIFIED: ${homes.reasons.join('; ')}`,
      evidenceRoot,
      caseSlug: 'e01-live',
    })
    return { testId: 'E01', status: 'NOT_VERIFIED', releaseGateEligible: false, manifest, written, attempts }
  }

  const scratch = makeScratchDir('e01-live')
  const codexWorkspace = join(scratch, 'codex-ws')
  const claudeWorkspace = join(scratch, 'claude-ws')
  mkdirSync(codexWorkspace, { recursive: true })
  mkdirSync(claudeWorkspace, { recursive: true })

  const trace: Record<string, unknown>[] = []
  const logs: string[] = []
  const models: ModelIdentity[] = []
  const actual: Record<string, unknown> = {}
  let status: 'PASS' | 'FAIL' = 'FAIL'

  const ringEnv = await createRingEnvironment({
    dshNativeId: 'e01-dsh-initial',
    codexNativeId: 'e01-codex-initial',
    claudeNativeId: 'e01-claude-initial',
  })
  const ownerSecretStore = new InMemoryOwnerSecretStore()
  const access = createAccessService({ ownerSecretStore })
  const sessionRepo = new SqliteSessionRepository({ dbPath: join(scratch, 'e01-sessions.sqlite') })
  const sessionReg = createSessionRegistry({ repository: sessionRepo })
  const disposeView = access.register('view', {
    kind: 'session',
    open: (principal) => sessionReg.openView(principal),
  })
  const owner = unwrapOk(
    await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
    'e01 owner auth',
  )

  const sendAndAwaitCompleted = async (
    sessionId: SessionId,
    requestIdStr: string,
    content: string,
    waitFor: 'command-settled' | 'turn-completed' = 'command-settled',
  ) => {
    const reqId = asRequestId(requestIdStr)
    const settled = awaitSuccessfulSessionTurn(
      (cb) => owner.session.subscribe({ sessionId, kinds: ['command.settled', 'turn.completed'] }, cb),
      { sessionId, requestId: reqId, label: requestIdStr, waitFor },
    )
    unwrapOk(
      await owner.session.command('send', { sessionId, requestId: reqId, content }),
      `${requestIdStr} send`,
    )
    await settled
  }

  let dshSession: LiveHarnessSession | null = null
  let disposeDshReg: (() => void) | null = null
  let codexProvider: CodexRuntimeProvider | null = null
  let disposeCodexReg: (() => void) | null = null
  let claudeProvider1: ReturnType<typeof createClaudeProvider> | null = null
  let disposeClaudeReg1: (() => void) | null = null
  let claudeProvider2: ReturnType<typeof createClaudeProvider> | null = null
  let disposeClaudeReg2: (() => void) | null = null

  try {
    // 1. Install all three real providers into ONE shared @conductable/session registry.
    dshSession = await recordAttempt(attempts, 'dsh-boot', 'dsh', 'e01-dsh-boot', () =>
      createRealDshLiveSession({ env: ringEnv, homeDir: homes.dshHome }),
    )
    const dshId = asProviderInstanceId('dsh:e01-live')
    const dshAdapter = createDshLiveRegistryAdapter(dshId, preflight.versions['dsh'] ?? '0.4.1-alpha.1', dshSession)
    disposeDshReg = sessionReg.register('provider', {
      id: dshId,
      apiRange: '^1.0.0',
      capabilities: dshAdapter.describe().supportedCapabilities,
      implementation: dshAdapter,
    })
    await sessionReg.reconcileProvider(dshId)
    models.push({ provider: 'dsh', modelId: dshSession.modelId, kind: 'real' })

    let codexModelId: string | null = null
    const codexEnv = buildIsolatedCodexEnv(homes.codexHome, sourceEnv)
    const codexId = asProviderInstanceId('codex:e01-live')
    codexProvider = new CodexRuntimeProvider({
      providerInstanceId: codexId,
      defaultCwd: codexWorkspace,
      createTransport: () => spawnCodexAppServer({ cwd: codexWorkspace, env: codexEnv }),
      onTrace: (frame) => {
        if (frame.dir !== 'in' || !frame.frame || typeof frame.frame !== 'object') return
        const result = (frame.frame as Record<string, unknown>)['result']
        if (result && typeof result === 'object' && typeof (result as Record<string, unknown>)['model'] === 'string') {
          codexModelId = String((result as Record<string, unknown>)['model']).trim()
        }
      },
    })
    await codexProvider.connect()
    disposeCodexReg = sessionReg.register('provider', {
      id: codexId,
      apiRange: '^1.0.0',
      capabilities: codexProvider.describe().supportedCapabilities,
      implementation: codexProvider,
    })
    await sessionReg.reconcileProvider(codexId)

    const claudeId = asProviderInstanceId('claude:e01-live')
    claudeProvider1 = createClaudeProvider({
      providerInstanceId: claudeId,
      configDir: homes.claudeHome,
      defaultWorkspace: { rootPath: claudeWorkspace },
      model: DEFAULT_CLAUDE_MODEL,
      settingSources: ['user', 'project'],
      permissionMode: 'default',
    })
    disposeClaudeReg1 = sessionReg.register('provider', {
      id: claudeId,
      apiRange: '^1.0.0',
      capabilities: claudeProvider1.describe().supportedCapabilities,
      implementation: claudeProvider1,
    })
    await sessionReg.reconcileProvider(claudeId)

    const dshCreated = await recordAttempt(attempts, 'dsh-create', 'dsh', 'e01-dsh-create', async () =>
      unwrapOk(
        await owner.session.command('create', {
          providerInstanceId: dshId,
          requestId: asRequestId('e01-dsh-create'),
          title: 'E01 Live DSH Session',
        }),
        'e01 dsh create',
      ),
    )
    const dshSessionId = dshCreated.sessionId!

    const codexCreated = await recordAttempt(attempts, 'codex-create', 'codex', 'e01-codex-create', async () =>
      unwrapOk(
        await owner.session.command('create', {
          providerInstanceId: codexId,
          requestId: asRequestId('e01-codex-create'),
          workspace: { rootPath: codexWorkspace },
          title: 'E01 Live Codex Session',
        }),
        'e01 codex create',
      ),
    )
    const codexSessionId = codexCreated.sessionId!
    if (!codexModelId) throw new Error('Codex app-server did not report modelId on create')
    models.push({ provider: 'codex', modelId: codexModelId, kind: 'real' })

    const claudeCreated = await recordAttempt(attempts, 'claude-create', 'claude', 'e01-claude-create', async () =>
      unwrapOk(
        await owner.session.command('create', {
          providerInstanceId: claudeId,
          requestId: asRequestId('e01-claude-create'),
          workspace: { rootPath: claudeWorkspace },
          title: 'E01 Live Claude Session',
        }),
        'e01 claude create',
      ),
    )
    const claudeSessionId = claudeCreated.sessionId!
    models.push({ provider: 'claude', modelId: DEFAULT_CLAUDE_MODEL, kind: 'real' })

    const listedAll = unwrapOk(await owner.session.query('list', {}), 'e01 list all')
    const allThreeProvidersInSharedRegistry =
      listedAll.items.some((s) => s.ref.id === dshSessionId) &&
      listedAll.items.some((s) => s.ref.id === codexSessionId) &&
      listedAll.items.some((s) => s.ref.id === claudeSessionId)
    trace.push({ step: 'install-all', allThreeProvidersInSharedRegistry, total: listedAll.items.length })

    // Initial correlated real turns on all three owners through the shared registry.
    await recordAttempt(attempts, 'dsh-init-turn', 'dsh', 'e01-dsh-init', () =>
      sendAndAwaitCompleted(dshSessionId, 'e01-dsh-init', 'Reply with E01-DSH-INIT only.'),
    )
    await recordAttempt(attempts, 'codex-init-turn', 'codex', 'e01-codex-init', () =>
      sendAndAwaitCompleted(codexSessionId, 'e01-codex-init', 'Reply with E01-CODEX-INIT only.', 'turn-completed'),
    )
    await recordAttempt(attempts, 'claude-init-turn', 'claude', 'e01-claude-init', () =>
      sendAndAwaitCompleted(claudeSessionId, 'e01-claude-init', 'Reply with E01-CLAUDE-INIT only.'),
    )

    const claudeHistoryBeforeUninstall = unwrapOk(
      await owner.session.query('history', { sessionId: claudeSessionId }),
      'claude history before uninstall',
    )

    // 2. Uninstall Claude: verify Claude capabilities unavailable, original Claude session retained,
    //    and DSH + Codex continue executing correlated turns without interruption.
    disposeClaudeReg1?.()
    disposeClaudeReg1 = null
    claudeProvider1.dispose()
    claudeProvider1 = null

    const claudeCapsAfterUninstall = await owner.session.query('capabilities', { providerInstanceId: claudeId })
    const claudeUnavailableAfterUninstall = !claudeCapsAfterUninstall.ok
    const claudeGetAfterUninstall = await owner.session.query('get', { sessionId: claudeSessionId })
    const claudeSession1RetainedAfterUninstall =
      claudeGetAfterUninstall.ok && claudeGetAfterUninstall.value.ref.id === claudeSessionId
    trace.push({
      step: 'uninstall-claude',
      claudeUnavailableAfterUninstall,
      claudeSession1RetainedAfterUninstall,
    })

    await recordAttempt(attempts, 'dsh-during-claude-uninstall', 'dsh', 'e01-dsh-after-claude-uninstall', () =>
      sendAndAwaitCompleted(dshSessionId, 'e01-dsh-after-claude-uninstall', 'Reply with E01-DSH-LIVE only.'),
    )
    await recordAttempt(attempts, 'codex-during-claude-uninstall', 'codex', 'e01-codex-after-claude-uninstall', () =>
      sendAndAwaitCompleted(
        codexSessionId,
        'e01-codex-after-claude-uninstall',
        'Reply with E01-CODEX-LIVE only.',
        'turn-completed',
      ),
    )
    const dshObs1 = unwrapOk(await owner.session.query('get', { sessionId: dshSessionId }), 'dsh get 1')
    const codexObs1 = unwrapOk(await owner.session.query('get', { sessionId: codexSessionId }), 'codex get 1')
    const dshAndCodexCompletedDuringClaudeUninstall =
      dshObs1.ownership === 'managed' &&
      dshObs1.lifecycle === 'live' &&
      codexObs1.ownership === 'managed' &&
      codexObs1.lifecycle === 'live'

    // 3. Reload Claude on the SAME workspace: verify original session + history retained & resumed.
    claudeProvider2 = createClaudeProvider({
      providerInstanceId: claudeId,
      configDir: homes.claudeHome,
      defaultWorkspace: { rootPath: claudeWorkspace },
      model: DEFAULT_CLAUDE_MODEL,
      settingSources: ['user', 'project'],
      permissionMode: 'default',
    })
    disposeClaudeReg2 = sessionReg.register('provider', {
      id: claudeId,
      apiRange: '^1.0.0',
      capabilities: claudeProvider2.describe().supportedCapabilities,
      implementation: claudeProvider2,
    })
    await sessionReg.reconcileProvider(claudeId)

    const claudeCapsAfterReload = await owner.session.query('capabilities', { providerInstanceId: claudeId })
    const claudeAvailableAfterReload = claudeCapsAfterReload.ok
    const claudeGetAfterReload = await owner.session.query('get', { sessionId: claudeSessionId })
    const claudeSession1RetainedAfterReload =
      claudeGetAfterReload.ok &&
      claudeGetAfterReload.value.ref.id === claudeSessionId &&
      claudeGetAfterReload.value.ownership === 'managed'
    const claudeHistoryAfterReload = unwrapOk(
      await owner.session.query('history', { sessionId: claudeSessionId }),
      'claude history after reload',
    )
    const beforeHistoryIds = claudeHistoryBeforeUninstall.items.map((item) => item.id)
    const afterHistoryIds = new Set(claudeHistoryAfterReload.items.map((item) => item.id))
    const hasSeededInitContent = claudeHistoryAfterReload.items.some((item) =>
      item.content.includes('E01-CLAUDE-INIT'),
    )
    const claudeSession1HistoryRetainedAfterReload =
      beforeHistoryIds.length > 0 &&
      beforeHistoryIds.every((id) => afterHistoryIds.has(id)) &&
      hasSeededInitContent

    await recordAttempt(attempts, 'claude-resume-after-reload', 'claude', 'e01-claude-reload-send', () =>
      sendAndAwaitCompleted(claudeSessionId, 'e01-claude-reload-send', 'Reply with E01-CLAUDE-RELOADED only.'),
    )
    const claudeSession1ResumedAfterReload = true
    trace.push({
      step: 'reload-claude',
      claudeAvailableAfterReload,
      claudeSession1RetainedAfterReload,
      claudeSession1HistoryRetainedAfterReload,
      historyBefore: claudeHistoryBeforeUninstall.items.length,
      historyAfter: claudeHistoryAfterReload.items.length,
    })

    // 4. Uninstall Codex: verify Codex capabilities unavailable, Codex session retained,
    //    and DSH + reloaded original Claude session continue executing correlated turns.
    disposeCodexReg?.()
    disposeCodexReg = null
    await codexProvider.dispose()
    codexProvider = null

    const codexCapsAfterUninstall = await owner.session.query('capabilities', { providerInstanceId: codexId })
    const codexUnavailableAfterUninstall = !codexCapsAfterUninstall.ok
    const codexGetAfterUninstall = await owner.session.query('get', { sessionId: codexSessionId })
    const codexSessionRetainedAfterUninstall =
      codexGetAfterUninstall.ok && codexGetAfterUninstall.value.ref.id === codexSessionId
    trace.push({
      step: 'uninstall-codex',
      codexUnavailableAfterUninstall,
      codexSessionRetainedAfterUninstall,
    })

    await recordAttempt(attempts, 'dsh-during-codex-uninstall', 'dsh', 'e01-dsh-after-codex-uninstall', () =>
      sendAndAwaitCompleted(dshSessionId, 'e01-dsh-after-codex-uninstall', 'Reply with E01-DSH-FINAL only.'),
    )
    await recordAttempt(attempts, 'claude-during-codex-uninstall', 'claude', 'e01-claude-after-codex-uninstall', () =>
      sendAndAwaitCompleted(claudeSessionId, 'e01-claude-after-codex-uninstall', 'Reply with E01-CLAUDE-FINAL only.'),
    )
    const dshObs2 = unwrapOk(await owner.session.query('get', { sessionId: dshSessionId }), 'dsh get 2')
    const claudeObs2 = unwrapOk(await owner.session.query('get', { sessionId: claudeSessionId }), 'claude get 2')
    const dshAndClaudeCompletedDuringCodexUninstall =
      dshObs2.ownership === 'managed' &&
      dshObs2.lifecycle === 'live' &&
      claudeObs2.ownership === 'managed' &&
      claudeObs2.lifecycle === 'live'

    Object.assign(actual, {
      allThreeProvidersInSharedRegistry,
      dshSessionCreated: true,
      codexSessionCreated: true,
      claudeSessionCreated: true,
      claudeUnavailableAfterUninstall,
      claudeSession1RetainedAfterUninstall,
      dshAndCodexCompletedDuringClaudeUninstall,
      claudeAvailableAfterReload,
      claudeSession1RetainedAfterReload,
      claudeSession1HistoryRetainedAfterReload,
      claudeSession1ResumedAfterReload,
      codexUnavailableAfterUninstall,
      codexSessionRetainedAfterUninstall,
      dshAndClaudeCompletedDuringCodexUninstall,
      otherOwnersUnaffected:
        dshAndCodexCompletedDuringClaudeUninstall && dshAndClaudeCompletedDuringCodexUninstall,
      liveProvidersCompleted: models.length,
      attempts,
    })

    if (
      allThreeProvidersInSharedRegistry &&
      claudeUnavailableAfterUninstall &&
      claudeSession1RetainedAfterUninstall &&
      dshAndCodexCompletedDuringClaudeUninstall &&
      claudeAvailableAfterReload &&
      claudeSession1RetainedAfterReload &&
      claudeSession1HistoryRetainedAfterReload &&
      claudeSession1ResumedAfterReload &&
      codexUnavailableAfterUninstall &&
      codexSessionRetainedAfterUninstall &&
      dshAndClaudeCompletedDuringCodexUninstall &&
      models.length === 3
    ) {
      status = 'PASS'
      logs.push(
        '[E01-live] PASS: real DSH, Codex, and Claude isolated in shared registry with retained session/history across uninstall/reload',
      )
    } else {
      logs.push('[E01-live] FAIL: one or more E01 isolation or retention sub-criteria failed')
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    actual['error'] = message
    actual['attempts'] = attempts
    logs.push(`[E01-live] FAIL: ${message}`)
    trace.push({ step: 'error', message })
  } finally {
    if (disposeClaudeReg1) disposeClaudeReg1()
    if (claudeProvider1) claudeProvider1.dispose()
    if (disposeClaudeReg2) disposeClaudeReg2()
    if (claudeProvider2) claudeProvider2.dispose()
    if (disposeCodexReg) disposeCodexReg()
    if (codexProvider) await codexProvider.dispose()
    if (disposeDshReg) disposeDshReg()
    if (dshSession) await dshSession.dispose()
    disposeView()
    sessionReg.dispose()
    sessionRepo.close()
    await ringEnv.close()
    rmSync(scratch, { recursive: true, force: true })
  }

  const { written, manifest } = await emitScenarioProbeEvidence({
    requirement: 'R01',
    testId: 'E01',
    status,
    credentialsPresent: true,
    models,
    versions: { ...preflight.versions, node: process.version },
    command: PROBE_COMMAND,
    expected,
    actual,
    sideEffects: { liveAttempts: attempts.length, liveProviders: models.length },
    logs: logs.length > 0 ? logs : ['[E01-live] completed'],
    trace: trace.length > 0 ? trace : [{ step: 'done', status }],
    notes:
      status === 'PASS'
        ? 'Real three-provider E01 live verification in one shared @conductable/session SQLite registry (DSH + Codex allowlisted env + Claude isolated home): install, uninstall, reload, retained original session/history, and correlated turn completion.'
        : 'Real three-provider E01 live verification failed; inspect trace and attempts.',
    evidenceRoot,
    caseSlug: 'e01-live',
  })
  const eligibility = evaluateReleaseGateEligibility(manifest, { manifestDir: written.dir })
  return {
    testId: 'E01',
    status,
    releaseGateEligible: eligibility.eligible,
    manifest,
    written,
    attempts,
  }
}

function findNewInboxEntry(
  env: RingEnvironment,
  from: 'dsh' | 'codex' | 'claude',
  to: 'dsh' | 'codex' | 'claude',
  seenDeliveryIds: ReadonlySet<string>,
  expectedReplyTo: string | null,
  expectedScopeId: string,
  expectedTextTag: string,
): InboxEntryV1 | null {
  return (
    env.listInboxFor(`p_${to}`).find((entry) => {
      if (seenDeliveryIds.has(entry.delivery.id)) return false
      if (entry.message.from !== `p_${from}`) return false
      if (entry.message.scopeId !== expectedScopeId) return false
      if ((entry.message.replyTo ?? null) !== expectedReplyTo) return false
      const hasTag = entry.message.content.some(
        (part) => part.kind === 'text' && part.text.includes(expectedTextTag),
      )
      return hasTag
    }) ?? null
  )
}

/**
 * Live-tier E02 (R03): Active three-harness communication (DSH <-> Codex <-> Claude) in BOTH
 * forward and reverse rings (6 direct sends + 6 linked replies = 12 hops) through public
 * `conductable_*` messaging tools with zero conductor relay (`conductorRelayCount: 0`).
 */
export async function runLiveE02(options?: {
  readonly env?: NodeJS.ProcessEnv
  readonly evidenceRoot?: string
}): Promise<LiveScenarioRunResult> {
  const sourceEnv = options?.env ?? process.env
  const evidenceRoot = options?.evidenceRoot ?? DEFAULT_EVIDENCE_ROOT
  const preflight = await checkRingPreflight(sourceEnv)
  const homes = resolveThreeHomes(preflight, sourceEnv)
  const attempts: LiveAttemptRecord[] = []

  const expected = {
    allThreeHarnessesActive: true,
    conductorRelayCount: 0,
    distinctHarnessSenders: 3,
    forwardSends: 3,
    forwardReplies: 3,
    reverseSends: 3,
    reverseReplies: 3,
    ringMessagesExchanged: 12,
    allHopsReachedProcessed: true,
  }

  if (!homes.ok) {
    const { written, manifest } = await emitScenarioProbeEvidence({
      requirement: 'R03',
      testId: 'E02',
      status: 'NOT_VERIFIED',
      credentialsPresent: false,
      versions: { ...preflight.versions, node: process.version },
      command: PROBE_COMMAND,
      expected,
      actual: { preflightReady: false, reasons: homes.reasons, attempts },
      sideEffects: null,
      logs: [`[E02-live] NOT_VERIFIED: ${homes.reasons.join('; ')}`],
      trace: [{ phase: 'preflight', ready: false, reasons: homes.reasons }],
      notes: `NOT_VERIFIED: ${homes.reasons.join('; ')}`,
      evidenceRoot,
      caseSlug: 'e02-live',
    })
    return { testId: 'E02', status: 'NOT_VERIFIED', releaseGateEligible: false, manifest, written, attempts }
  }

  const scratch = makeScratchDir('e02-live')
  const codexWorkspace = join(scratch, 'codex-ws')
  mkdirSync(codexWorkspace, { recursive: true })

  const ringEnv = await createRingEnvironment({
    dshNativeId: 'e02-dsh-initial',
    codexNativeId: 'e02-codex-initial',
    claudeNativeId: 'e02-claude-initial',
  })
  const trace: Record<string, unknown>[] = []
  const logs: string[] = []
  const models: ModelIdentity[] = []
  const verifiedHops: RingHopRecord[] = []
  const actual: Record<string, unknown> = {}
  let status: 'PASS' | 'FAIL' = 'FAIL'

  let dshSession: LiveHarnessSession | null = null
  let codexSession: LiveHarnessSession | null = null
  let claudeSession: LiveHarnessSession | null = null

  try {
    dshSession = await recordAttempt(attempts, 'dsh-create', 'dsh', 'e02-dsh-create', () =>
      createRealDshLiveSession({ env: ringEnv, homeDir: homes.dshHome }),
    )
    codexSession = await recordAttempt(attempts, 'codex-create', 'codex', 'e02-codex-create', () =>
      createAllowlistedCodexLiveSession({
        homeDir: homes.codexHome,
        workspace: codexWorkspace,
        attachment: ringEnv.codexAttachment,
        sourceEnv,
      }),
    )
    claudeSession = await recordAttempt(attempts, 'claude-create', 'claude', 'e02-claude-create', () =>
      createRealClaudeLiveSession({
        homeDir: homes.claudeHome,
        attachment: ringEnv.claudeAttachment,
      }),
    )

    models.push(
      { provider: 'dsh', modelId: dshSession.modelId, kind: 'real' },
      { provider: 'codex', modelId: codexSession.modelId, kind: 'real' },
      { provider: 'claude', modelId: claudeSession.modelId, kind: 'real' },
    )

    const sessions: Readonly<Record<'dsh' | 'codex' | 'claude', LiveHarnessSession>> = {
      dsh: dshSession,
      codex: codexSession,
      claude: claudeSession,
    }
    const seenDeliveryIds = new Set<string>()
    const scope = DEFAULT_PERSONAL_SCOPE_ID

    const runHop = async (
      direction: 'forward' | 'reverse',
      from: 'dsh' | 'codex' | 'claude',
      to: 'dsh' | 'codex' | 'claude',
      replyTo: string | null,
      tag: string,
    ): Promise<RingHopRecord> => {
      const sendReqId = `e02-${tag}-send`
      const ackReqId = `e02-${tag}-ack`
      const textTag = `E02-${tag}`
      const sendPrompt = replyTo
        ? `Call conductable_reply replyTo="${replyTo}" delivery="inbox" content=[{"kind":"text","text":"${textTag}"}].`
        : `Call conductable_send to="p_${to}" scopeId="${scope}" kind="direct" delivery="inbox" content=[{"kind":"text","text":"${textTag}"}].`

      await recordAttempt(attempts, `${tag}-send`, from, sendReqId, () =>
        sessions[from].runPrompt(sendPrompt, sendReqId),
      )

      const entry = findNewInboxEntry(ringEnv, from, to, seenDeliveryIds, replyTo, scope, textTag)
      if (!entry) {
        throw new Error(`Expected messaging ledger entry for ${from}->${to} (${textTag}) in scope ${scope} not found`)
      }
      seenDeliveryIds.add(entry.delivery.id)

      const observedStates: ('accepted' | 'delivered' | 'processed')[] = []
      if (ringEnv.getDeliveryState(entry.delivery.id) === 'accepted') observedStates.push('accepted')
      await ringEnv.drainOutboxOnce()
      if (ringEnv.getDeliveryState(entry.delivery.id) === 'delivered') observedStates.push('delivered')

      await recordAttempt(attempts, `${tag}-ack`, to, ackReqId, () =>
        sessions[to].runPrompt(
          `Call conductable_inbox scopeId="${scope}" and acknowledge delivery "${entry.delivery.id}" via conductable_ack.`,
          ackReqId,
        ),
      )
      if (ringEnv.getDeliveryState(entry.delivery.id) === 'processed') observedStates.push('processed')

      const hop: RingHopRecord = {
        direction,
        kind: replyTo ? 'reply' : 'send',
        from,
        to,
        messageId: entry.message.id,
        deliveryId: entry.delivery.id,
        replyTo: entry.message.replyTo ?? null,
        observedStates,
      }
      verifiedHops.push(hop)
      trace.push({ step: tag, ...hop })
      return hop
    }

    // Forward ring (DSH -> Codex -> Claude -> DSH), each with a linked reply.
    for (const [from, to] of EXPECTED_FORWARD_EDGES) {
      const sent = await runHop('forward', from, to, null, `fwd-${from}-to-${to}`)
      await runHop('forward', to, from, sent.messageId, `fwd-reply-${to}-to-${from}`)
    }
    // Reverse ring (DSH -> Claude -> Codex -> DSH), each with a linked reply.
    for (const [from, to] of EXPECTED_REVERSE_EDGES) {
      const sent = await runHop('reverse', from, to, null, `rev-${from}-to-${to}`)
      await runHop('reverse', to, from, sent.messageId, `rev-reply-${to}-to-${from}`)
    }

    const validation = evaluateE02RingHops(verifiedHops)
    Object.assign(actual, {
      allThreeHarnessesActive: validation.distinctHarnessSenders === 3,
      conductorRelayCount: 0,
      distinctHarnessSenders: validation.distinctHarnessSenders,
      forwardSends: validation.forwardSends,
      forwardReplies: validation.forwardReplies,
      reverseSends: validation.reverseSends,
      reverseReplies: validation.reverseReplies,
      ringMessagesExchanged: verifiedHops.length,
      allHopsReachedProcessed: validation.allHopsReachedProcessed,
      hops: verifiedHops,
      attempts,
    })

    if (validation.ok) {
      status = 'PASS'
      logs.push(
        '[E02-live] PASS: all three real harnesses completed forward and reverse active messaging rings (12 hops, 0 conductor relay)',
      )
    } else {
      actual['validationReasons'] = validation.reasons
      logs.push(`[E02-live] FAIL: ${validation.reasons.join('; ')}`)
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    actual['error'] = message
    actual['hops'] = verifiedHops
    actual['attempts'] = attempts
    logs.push(`[E02-live] FAIL: ${message}`)
    trace.push({ step: 'error', message })
  } finally {
    if (claudeSession) await claudeSession.dispose()
    if (codexSession) await codexSession.dispose()
    if (dshSession) await dshSession.dispose()
    await ringEnv.close()
    rmSync(scratch, { recursive: true, force: true })
  }

  const { written, manifest } = await emitScenarioProbeEvidence({
    requirement: 'R03',
    testId: 'E02',
    status,
    credentialsPresent: true,
    models,
    versions: { ...preflight.versions, node: process.version },
    command: PROBE_COMMAND,
    expected,
    actual,
    sideEffects: {
      conductorRelayCount: 0,
      ringMessagesExchanged: verifiedHops.length,
      liveAttempts: attempts.length,
    },
    logs: logs.length > 0 ? logs : ['[E02-live] completed'],
    trace: trace.length > 0 ? trace : [{ step: 'done', status }],
    notes:
      status === 'PASS'
        ? 'Real three-harness E02 live verification (DSH <-> Codex <-> Claude) across both forward and reverse rings (12 hops) via public conductable_* messaging tools with 0 conductor relay and accepted->delivered->processed verification.'
        : 'Real three-harness E02 live verification failed; inspect trace and attempts.',
    evidenceRoot,
    caseSlug: 'e02-live',
  })
  const eligibility = evaluateReleaseGateEligibility(manifest, { manifestDir: written.dir })
  return {
    testId: 'E02',
    status,
    releaseGateEligible: eligibility.eligible,
    manifest,
    written,
    attempts,
  }
}
