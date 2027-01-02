/**
 * Live `mode=real` E03 scenario runner (`R02`, `R04`, `R08`; spec pp.19, 27, 36–37; ADR-0008).
 *
 * Drives the 4-level acyclic organization hierarchy (`Root -> Lead -> Sublead -> Worker`),
 * cycle refusal (`CONFLICT`), cross-group membership (`scope_alpha` + `scope_beta`), independent
 * reporting route to a human auditor (and unroutable `deadLetter`), bounded grant expiry and
 * scoped revocation, unauthorized org-mutation refusal (`FORBIDDEN`), and a real coordination
 * task + independent report + explicit completion across all three real providers (DSH, Codex,
 * Claude Code) over real SQLite-backed `@conductable/{session,organization,coordination,agent-tools}`.
 *
 * Strict D309 credential isolation:
 * - Never boots or writes directly in `~/.dsh`, `~/.codex`, `~/.claude`, or any D309 test home.
 * - DSH: disposable `0700` isolated host with read-only `0600` `.credentials.yaml` copy (`createRealDshLiveSession`).
 * - Codex: disposable `0700` `CODEX_HOME` with read-only `0600` `auth.json` (+ optional `config.toml`) copy.
 * - Claude: `#215`'s `cloneClaudeAuthToDisposableConfigDir` (`0700` dir, `0600` auth files) +
 *   `assertNotDesignatedClaudeTestHome` + `applyIsolatedClaudeProcessEnv`, disposed in `finally`.
 * - Fails closed (`NOT_VERIFIED`, `credentialsPresent: false`) when any test home is missing.
 */
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from 'node:fs'
import { join, resolve, sep } from 'node:path'
import {
  asIsoTimestamp,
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
import type { EndpointRef, ParticipantId } from '../../../packages/api-v1/src/organization/index.js'
import { AGENT_TOOLS_DSH_INGRESS_ID } from '../../../packages/agent-tools/src/index.js'
import {
  CoordinationRepository,
  createCoordinationRuntime,
  openCoordinationDb,
} from '../../../packages/coordination/src/index.js'
import {
  DEFAULT_PERSONAL_SCOPE_ID,
  OrganizationRepository,
  createOrganizationRuntime,
  openOrganizationDb,
} from '../../../packages/organization/src/index.js'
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
import type { ModelIdentity, ProbeEvidenceManifest, WrittenProbeEvidence } from '../support/evidence.js'
import {
  HarnessIsolationError,
  assertNotOwnerHarnessHome,
  resolveCanonicalPath,
} from '../support/isolation.js'
import {
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_EVIDENCE_ROOT,
  createSessionTurnWaiter,
  makeScratchDir,
  preflightThreeHomesIsolated,
  recordAttempt,
  unwrapOk,
  type LiveAttemptRecord,
} from './e01-e02-live-helpers.js'
import { emitScenarioProbeEvidence, evaluateReleaseGateEligibility } from './release-gate.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const CODEX_AUTH_FILES = ['auth.json', 'config.toml'] as const

export const E03_LIVE_COMMAND =
  'CONDUCTABLE_TEST_DSH_HOME=<TEST_DSH_HOME> CONDUCTABLE_TEST_CODEX_HOME=<TEST_CODEX_HOME> CONDUCTABLE_TEST_CLAUDE_HOME=<TEST_CLAUDE_HOME> pnpm test:probes tests/probes/scenarios/e03-live.probe.test.ts'

export interface LiveE03RunOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly evidenceRoot?: string
}

export interface LiveE03RunResult {
  readonly testId: 'E03'
  readonly status: 'PASS' | 'NOT_VERIFIED' | 'FAIL'
  readonly releaseGateEligible: boolean
  readonly manifest: ProbeEvidenceManifest
  readonly written: WrittenProbeEvidence
  readonly attempts: readonly LiveAttemptRecord[]
}

export interface DisposableCodexHomeClone {
  readonly codexHome: string
  readonly copiedFiles: readonly string[]
  dispose(): void
}

function isSameOrInside(candidate: string, base: string): boolean {
  return candidate === base || candidate.startsWith(base + sep)
}

/**
 * Clones ONLY regular non-symlink Codex auth/config files (`auth.json`, optional `config.toml`)
 * into a fresh mode-`0700` directory under `artifacts/tmp/` with mode `0600` files, rejecting
 * `~/.codex` and any direct use of `CONDUCTABLE_TEST_CODEX_HOME`.
 */
export function cloneCodexAuthToDisposableHome(
  sourceCodexHome: string,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): DisposableCodexHomeClone {
  const canonicalSource = assertNotOwnerHarnessHome(sourceCodexHome, 'codex')
  const tmpBase = join(REPO_ROOT, 'artifacts', 'tmp', 'disposable-codex-home')
  mkdirSync(tmpBase, { recursive: true })
  const destDir = mkdtempSync(join(tmpBase, 'e03-codex-'))
  chmodSync(destDir, 0o700)

  const canonicalDest = assertNotOwnerHarnessHome(destDir, 'codex')
  if (isSameOrInside(canonicalDest, canonicalSource)) {
    rmSync(destDir, { recursive: true, force: true })
    throw new HarnessIsolationError(
      'TEST_CODEX_HOME_DIRECT_USE_FORBIDDEN',
      'Refusing to run Codex directly inside source CONDUCTABLE_TEST_CODEX_HOME.',
    )
  }
  const envCodexRaw = sourceEnv['CONDUCTABLE_TEST_CODEX_HOME']?.trim()
  if (envCodexRaw && isSameOrInside(canonicalDest, resolveCanonicalPath(envCodexRaw))) {
    rmSync(destDir, { recursive: true, force: true })
    throw new HarnessIsolationError(
      'TEST_CODEX_HOME_DIRECT_USE_FORBIDDEN',
      'Refusing to run Codex directly inside CONDUCTABLE_TEST_CODEX_HOME.',
    )
  }

  const copiedFiles: string[] = []
  try {
    for (const filename of CODEX_AUTH_FILES) {
      const srcPath = join(canonicalSource, filename)
      if (!existsSync(srcPath)) continue
      const st = lstatSync(srcPath)
      if (st.isSymbolicLink() || !st.isFile()) {
        if (filename === 'auth.json') {
          throw new HarnessIsolationError(
            'SYMLINK_CODEX_AUTH_FORBIDDEN',
            'Refusing symlink or non-regular auth.json in CONDUCTABLE_TEST_CODEX_HOME.',
          )
        }
        continue
      }
      const destPath = join(destDir, filename)
      copyFileSync(srcPath, destPath)
      chmodSync(destPath, 0o600)
      copiedFiles.push(filename)
    }
    if (!copiedFiles.includes('auth.json')) {
      throw new HarnessIsolationError(
        'MISSING_CODEX_AUTH',
        'Source CONDUCTABLE_TEST_CODEX_HOME lacks regular auth.json.',
      )
    }
  } catch (err) {
    rmSync(destDir, { recursive: true, force: true })
    throw err
  }

  let disposed = false
  return {
    codexHome: destDir,
    copiedFiles,
    dispose() {
      if (disposed) return
      disposed = true
      rmSync(destDir, { recursive: true, force: true })
    },
  }
}

/**
 * Creates a live Claude provider session for E03 strictly inside `#215`'s disposable `0700`
 * config clone (never pointing `CLAUDE_CONFIG_DIR` at `CONDUCTABLE_TEST_CLAUDE_HOME`).
 */
export async function createClaudeE03Session(params: {
  readonly homeDir: string
  readonly workspace: string
  readonly sourceEnv: NodeJS.ProcessEnv
}): Promise<{
  readonly provider: ReturnType<typeof createClaudeProvider>
  readonly configDir: string
  dispose(): Promise<void>
}> {
  const disposable = cloneClaudeAuthToDisposableConfigDir(params.homeDir, undefined, params.sourceEnv)
  let restoreEnv: (() => void) | null = null
  let provider: ReturnType<typeof createClaudeProvider> | null = null
  try {
    assertNotDesignatedClaudeTestHome(disposable.configDir, params.sourceEnv)
    restoreEnv = applyIsolatedClaudeProcessEnv(disposable.configDir, params.sourceEnv)
    provider = createClaudeProvider({
      providerInstanceId: asProviderInstanceId('claude:e03-live'),
      defaultWorkspace: { rootPath: params.workspace },
      model: DEFAULT_CLAUDE_MODEL,
      configDir: disposable.configDir,
      settingSources: ['user', 'project'],
      permissionMode: 'default',
    })
  } catch (err) {
    if (restoreEnv) restoreEnv()
    disposable.dispose()
    throw err
  }

  let disposed = false
  return {
    provider,
    configDir: disposable.configDir,
    async dispose() {
      if (disposed) return
      disposed = true
      try {
        await provider?.dispose()
      } finally {
        if (restoreEnv) restoreEnv()
        disposable.dispose()
      }
    },
  }
}

function createDshE03RegistryAdapter(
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
    title: 'E03 Live DSH Root Session',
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
      displayName: 'E03 Live DSH Provider',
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

/**
 * Runs the `mode=real` E03 scenario (4-level hierarchy, cross-group membership, independent
 * reporting, bounded grant expiry/revocation, coordination task/report, and real DSH + Codex +
 * Claude provider sessions), emitting an `E03` manifest under `evidenceRoot`.
 */
export async function runLiveE03(options: LiveE03RunOptions = {}): Promise<LiveE03RunResult> {
  const sourceEnv = options.env ?? process.env
  const evidenceRoot = options.evidenceRoot ?? DEFAULT_EVIDENCE_ROOT
  const attempts: LiveAttemptRecord[] = []
  const preflight = preflightThreeHomesIsolated(sourceEnv)

  const expected = {
    fourLevelAcyclicHierarchy: true,
    cycleRejected: true,
    crossGroupMembership: true,
    independentReportRoute: true,
    unroutableDeadLetter: true,
    boundedGrantExpiryAndRevocation: true,
    unauthorizedMutationRefused: true,
    realProvidersExecuted: true,
    taskAndIndependentReportCompleted: true,
    liveProvidersCompleted: 3,
  }

  const expectedDshVersion = sourceEnv['DSH_EXPECTED_VERSION']?.trim() || '0.4.1-alpha.1'
  const preflightReasons = !preflight.ok
    ? [...preflight.reasons]
    : preflight.versions['dsh'] !== expectedDshVersion
      ? [
          `Observed DSH CLI version "${String(preflight.versions['dsh'])}" does not match pinned DSH_EXPECTED_VERSION "${expectedDshVersion}"`,
        ]
      : []

  if (!preflight.ok || preflightReasons.length > 0) {
    const emitted = await emitScenarioProbeEvidence({
      requirement: 'R02',
      testId: 'E03',
      status: 'NOT_VERIFIED',
      credentialsPresent: false,
      versions: { ...preflight.versions, node: process.version },
      command: E03_LIVE_COMMAND,
      expected,
      actual: { preflightReady: false, reasons: preflightReasons, attempts },
      sideEffects: { liveProvidersLaunched: false },
      logs: [`[E03-live] NOT_VERIFIED: ${preflightReasons.join('; ')}`],
      trace: [{ phase: 'preflight', ready: false, reasons: preflightReasons }],
      notes: `NOT_VERIFIED: ${preflightReasons.join('; ')}`,
      evidenceRoot,
      caseSlug: 'e03-live-not-verified',
    })
    return {
      testId: 'E03',
      status: 'NOT_VERIFIED',
      releaseGateEligible: false,
      manifest: emitted.manifest,
      written: emitted.written,
      attempts,
    }
  }

  const scratch = makeScratchDir('e03-live')
  const codexWorkspace = join(scratch, 'codex-ws')
  const claudeWorkspace = join(scratch, 'claude-ws')
  mkdirSync(codexWorkspace, { recursive: true })
  mkdirSync(claudeWorkspace, { recursive: true })

  let clockMs = Date.now()

  const trace: Record<string, unknown>[] = []
  const logs: string[] = []
  const models: ModelIdentity[] = []

  const ringEnv = await createRingEnvironment({
    dshNativeId: 'e03-dsh-initial',
    codexNativeId: 'e03-codex-initial',
    claudeNativeId: 'e03-claude-initial',
  })

  const access = createAccessService({ ownerSecretStore: new InMemoryOwnerSecretStore() })
  const sessionRepo = new SqliteSessionRepository({ dbPath: join(scratch, 'e03-sessions.sqlite') })
  const sessionReg = createSessionRegistry({ repository: sessionRepo })
  const orgDb = openOrganizationDb(join(scratch, 'e03-org.sqlite'))
  const orgRepo = new OrganizationRepository(orgDb)
  const orgRuntime = createOrganizationRuntime({ repository: orgRepo, clock: () => clockMs })
  const coordDb = openCoordinationDb(join(scratch, 'e03-coord.sqlite'))
  const coordRepo = new CoordinationRepository(coordDb)
  const deliveredReports: Array<{ taskId: string; recipients: readonly ParticipantId[] }> = []
  const coordRuntime = createCoordinationRuntime({
    repository: coordRepo,
    deliverTaskReport: async (input) => {
      deliveredReports.push({ taskId: input.taskId, recipients: input.recipients })
    },
  })

  const disposeAuthority = access.register('authority', orgRuntime.authority)
  const disposeSessionView = access.register('view', {
    kind: 'session',
    open: (principal) => sessionReg.openView(principal),
  })
  const disposeOrgView = access.register('view', orgRuntime.viewProvider)
  const disposeCoordView = access.register('view', coordRuntime.viewProvider)
  const disposeIngress = access.register('ingress', {
    id: AGENT_TOOLS_DSH_INGRESS_ID,
    accepts: ['hostCall'],
    verify: async (credential) => {
      if (credential.kind !== 'hostCall') return undefined
      const ctxRec =
        credential.context && typeof credential.context === 'object'
          ? (credential.context as Record<string, unknown>)
          : null
      const agent = typeof ctxRec?.['agent'] === 'string' ? ctxRec['agent'].trim() : ''
      return agent ? { endpointRef: `dsh:${agent}` as EndpointRef } : undefined
    },
  })

  const owner = unwrapOk(
    await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
    'e03 owner auth',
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
  let codexClone: DisposableCodexHomeClone | null = null
  let codexCloneDir: string | null = null
  let codexProvider: CodexRuntimeProvider | null = null
  let disposeCodexReg: (() => void) | null = null
  let claudeSession: Awaited<ReturnType<typeof createClaudeE03Session>> | null = null
  let claudeConfigDir: string | null = null
  let disposeClaudeReg: (() => void) | null = null
  let livePassed = false

  try {
    // 1. Seed 4-level acyclic hierarchy (Root -> Lead -> Sublead -> Worker), cross-group
    //    membership, and independent human auditor report route.
    unwrapOk(
      await owner.organization.command('commit', {
        requestId: asRequestId('e03-live-seed'),
        changes: [
          { kind: 'createScope', id: 'scope_alpha', name: 'Alpha Team', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
          { kind: 'createScope', id: 'scope_beta', name: 'Beta Team', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
          { kind: 'createScope', id: 'scope_unrouted', name: 'Unrouted Team', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
          { kind: 'createParticipant', id: 'p_root', participantKind: 'agent', name: 'Root (DSH)' },
          { kind: 'createParticipant', id: 'p_lead', participantKind: 'agent', name: 'Lead (Codex)' },
          { kind: 'createParticipant', id: 'p_sublead', participantKind: 'agent', name: 'Sublead (Claude)' },
          { kind: 'createParticipant', id: 'p_worker', participantKind: 'agent', name: 'Worker (Cross-Group)' },
          { kind: 'createParticipant', id: 'p_human_audit', participantKind: 'human', name: 'Independent Auditor' },
          { kind: 'setManager', memberId: 'p_lead', managerId: 'p_root', scopeId: 'scope_alpha' },
          { kind: 'setManager', memberId: 'p_sublead', managerId: 'p_lead', scopeId: 'scope_alpha' },
          { kind: 'setManager', memberId: 'p_worker', managerId: 'p_sublead', scopeId: 'scope_alpha' },
          { kind: 'addMember', memberId: 'p_worker', scopeId: 'scope_alpha' },
          { kind: 'addMember', memberId: 'p_worker', scopeId: 'scope_beta' },
          { kind: 'grantCapability', principalId: 'p_human_audit', capability: 'read', scopeId: 'scope_alpha' },
          { kind: 'addReportRoute', from: 'p_worker', to: 'p_human_audit', scopeId: 'scope_alpha' },
        ],
      }),
      'e03 seed hierarchy',
    )

    const alphaMembers = unwrapOk(await owner.organization.query('participants', { scopeId: 'scope_alpha' }), 'alpha')
    const betaMembers = unwrapOk(await owner.organization.query('participants', { scopeId: 'scope_beta' }), 'beta')
    const crossGroupOk =
      alphaMembers.items.some((p) => p.id === 'p_worker') &&
      betaMembers.items.some((p) => p.id === 'p_worker')
    if (!crossGroupOk) throw new Error('E03 cross-group membership check failed')

    // 2. Cycle attempt (Worker manages Root) MUST be rejected with CONFLICT.
    const cycleRes = await owner.organization.command('commit', {
      requestId: asRequestId('e03-live-cycle'),
      changes: [{ kind: 'setManager', memberId: 'p_root', managerId: 'p_worker', scopeId: 'scope_alpha' }],
    })
    if (cycleRes.ok || cycleRes.error.code !== 'CONFLICT') {
      throw new Error(`Expected CONFLICT for cycle attempt, got ${JSON.stringify(cycleRes)}`)
    }

    // 3. Independent reporting route resolves directly to p_human_audit; unrouted dead-letters.
    const route = unwrapOk(
      await owner.organization.query('resolveReportRecipients', {
        subjectParticipantId: 'p_worker' as ParticipantId,
        scopeId: 'scope_alpha',
      }),
      'resolveReportRecipients alpha',
    )
    if (
      route.deadLetter ||
      !route.recipients.includes('p_human_audit' as ParticipantId) ||
      route.recipients.includes('p_sublead' as ParticipantId) ||
      route.recipients.includes('p_lead' as ParticipantId) ||
      route.recipients.includes('p_root' as ParticipantId)
    ) {
      throw new Error(`Unexpected alpha report route: ${JSON.stringify(route)}`)
    }
    const unrouted = unwrapOk(
      await owner.organization.query('resolveReportRecipients', {
        subjectParticipantId: 'p_worker' as ParticipantId,
        scopeId: 'scope_unrouted',
      }),
      'resolveReportRecipients unrouted',
    )
    if (!unrouted.deadLetter || unrouted.recipients.length !== 0) {
      throw new Error(`Expected deadLetter for scope_unrouted, got ${JSON.stringify(unrouted)}`)
    }

    // 4. Bounded grant expiry, scoped revocation, and unauthorized org mutation refusal.
    unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: asRequestId('e03-live-bind-worker'),
        participantId: 'p_worker' as ParticipantId,
        endpointRef: 'dsh:e03-live-worker',
        primary: true,
      }),
      'bind p_worker',
    )
    const expiresAt = asIsoTimestamp(new Date(clockMs + 60_000).toISOString())
    unwrapOk(
      await owner.organization.command('commit', {
        requestId: asRequestId('e03-live-grants'),
        changes: [
          {
            kind: 'grantCapability',
            id: 'g_e03_temp',
            principalId: 'p_worker',
            capability: 'organization.read',
            scopeId: 'scope_alpha',
            expiresAt,
          },
          {
            kind: 'grantCapability',
            id: 'g_e03_beta',
            principalId: 'p_worker',
            capability: 'organization.read',
            scopeId: 'scope_beta',
          },
        ],
      }),
      'grant worker capabilities',
    )
    const workerClient = unwrapOk(
      await access.authenticate({
        kind: 'hostCall',
        ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
        context: { agent: 'e03-live-worker' },
      }),
      'auth p_worker',
    )
    const beforeExpiry = unwrapOk(
      await workerClient.organization.query('explainAuthority', {
        action: 'organization.read',
        scopeId: 'scope_alpha',
      }),
      'explainAuthority before expiry',
    )
    if (!beforeExpiry.allowed) throw new Error('Expected worker allowed in scope_alpha before expiry')

    clockMs += 61_000
    const afterExpiry = unwrapOk(
      await workerClient.organization.query('explainAuthority', {
        action: 'organization.read',
        scopeId: 'scope_alpha',
      }),
      'explainAuthority after expiry',
    )
    if (afterExpiry.allowed) throw new Error('Expected worker denied in scope_alpha after expiry')

    unwrapOk(
      await owner.organization.command('commit', {
        requestId: asRequestId('e03-live-revoke-beta'),
        changes: [{ kind: 'revokeGrant', grantId: 'g_e03_beta' }],
      }),
      'revoke beta grant',
    )
    const afterRevoke = unwrapOk(
      await workerClient.organization.query('explainAuthority', {
        action: 'organization.read',
        scopeId: 'scope_beta',
      }),
      'explainAuthority after revoke',
    )
    if (afterRevoke.allowed) throw new Error('Expected worker denied in scope_beta after revocation')

    const unauthMut = await workerClient.organization.command('commit', {
      requestId: asRequestId('e03-live-unauth-mut'),
      changes: [{ kind: 'createScope', id: 'scope_rogue', name: 'Rogue', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID }],
    })
    if (unauthMut.ok || unauthMut.error.code !== 'FORBIDDEN') {
      throw new Error(`Expected FORBIDDEN for unauthorized mutation, got ${JSON.stringify(unauthMut)}`)
    }
    trace.push({
      step: 'org-hierarchy-and-grants',
      crossGroupOk,
      cycleCode: cycleRes.error.code,
      alphaRecipients: route.recipients,
      unroutedDeadLetter: unrouted.deadLetter,
      unauthorizedCode: unauthMut.error.code,
    })

    // 5. Boot real DSH, Codex (disposable 0700 clone), and Claude (#215 disposable 0700 clone)
    //    and execute real turns bound to Root (DSH), Lead (Codex), and Sublead (Claude).
    const nonce = `E03LIVE-${randomBytes(4).toString('hex').toUpperCase()}`

    dshSession = await recordAttempt(attempts, 'dsh-boot', 'dsh', 'e03-dsh-boot', () =>
      createRealDshLiveSession({ env: ringEnv, homeDir: preflight.dshHome }),
    )
    const dshId = asProviderInstanceId('dsh:e03-live')
    const dshAdapter = createDshE03RegistryAdapter(dshId, preflight.versions['dsh'] ?? '0.4.1-alpha.1', dshSession)
    disposeDshReg = sessionReg.register('provider', {
      id: dshId,
      apiRange: '^1.0.0',
      capabilities: dshAdapter.describe().supportedCapabilities,
      implementation: dshAdapter,
    })
    await sessionReg.reconcileProvider(dshId)
    models.push({ provider: 'dsh', modelId: dshSession.modelId, kind: 'real' })

    codexClone = cloneCodexAuthToDisposableHome(preflight.codexHome, sourceEnv)
    codexCloneDir = codexClone.codexHome
    let codexModelId: string | null = null
    const codexEnv = buildIsolatedCodexEnv(codexClone.codexHome, sourceEnv)
    const codexId = asProviderInstanceId('codex:e03-live')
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
    await recordAttempt(attempts, 'codex-connect', 'codex', 'e03-codex-connect', () => codexProvider!.connect())
    disposeCodexReg = sessionReg.register('provider', {
      id: codexId,
      apiRange: '^1.0.0',
      capabilities: codexProvider.describe().supportedCapabilities,
      implementation: codexProvider,
    })

    claudeSession = await recordAttempt(attempts, 'claude-clone-init', 'claude', 'e03-claude-init', () =>
      createClaudeE03Session({
        homeDir: preflight.claudeHome,
        workspace: claudeWorkspace,
        sourceEnv,
      }),
    )
    claudeConfigDir = claudeSession.configDir
    const claudeId = asProviderInstanceId('claude:e03-live')
    disposeClaudeReg = sessionReg.register('provider', {
      id: claudeId,
      apiRange: '^1.0.0',
      capabilities: claudeSession.provider.describe().supportedCapabilities,
      implementation: claudeSession.provider,
    })
    models.push({ provider: 'claude', modelId: DEFAULT_CLAUDE_MODEL, kind: 'real' })

    const dshCreated = unwrapOk(
      await owner.session.command('create', {
        requestId: asRequestId('e03-dsh-create'),
        providerInstanceId: dshId,
        title: 'E03 Root DSH',
      }),
      'e03 dsh create',
    )
    const codexCreated = unwrapOk(
      await owner.session.command('create', {
        requestId: asRequestId('e03-codex-create'),
        providerInstanceId: codexId,
        title: 'E03 Lead Codex',
      }),
      'e03 codex create',
    )
    const claudeCreated = unwrapOk(
      await owner.session.command('create', {
        requestId: asRequestId('e03-claude-create'),
        providerInstanceId: claudeId,
        title: 'E03 Sublead Claude',
      }),
      'e03 claude create',
    )

    await recordAttempt(attempts, 'dsh-root-turn', 'dsh', 'e03-dsh-turn', () =>
      sendAndAwaitCompleted(
        dshCreated.sessionId!,
        'e03-dsh-turn',
        `Acknowledge E03 hierarchy root turn with token: ${nonce}`,
      ),
    )
    await recordAttempt(attempts, 'codex-lead-turn', 'codex', 'e03-codex-turn', () =>
      sendAndAwaitCompleted(
        codexCreated.sessionId!,
        'e03-codex-turn',
        `Acknowledge E03 hierarchy lead turn with token: ${nonce}`,
        'turn-completed',
      ),
    )
    if (!codexModelId) {
      throw new Error('Codex app-server did not report an observed modelId during E03 live run')
    }
    models.push({ provider: 'codex', modelId: codexModelId, kind: 'real' })

    await recordAttempt(attempts, 'claude-sublead-turn', 'claude', 'e03-claude-turn', () =>
      sendAndAwaitCompleted(
        claudeCreated.sessionId!,
        'e03-claude-turn',
        `Acknowledge E03 hierarchy sublead turn with token: ${nonce}`,
      ),
    )
    trace.push({
      step: 'live-providers-completed',
      dshSessionId: dshCreated.sessionId,
      codexSessionId: codexCreated.sessionId,
      claudeSessionId: claudeCreated.sessionId,
      models,
    })

    // 6. Coordination task, delegation to p_worker, independent report to p_human_audit,
    //    and explicit task completion (R04).
    const coord = owner.coordination
    if (!coord) throw new Error('Expected owner.coordination bound view')
    const taskCreated = unwrapOk(
      await coord.command('createTask', {
        requestId: asRequestId('e03-live-create-task'),
        scopeId: 'scope_alpha',
        title: 'E03 Live Hierarchy Verification Task',
        goal: `Verify 4-level hierarchy with live providers (${nonce})`,
        mode: 'exclusive',
        completionCriteria: {
          summary: 'Live providers executed and independent report delivered to p_human_audit',
          requiresReviewer: false,
        },
        reportRoutes: ['p_human_audit' as ParticipantId],
      }),
      'createTask',
    )
    const taskId = taskCreated.data.id
    unwrapOk(
      await coord.command('delegate', {
        requestId: asRequestId('e03-live-delegate'),
        taskId,
        participantId: 'p_worker' as ParticipantId,
      }),
      'delegate',
    )
    const reportSubmitted = unwrapOk(
      await coord.command('submitReport', {
        requestId: asRequestId('e03-live-report'),
        taskId,
        summary: `E03 live hierarchy report (${nonce})`,
      }),
      'submitReport',
    )
    while ((await coordRuntime.processOutboxOnce()) === 'processed') {
      // Drain report delivery outbox rows.
    }
    if (
      !deliveredReports.some(
        (r) =>
          r.taskId === taskId &&
          r.recipients.includes('p_human_audit' as ParticipantId),
      )
    ) {
      throw new Error('Expected independent task report delivery to p_human_audit')
    }
    const taskBeforeComplete = unwrapOk(
      await coord.query('getTask', { taskId }),
      'getTask before complete',
    )
    unwrapOk(
      await coord.command('completeTask', {
        requestId: asRequestId('e03-live-complete'),
        taskId,
        expectedRevision: taskBeforeComplete.revision,
        evidence: {
          kind: 'verification',
          summary: 'E03 live hierarchy and independent report verified',
        },
      }),
      'completeTask',
    )
    const completedTask = unwrapOk(
      await coord.query('getTask', { taskId }),
      'getTask after complete',
    )
    if (completedTask.state !== 'completed') {
      throw new Error(`Expected completed task state, got ${completedTask.state}`)
    }
    trace.push({
      step: 'coordination-task-and-report',
      taskId,
      reportId: reportSubmitted.data.id,
      taskState: completedTask.state,
      deliveredReportsCount: deliveredReports.length,
    })

    logs.push('[E03-live] verified 4-level acyclic hierarchy, cycle CONFLICT, cross-group membership, independent human report route + deadLetter, bounded grant expiry/revocation, and unauthorized FORBIDDEN')
    logs.push(`[E03-live] completed live turns across DSH (${dshSession.modelId}), Codex (${codexModelId}), and Claude (${DEFAULT_CLAUDE_MODEL}) plus coordination task & independent report`)
    livePassed = true
  } finally {
    if (disposeClaudeReg) disposeClaudeReg()
    if (claudeSession) await claudeSession.dispose()
    if (disposeCodexReg) disposeCodexReg()
    if (codexProvider) await codexProvider.dispose()
    if (codexClone) codexClone.dispose()
    if (disposeDshReg) disposeDshReg()
    if (dshSession) await dshSession.dispose()
    disposeIngress()
    disposeCoordView()
    disposeOrgView()
    disposeSessionView()
    disposeAuthority()
    coordDb.close()
    orgDb.close()
    sessionRepo.close()
    await ringEnv.close()
    rmSync(scratch, { recursive: true, force: true })
  }

  const disposableCodexCloneCleaned = codexCloneDir !== null && !existsSync(codexCloneDir)
  const disposableClaudeCloneCleaned = claudeConfigDir !== null && !existsSync(claudeConfigDir)
  if (!livePassed || !disposableCodexCloneCleaned || !disposableClaudeCloneCleaned) {
    throw new Error(
      `E03 live post-cleanup invariant failed: livePassed=${livePassed} codexCleaned=${disposableCodexCloneCleaned} claudeCleaned=${disposableClaudeCloneCleaned}`,
    )
  }

  const subCriteria = {
    fourLevelAcyclicHierarchy: 'PASS',
    cycleRejected: 'PASS',
    crossGroupMembership: 'PASS',
    independentReportRoute: 'PASS',
    unroutableDeadLetter: 'PASS',
    boundedGrantExpiryAndRevocation: 'PASS',
    unauthorizedMutationRefused: 'PASS',
    realProvidersExecuted: 'PASS',
    taskAndIndependentReportCompleted: 'PASS',
  } as const

  const emitted = await emitScenarioProbeEvidence({
    requirement: 'R02',
    testId: 'E03',
    status: 'PASS',
    credentialsPresent: true,
    models,
    versions: { ...preflight.versions, node: process.version },
    command: E03_LIVE_COMMAND,
    expected,
    actual: {
      subCriteria,
      fourLevelAcyclicHierarchy: true,
      cycleRejected: true,
      crossGroupMembership: true,
      independentReportRoute: true,
      unroutableDeadLetter: true,
      boundedGrantExpiryAndRevocation: true,
      unauthorizedMutationRefused: true,
      realProvidersExecuted: true,
      taskAndIndependentReportCompleted: true,
      liveProvidersCompleted: 3,
      attempts,
    },
    sideEffects: {
      disposableCodexCloneCleaned,
      disposableClaudeCloneCleaned,
    },
    logs,
    trace,
    notes:
      'Real three-provider E03 run (mode=real, disposable DSH/Codex/Claude clones) verified 4-level acyclic hierarchy, cross-group membership, independent reporting, bounded grant expiry/revocation, and coordination task/report completion.',
    evidenceRoot,
    caseSlug: 'e03-live',
  })

  const eligibility = evaluateReleaseGateEligibility(emitted.manifest, {
    manifestDir: emitted.written.dir,
  })
  if (!eligibility.eligible) {
    throw new Error(`E03 live manifest failed release-gate eligibility: ${eligibility.reasons.join('; ')}`)
  }

  return {
    testId: 'E03',
    status: 'PASS',
    releaseGateEligible: true,
    manifest: emitted.manifest,
    written: emitted.written,
    attempts,
  }
}
