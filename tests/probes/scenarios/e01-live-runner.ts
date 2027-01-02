/**
 * Live-tier E01 runner (R01): three real providers (DSH, Codex allowlisted env, Claude isolated
 * `configDir`) registered on ONE shared `@conductable/session` SQLite registry, verifying install,
 * uninstall, reload, retained original session & history continuity (including post-reload recall
 * without repeating the unique marker), and correlated turn completion.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  asRequestId,
  conductableError,
  nowIsoTimestamp,
  type CommandReceiptV1,
} from '../../../packages/api-v1/src/common/index.js'
import {
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
  type RuntimeEventV1,
  type RuntimeProviderV1,
  type SessionId,
  type SessionObservation,
  type SessionRef,
} from '../../../packages/api-v1/src/session/index.js'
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
import {
  applyIsolatedClaudeProcessEnv,
  assertNotDesignatedClaudeTestHome,
  cloneClaudeAuthToDisposableConfigDir,
} from '../../integration/claude/p0-b-support.mjs'
import { buildIsolatedCodexEnv } from '../codex/codex-env-isolation.mjs'
import { createRealDshLiveSession } from '../ring/dsh-live-session.js'
import type { LiveHarnessSession } from '../ring/live-ring-runner.js'
import { createRingEnvironment } from '../ring/ring-orchestrator.js'
import type { ModelIdentity } from '../support/evidence.js'
import {
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_EVIDENCE_ROOT,
  PROBE_COMMAND,
  createSessionTurnWaiter,
  makeScratchDir,
  preflightThreeHomesIsolated,
  recordAttempt,
  unwrapOk,
  verifyRetainedHistoryContinuity,
  type LiveAttemptRecord,
  type LiveScenarioRunResult,
} from './e01-e02-live-helpers.js'
import { emitScenarioProbeEvidence, evaluateReleaseGateEligibility } from './release-gate.js'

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
      return { requestId: input.requestId, status: 'accepted', data: { sessionRef, nativeState: 'created' } }
    },
    execute: async (ref, command): Promise<CommandReceiptV1> => {
      if (ref.id !== sessionRef.id) {
        return { requestId: command.requestId, status: 'rejected', error: conductableError('NOT_FOUND', 'Unknown session') }
      }
      if (command.kind !== 'send') {
        return { requestId: command.requestId, status: 'rejected', error: conductableError('UNSUPPORTED', `Unsupported ${command.kind}`) }
      }
      const execution = { providerInstanceId, nativeExecutionId: command.requestId, turnId: command.requestId, generation: 1 }
      void dshSession
        .runPrompt(command.content, command.requestId)
        .then(() => {
          emit({ kind: 'turn.completed', sessionRef, execution, outcome: 'completed' })
          emit({ kind: 'command.settled', sessionRef, requestId: command.requestId, execution, outcome: 'completed' })
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err)
          emit({ kind: 'turn.completed', sessionRef, execution, outcome: 'failed' })
          emit({
            kind: 'command.settled',
            sessionRef,
            requestId: command.requestId,
            execution,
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

/** Runs live three-harness E01 over isolated test homes and emits release-gate evidence. */
export async function runLiveE01(options?: {
  readonly env?: NodeJS.ProcessEnv
  readonly evidenceRoot?: string
}): Promise<LiveScenarioRunResult> {
  const sourceEnv = options?.env ?? process.env
  const evidenceRoot = options?.evidenceRoot ?? DEFAULT_EVIDENCE_ROOT
  const preflight = preflightThreeHomesIsolated(sourceEnv)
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
    claudeSession1HistoryContinuityVerified: true,
    claudeSession1RecalledMarkerAfterReload: true,
    codexUnavailableAfterUninstall: true,
    codexSessionRetainedAfterUninstall: true,
    dshAndClaudeCompletedDuringCodexUninstall: true,
    otherOwnersUnaffected: true,
    liveProvidersCompleted: 3,
  }

  if (!preflight.ok) {
    const { written, manifest } = await emitScenarioProbeEvidence({
      requirement: 'R01',
      testId: 'E01',
      status: 'NOT_VERIFIED',
      credentialsPresent: false,
      versions: { ...preflight.versions, node: process.version },
      command: PROBE_COMMAND,
      expected,
      actual: { preflightReady: false, reasons: preflight.reasons, attempts },
      sideEffects: null,
      logs: [`[E01-live] NOT_VERIFIED: ${preflight.reasons.join('; ')}`],
      trace: [{ phase: 'preflight', ready: false, reasons: preflight.reasons }],
      notes: `NOT_VERIFIED: ${preflight.reasons.join('; ')}`,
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
  const access = createAccessService({ ownerSecretStore: new InMemoryOwnerSecretStore() })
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
    const waiter = createSessionTurnWaiter(
      (cb) => owner.session.subscribe({ sessionId, kinds: ['command.settled', 'turn.completed'] }, cb),
      { sessionId, requestId: reqId, label: requestIdStr, waitFor },
    )
    try {
      unwrapOk(await owner.session.command('send', { sessionId, requestId: reqId, content }), `${requestIdStr} send`)
      await waiter.promise
    } finally {
      waiter.cancel()
    }
  }

  let dshSession: LiveHarnessSession | null = null
  let disposeDshReg: (() => void) | null = null
  let codexProvider: CodexRuntimeProvider | null = null
  let disposeCodexReg: (() => void) | null = null
  let claudeDisposable: ReturnType<typeof cloneClaudeAuthToDisposableConfigDir> | null = null
  let restoreClaudeEnv: (() => void) | null = null
  let claudeProvider1: ReturnType<typeof createClaudeProvider> | null = null
  let disposeClaudeReg1: (() => void) | null = null
  let claudeProvider2: ReturnType<typeof createClaudeProvider> | null = null
  let disposeClaudeReg2: (() => void) | null = null

  try {
    dshSession = await recordAttempt(attempts, 'dsh-boot', 'dsh', 'e01-dsh-boot', () =>
      createRealDshLiveSession({ env: ringEnv, homeDir: preflight.dshHome }),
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
    const codexEnv = buildIsolatedCodexEnv(preflight.codexHome, sourceEnv)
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

    claudeDisposable = cloneClaudeAuthToDisposableConfigDir(preflight.claudeHome, undefined, sourceEnv)
    assertNotDesignatedClaudeTestHome(claudeDisposable.configDir, sourceEnv)
    restoreClaudeEnv = applyIsolatedClaudeProcessEnv(claudeDisposable.configDir, sourceEnv)

    const claudeId = asProviderInstanceId('claude:e01-live')
    claudeProvider1 = createClaudeProvider({
      providerInstanceId: claudeId,
      configDir: claudeDisposable.configDir,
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

    const dshSessionId = (
      await recordAttempt(attempts, 'dsh-create', 'dsh', 'e01-dsh-create', async () =>
        unwrapOk(
          await owner.session.command('create', {
            providerInstanceId: dshId,
            requestId: asRequestId('e01-dsh-create'),
            title: 'E01 Live DSH Session',
          }),
          'e01 dsh create',
        ),
      )
    ).sessionId!

    const codexSessionId = (
      await recordAttempt(attempts, 'codex-create', 'codex', 'e01-codex-create', async () =>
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
    ).sessionId!
    if (!codexModelId) throw new Error('Codex app-server did not report modelId on create')
    models.push({ provider: 'codex', modelId: codexModelId, kind: 'real' })

    const claudeSessionId = (
      await recordAttempt(attempts, 'claude-create', 'claude', 'e01-claude-create', async () =>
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
    ).sessionId!
    models.push({ provider: 'claude', modelId: DEFAULT_CLAUDE_MODEL, kind: 'real' })

    const listedAll = unwrapOk(await owner.session.query('list', {}), 'e01 list all')
    const allThreeProvidersInSharedRegistry =
      listedAll.items.some((s) => s.ref.id === dshSessionId) &&
      listedAll.items.some((s) => s.ref.id === codexSessionId) &&
      listedAll.items.some((s) => s.ref.id === claudeSessionId)

    // Unique per-run marker seeded into Claude's initial turn for post-reload recall verification.
    const uniqueClaudeMarker = `E01-CLAUDE-MARKER-${randomUUID().slice(0, 8).toUpperCase()}`
    await recordAttempt(attempts, 'dsh-init-turn', 'dsh', 'e01-dsh-init', () =>
      sendAndAwaitCompleted(dshSessionId, 'e01-dsh-init', 'Reply with E01-DSH-INIT only.'),
    )
    await recordAttempt(attempts, 'codex-init-turn', 'codex', 'e01-codex-init', () =>
      sendAndAwaitCompleted(codexSessionId, 'e01-codex-init', 'Reply with E01-CODEX-INIT only.', 'turn-completed'),
    )
    await recordAttempt(attempts, 'claude-init-turn', 'claude', 'e01-claude-init', () =>
      sendAndAwaitCompleted(
        claudeSessionId,
        'e01-claude-init',
        `Remember this exact secret token for later in this session: ${uniqueClaudeMarker}. Reply with ACK only.`,
      ),
    )
    const claudeHistoryBefore = unwrapOk(
      await owner.session.query('history', { sessionId: claudeSessionId }),
      'claude history before uninstall',
    ).items

    // Uninstall Claude while DSH and Codex stay live.
    disposeClaudeReg1?.()
    disposeClaudeReg1 = null
    claudeProvider1.dispose()
    claudeProvider1 = null

    const claudeUnavailableAfterUninstall = !(
      await owner.session.query('capabilities', { providerInstanceId: claudeId })
    ).ok
    const claudeGetAfterUninstall = await owner.session.query('get', { sessionId: claudeSessionId })
    const claudeSession1RetainedAfterUninstall =
      claudeGetAfterUninstall.ok && claudeGetAfterUninstall.value.ref.id === claudeSessionId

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

    // Reload Claude on the SAME workspace & disposable config dir; verify retained session/history AND marker recall without repeating marker.
    claudeProvider2 = createClaudeProvider({
      providerInstanceId: claudeId,
      configDir: claudeDisposable.configDir,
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

    const claudeAvailableAfterReload = (
      await owner.session.query('capabilities', { providerInstanceId: claudeId })
    ).ok
    const claudeGetAfterReload = await owner.session.query('get', { sessionId: claudeSessionId })
    const claudeSession1RetainedAfterReload =
      claudeGetAfterReload.ok &&
      claudeGetAfterReload.value.ref.id === claudeSessionId &&
      claudeGetAfterReload.value.ownership === 'managed'

    const claudeHistoryOnReload = unwrapOk(
      await owner.session.query('history', { sessionId: claudeSessionId }),
      'claude history on reload',
    ).items
    const historyCheckOnReload = verifyRetainedHistoryContinuity(
      claudeHistoryBefore,
      claudeHistoryOnReload,
      uniqueClaudeMarker,
    )

    // Recall prompt intentionally OMITS uniqueClaudeMarker to prove true native session resume.
    await recordAttempt(attempts, 'claude-recall-after-reload', 'claude', 'e01-claude-reload-recall', () =>
      sendAndAwaitCompleted(
        claudeSessionId,
        'e01-claude-reload-recall',
        'What was the exact E01-CLAUDE-MARKER token from my first message in this session? Reply with the token only.',
      ),
    )
    const claudeHistoryAfterRecall = unwrapOk(
      await owner.session.query('history', { sessionId: claudeSessionId }),
      'claude history after recall',
    ).items
    const recallCheck = verifyRetainedHistoryContinuity(
      claudeHistoryBefore,
      claudeHistoryAfterRecall,
      uniqueClaudeMarker,
      { requireRecallAfterIds: claudeHistoryOnReload.map((i) => i.id) },
    )
    trace.push({
      step: 'reload-claude',
      historyCheckOnReload,
      recallCheck,
    })

    // Uninstall Codex while DSH and reloaded original Claude session stay live.
    disposeCodexReg?.()
    disposeCodexReg = null
    await codexProvider.dispose()
    codexProvider = null

    const codexUnavailableAfterUninstall = !(
      await owner.session.query('capabilities', { providerInstanceId: codexId })
    ).ok
    const codexGetAfterUninstall = await owner.session.query('get', { sessionId: codexSessionId })
    const codexSessionRetainedAfterUninstall =
      codexGetAfterUninstall.ok && codexGetAfterUninstall.value.ref.id === codexSessionId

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
      claudeSession1HistoryContinuityVerified: historyCheckOnReload.ok,
      claudeSession1RecalledMarkerAfterReload: recallCheck.ok,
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
      historyCheckOnReload.ok &&
      recallCheck.ok &&
      codexUnavailableAfterUninstall &&
      codexSessionRetainedAfterUninstall &&
      dshAndClaudeCompletedDuringCodexUninstall &&
      models.length === 3
    ) {
      status = 'PASS'
      logs.push('[E01-live] PASS: shared-registry isolation, history continuity, and post-reload recall verified')
    } else {
      logs.push('[E01-live] FAIL: one or more E01 isolation or continuity sub-criteria failed')
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    actual['error'] = message
    actual['attempts'] = attempts
    logs.push(`[E01-live] FAIL: ${message}`)
    trace.push({ step: 'error', message })
  } finally {
    try {
      if (disposeClaudeReg1) disposeClaudeReg1()
      if (claudeProvider1) claudeProvider1.dispose()
      if (disposeClaudeReg2) disposeClaudeReg2()
      if (claudeProvider2) claudeProvider2.dispose()
    } finally {
      try {
        restoreClaudeEnv?.()
      } finally {
        claudeDisposable?.dispose()
      }
    }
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
        ? 'Real three-provider E01 live verification in one shared @conductable/session SQLite registry: install, uninstall, reload, retained original session/history continuity, and post-reload marker recall.'
        : 'Real three-provider E01 live verification failed; inspect trace and attempts.',
    evidenceRoot,
    caseSlug: 'e01-live',
  })
  const eligibility = evaluateReleaseGateEligibility(manifest, { manifestDir: written.dir })
  return { testId: 'E01', status, releaseGateEligible: eligibility.eligible, manifest, written, attempts }
}
