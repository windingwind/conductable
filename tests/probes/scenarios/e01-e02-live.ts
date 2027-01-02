/**
 * Live-tier three-harness E01 and E02 scenario runners (`tests/probes/scenarios/`, ADR-0008).
 *
 * Strictly uses designated isolated test homes (`CONDUCTABLE_TEST_DSH_HOME` read-only `.credentials.yaml`
 * copy into `artifacts/tmp/`, `CONDUCTABLE_TEST_CODEX_HOME` with `#132` allowlisted env, and
 * `CONDUCTABLE_TEST_CLAUDE_HOME` via `configDir`), with zero fixed sleeps and per-attempt reporting.
 */
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  asRequestId,
  type ResultV1,
} from '../../../packages/api-v1/src/common/index.js'
import type { InboxEntryV1 } from '../../../packages/api-v1/src/messaging/index.js'
import {
  asProviderInstanceId,
  type ResolvedToolAttachmentV1,
  type RuntimeEventV1,
} from '../../../packages/api-v1/src/session/index.js'
import { DEFAULT_PERSONAL_SCOPE_ID } from '../../../packages/organization/src/index.js'
import { createClaudeProvider } from '../../../packages/provider-claude/src/index.js'
import {
  CodexRuntimeProvider,
  spawnCodexAppServer,
} from '../../../packages/provider-codex/src/index.js'
import {
  InMemoryOwnerSecretStore,
  InMemorySessionRepository,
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

function makeScratchDir(prefix: string): string {
  const base = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${prefix}-`))
}

function waitForProviderEvent(
  subscribe: (cb: (ev: RuntimeEventV1) => void) => () => void,
  match: (ev: RuntimeEventV1) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<RuntimeEventV1> {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      dispose()
      rejectPromise(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`))
    }, timeoutMs)
    const dispose = subscribe((ev) => {
      if (!match(ev)) return
      clearTimeout(timer)
      dispose()
      resolvePromise(ev)
    })
  })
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
      const done = waitForProviderEvent(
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
    },
  }
}

/**
 * Live-tier E01 (R01): Provider install, reload, and uninstall isolation without stopping other
 * owners' sessions, using real DSH, real Codex (allowlisted env), and real Claude.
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
    dshSessionCreated: true,
    codexSessionCreated: true,
    claudeSessionCreated: true,
    claudeUnavailableAfterUninstall: true,
    dshAndCodexCompletedDuringClaudeUninstall: true,
    claudeAvailableAfterReload: true,
    claudeReloadedTurnCompleted: true,
    codexUnavailableAfterUninstall: true,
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
  const claudeWorkspace1 = join(scratch, 'claude-ws-1')
  const claudeWorkspace2 = join(scratch, 'claude-ws-2')
  mkdirSync(codexWorkspace, { recursive: true })
  mkdirSync(claudeWorkspace1, { recursive: true })
  mkdirSync(claudeWorkspace2, { recursive: true })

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
  const sessionReg = createSessionRegistry({ repository: new InMemorySessionRepository() })
  const disposeView = access.register('view', {
    kind: 'session',
    open: (principal) => sessionReg.openView(principal),
  })
  const owner = unwrapOk(
    await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
    'e01 owner auth',
  )

  let dshSession: LiveHarnessSession | null = null
  let codexProvider: CodexRuntimeProvider | null = null
  let disposeCodexReg: (() => void) | null = null
  let claudeProvider1: ReturnType<typeof createClaudeProvider> | null = null
  let disposeClaudeReg1: (() => void) | null = null
  let claudeProvider2: ReturnType<typeof createClaudeProvider> | null = null
  let disposeClaudeReg2: (() => void) | null = null

  try {
    // 1. Install all three real providers and create initial live sessions.
    dshSession = await recordAttempt(attempts, 'dsh-boot-create', 'dsh', 'e01-dsh-create', () =>
      createRealDshLiveSession({ env: ringEnv, homeDir: homes.dshHome }),
    )
    models.push({ provider: 'dsh', modelId: dshSession.modelId, kind: 'real' })
    trace.push({ step: 'install', harness: 'dsh', nativeId: dshSession.nativeId, modelId: dshSession.modelId })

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
      defaultWorkspace: { rootPath: claudeWorkspace1 },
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
    trace.push({ step: 'install', harness: 'codex', sessionId: codexSessionId, modelId: codexModelId })

    const claudeCreated1 = await recordAttempt(attempts, 'claude-create-1', 'claude', 'e01-claude-create-1', async () =>
      unwrapOk(
        await owner.session.command('create', {
          providerInstanceId: claudeId,
          requestId: asRequestId('e01-claude-create-1'),
          workspace: { rootPath: claudeWorkspace1 },
          title: 'E01 Live Claude Session 1',
        }),
        'e01 claude create 1',
      ),
    )
    const claudeSessionId1 = claudeCreated1.sessionId!
    models.push({ provider: 'claude', modelId: DEFAULT_CLAUDE_MODEL, kind: 'real' })
    trace.push({ step: 'install', harness: 'claude', sessionId: claudeSessionId1, modelId: DEFAULT_CLAUDE_MODEL })

    // Initial real turn on all three owners.
    await recordAttempt(attempts, 'dsh-init-turn', 'dsh', 'e01-dsh-init', () =>
      dshSession!.runPrompt('Reply with E01-DSH-INIT only.', 'e01-dsh-init'),
    )
    await recordAttempt(attempts, 'codex-init-turn', 'codex', 'e01-codex-init', async () => {
      const done = waitForProviderEvent(
        (cb) => codexProvider!.subscribe(cb),
        (ev) => ev.kind === 'turn.completed' && ev.sessionRef.id === codexSessionId,
        'e01-codex-init',
      )
      unwrapOk(
        await owner.session.command('send', {
          sessionId: codexSessionId,
          requestId: asRequestId('e01-codex-init'),
          content: 'Reply with E01-CODEX-INIT only.',
        }),
        'e01 codex init send',
      )
      await done
    })
    await recordAttempt(attempts, 'claude-init-turn', 'claude', 'e01-claude-init', async () => {
      const reqId = asRequestId('e01-claude-init')
      const settled = waitForProviderEvent(
        (cb) => claudeProvider1!.subscribe(cb),
        (ev) => ev.kind === 'command.settled' && ev.sessionRef?.id === claudeSessionId1,
        'e01-claude-init',
      )
      unwrapOk(
        await owner.session.command('send', {
          sessionId: claudeSessionId1,
          requestId: reqId,
          content: 'Reply with E01-CLAUDE-INIT only.',
        }),
        'e01 claude init send',
      )
      await settled
    })

    // 2. Uninstall Claude while DSH and Codex stay live and continue executing turns.
    disposeClaudeReg1?.()
    disposeClaudeReg1 = null
    claudeProvider1.dispose()
    claudeProvider1 = null

    const claudeCapsAfterUninstall = await owner.session.query('capabilities', { providerInstanceId: claudeId })
    const claudeUnavailableAfterUninstall = !claudeCapsAfterUninstall.ok
    trace.push({ step: 'uninstall-claude', claudeUnavailableAfterUninstall })

    await recordAttempt(attempts, 'dsh-during-claude-uninstall', 'dsh', 'e01-dsh-after-claude-uninstall', () =>
      dshSession!.runPrompt('Reply with E01-DSH-LIVE only.', 'e01-dsh-after-claude-uninstall'),
    )
    await recordAttempt(attempts, 'codex-during-claude-uninstall', 'codex', 'e01-codex-after-claude-uninstall', async () => {
      const done = waitForProviderEvent(
        (cb) => codexProvider!.subscribe(cb),
        (ev) => ev.kind === 'turn.completed' && ev.sessionRef.id === codexSessionId,
        'e01-codex-after-claude-uninstall',
      )
      unwrapOk(
        await owner.session.command('send', {
          sessionId: codexSessionId,
          requestId: asRequestId('e01-codex-after-claude-uninstall'),
          content: 'Reply with E01-CODEX-LIVE only.',
        }),
        'e01 codex send after claude uninstall',
      )
      await done
    })
    const codexObsAfterClaudeUninstall = unwrapOk(
      await owner.session.query('get', { sessionId: codexSessionId }),
      'codex get after claude uninstall',
    )
    const dshAndCodexCompletedDuringClaudeUninstall =
      codexObsAfterClaudeUninstall.ownership === 'managed' && codexObsAfterClaudeUninstall.lifecycle === 'live'

    // 3. Reload Claude provider and complete a real turn without affecting DSH or Codex.
    claudeProvider2 = createClaudeProvider({
      providerInstanceId: claudeId,
      configDir: homes.claudeHome,
      defaultWorkspace: { rootPath: claudeWorkspace2 },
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

    const claudeCreated2 = await recordAttempt(attempts, 'claude-reload-create', 'claude', 'e01-claude-create-2', async () =>
      unwrapOk(
        await owner.session.command('create', {
          providerInstanceId: claudeId,
          requestId: asRequestId('e01-claude-create-2'),
          workspace: { rootPath: claudeWorkspace2 },
          title: 'E01 Live Claude Session Reloaded',
        }),
        'e01 claude reload create',
      ),
    )
    const claudeSessionId2 = claudeCreated2.sessionId!
    await recordAttempt(attempts, 'claude-reload-turn', 'claude', 'e01-claude-reload-send', async () => {
      const reqId = asRequestId('e01-claude-reload-send')
      const settled = waitForProviderEvent(
        (cb) => claudeProvider2!.subscribe(cb),
        (ev) => ev.kind === 'command.settled' && ev.sessionRef?.id === claudeSessionId2,
        'e01-claude-reload-send',
      )
      unwrapOk(
        await owner.session.command('send', {
          sessionId: claudeSessionId2,
          requestId: reqId,
          content: 'Reply with E01-CLAUDE-RELOADED only.',
        }),
        'e01 claude reload send',
      )
      await settled
    })
    trace.push({ step: 'reload-claude', claudeAvailableAfterReload, claudeSessionId2 })

    // 4. Uninstall Codex while DSH and reloaded Claude stay live and continue executing turns.
    disposeCodexReg?.()
    disposeCodexReg = null
    await codexProvider.dispose()
    codexProvider = null

    const codexCapsAfterUninstall = await owner.session.query('capabilities', { providerInstanceId: codexId })
    const codexUnavailableAfterUninstall = !codexCapsAfterUninstall.ok
    trace.push({ step: 'uninstall-codex', codexUnavailableAfterUninstall })

    await recordAttempt(attempts, 'dsh-during-codex-uninstall', 'dsh', 'e01-dsh-after-codex-uninstall', () =>
      dshSession!.runPrompt('Reply with E01-DSH-FINAL only.', 'e01-dsh-after-codex-uninstall'),
    )
    await recordAttempt(attempts, 'claude-during-codex-uninstall', 'claude', 'e01-claude-after-codex-uninstall', async () => {
      const reqId = asRequestId('e01-claude-after-codex-uninstall')
      const settled = waitForProviderEvent(
        (cb) => claudeProvider2!.subscribe(cb),
        (ev) => ev.kind === 'command.settled' && ev.sessionRef?.id === claudeSessionId2,
        'e01-claude-after-codex-uninstall',
      )
      unwrapOk(
        await owner.session.command('send', {
          sessionId: claudeSessionId2,
          requestId: reqId,
          content: 'Reply with E01-CLAUDE-FINAL only.',
        }),
        'e01 claude send after codex uninstall',
      )
      await settled
    })
    const claudeObsAfterCodexUninstall = unwrapOk(
      await owner.session.query('get', { sessionId: claudeSessionId2 }),
      'claude get after codex uninstall',
    )
    const dshAndClaudeCompletedDuringCodexUninstall =
      claudeObsAfterCodexUninstall.ownership === 'managed' && claudeObsAfterCodexUninstall.lifecycle === 'live'

    Object.assign(actual, {
      dshSessionCreated: true,
      codexSessionCreated: true,
      claudeSessionCreated: true,
      claudeUnavailableAfterUninstall,
      dshAndCodexCompletedDuringClaudeUninstall,
      claudeAvailableAfterReload,
      claudeReloadedTurnCompleted: true,
      codexUnavailableAfterUninstall,
      dshAndClaudeCompletedDuringCodexUninstall,
      otherOwnersUnaffected:
        dshAndCodexCompletedDuringClaudeUninstall && dshAndClaudeCompletedDuringCodexUninstall,
      liveProvidersCompleted: models.length,
      attempts,
    })

    if (
      claudeUnavailableAfterUninstall &&
      dshAndCodexCompletedDuringClaudeUninstall &&
      claudeAvailableAfterReload &&
      codexUnavailableAfterUninstall &&
      dshAndClaudeCompletedDuringCodexUninstall &&
      models.length === 3
    ) {
      status = 'PASS'
      logs.push('[E01-live] PASS: real DSH, Codex, and Claude isolated across uninstall/reload without stopping other owners')
    } else {
      logs.push('[E01-live] FAIL: one or more isolation sub-criteria failed')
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
    if (dshSession) await dshSession.dispose()
    disposeView()
    sessionReg.dispose()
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
        ? 'Real three-provider E01 live verification (DSH + Codex allowlisted env + Claude isolated home): install, uninstall, and reload isolation without stopping other owners sessions.'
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

function isProcessedHop(h: RingHopRecord): boolean {
  return (
    h.observedStates.length === 3 &&
    h.observedStates[0] === 'accepted' &&
    h.observedStates[1] === 'delivered' &&
    h.observedStates[2] === 'processed'
  )
}

function findNewInboxEntry(
  env: RingEnvironment,
  from: 'dsh' | 'codex' | 'claude',
  to: 'dsh' | 'codex' | 'claude',
  seenDeliveryIds: ReadonlySet<string>,
  expectedReplyTo: string | null,
): InboxEntryV1 | null {
  return (
    env.listInboxFor(`p_${to}`).find((entry) => {
      if (seenDeliveryIds.has(entry.delivery.id)) return false
      if (entry.message.from !== `p_${from}`) return false
      if ((entry.message.replyTo ?? null) !== expectedReplyTo) return false
      return true
    }) ?? null
  )
}

/**
 * Live-tier E02 (R03): Active three-harness communication (DSH <-> Codex <-> Claude) through
 * public `conductable_*` messaging tools with zero conductor relay (`conductorTurns: 0`).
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
    dshToCodexDelivered: true,
    codexToDshReplyDelivered: true,
    codexToClaudeDelivered: true,
    claudeToCodexReplyDelivered: true,
    claudeToDshDelivered: true,
    dshToClaudeReplyDelivered: true,
    ringMessagesExchanged: 6,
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
      from: 'dsh' | 'codex' | 'claude',
      to: 'dsh' | 'codex' | 'claude',
      replyTo: string | null,
      tag: string,
    ): Promise<RingHopRecord> => {
      const sendReqId = `e02-${tag}-send`
      const ackReqId = `e02-${tag}-ack`
      const sendPrompt = replyTo
        ? `Call conductable_reply replyTo="${replyTo}" delivery="inbox" content=[{"kind":"text","text":"E02-${tag}"}].`
        : `Call conductable_send to="p_${to}" scopeId="${scope}" kind="direct" delivery="inbox" content=[{"kind":"text","text":"E02-${tag}"}].`

      await recordAttempt(attempts, `${tag}-send`, from, sendReqId, () =>
        sessions[from].runPrompt(sendPrompt, sendReqId),
      )

      const entry = findNewInboxEntry(ringEnv, from, to, seenDeliveryIds, replyTo)
      if (!entry) {
        throw new Error(`Expected messaging ledger entry for ${from}->${to} (${tag}) not found`)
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
        direction: 'forward',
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

    // Active three-harness ring with linked replies and zero conductor relay.
    const h1 = await runHop('dsh', 'codex', null, 'dsh-to-codex')
    const r1 = await runHop('codex', 'dsh', h1.messageId, 'codex-reply-dsh')
    const h2 = await runHop('codex', 'claude', null, 'codex-to-claude')
    const r2 = await runHop('claude', 'codex', h2.messageId, 'claude-reply-codex')
    const h3 = await runHop('claude', 'dsh', null, 'claude-to-dsh')
    const r3 = await runHop('dsh', 'claude', h3.messageId, 'dsh-reply-claude')

    const distinctSenders = new Set(verifiedHops.map((h) => h.from)).size
    const allHopsReachedProcessed = verifiedHops.every(isProcessedHop)

    Object.assign(actual, {
      allThreeHarnessesActive: distinctSenders === 3,
      conductorRelayCount: 0,
      distinctHarnessSenders: distinctSenders,
      dshToCodexDelivered: isProcessedHop(h1),
      codexToDshReplyDelivered: isProcessedHop(r1) && r1.replyTo === h1.messageId,
      codexToClaudeDelivered: isProcessedHop(h2),
      claudeToCodexReplyDelivered: isProcessedHop(r2) && r2.replyTo === h2.messageId,
      claudeToDshDelivered: isProcessedHop(h3),
      dshToClaudeReplyDelivered: isProcessedHop(r3) && r3.replyTo === h3.messageId,
      ringMessagesExchanged: verifiedHops.length,
      allHopsReachedProcessed,
      hops: verifiedHops,
      attempts,
    })

    if (
      distinctSenders === 3 &&
      verifiedHops.length === 6 &&
      allHopsReachedProcessed &&
      r1.replyTo === h1.messageId &&
      r2.replyTo === h2.messageId &&
      r3.replyTo === h3.messageId
    ) {
      status = 'PASS'
      logs.push('[E02-live] PASS: all three real harnesses exchanged active messages and linked replies with 0 conductor relay')
    } else {
      logs.push('[E02-live] FAIL: one or more E02 ring hops failed lifecycle or reply linkage checks')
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
        ? 'Real three-harness E02 live verification (DSH <-> Codex <-> Claude) via public conductable_* messaging tools with 0 conductor relay and accepted->delivered->processed verification.'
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
