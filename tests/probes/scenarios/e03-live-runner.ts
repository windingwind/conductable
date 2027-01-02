/**
 * Live `mode=real` E03 scenario runner (`R02`, `R04`, `R08`; spec pp.19, 27, 36–37; ADR-0008).
 *
 * Drives the 4-level acyclic organization hierarchy (`Root -> Lead -> Sublead -> Worker`),
 * cycle refusal (`CONFLICT`), cross-group membership (`scope_alpha` + `scope_beta`), independent
 * reporting route to a human auditor (and unroutable `deadLetter`), bounded grant expiry and
 * scoped revocation, unauthorized org-mutation refusal (`FORBIDDEN`), and a real coordination
 * task + bound-participant independent report + explicit completion across all three real
 * providers (DSH, Codex, Claude Code) over real SQLite-backed
 * `@conductable/{session,organization,coordination}`.
 *
 * Strict D309 credential isolation:
 * - Never boots or writes directly in `~/.dsh`, `~/.codex`, `~/.claude`, or any D309 test home.
 * - DSH: disposable `0700` isolated host with read-only `0600` `.credentials.yaml` copy
 *   (`dsh-home-copy.ts`), unconditionally removed even when `KEEP_DSH_TMP=1`.
 * - Codex: disposable `0700` `CODEX_HOME` cloned BEFORE any Codex CLI invocation (`--version`,
 *   `login status`, `app-server`), with pre-mkdir containment checks and `0600` regular files.
 * - Claude: `#215`'s `cloneClaudeAuthToDisposableConfigDir` (`0700` dir, `0600` auth files) +
 *   `assertNotDesignatedClaudeTestHome` + `applyIsolatedClaudeProcessEnv`, disposed in `finally`.
 * - Note on token rotation: if Codex or Claude rotates OAuth refresh tokens inside a disposable
 *   clone, the read-only source test home will not receive the rotated token (re-provision the
 *   source home if its refresh token expires).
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
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve, sep } from 'node:path'
import type { AccessServiceV1 } from '../../../packages/api-v1/src/access/index.js'
import {
  asIsoTimestamp,
  asRequestId,
  conductableError,
  nowIsoTimestamp,
  type CommandReceiptV1,
} from '../../../packages/api-v1/src/common/index.js'
import { taskResourceRef } from '../../../packages/api-v1/src/coordination/index.js'
import type { EndpointRef, ParticipantId } from '../../../packages/api-v1/src/organization/index.js'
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
import { AGENT_TOOLS_DSH_INGRESS_ID } from '../../../packages/agent-tools/src/index.js'
import {
  CoordinationRepository,
  createCoordinationRuntime,
  openCoordinationDb,
  type CoordinationRuntime,
} from '../../../packages/coordination/src/index.js'
import {
  DEFAULT_PERSONAL_SCOPE_ID,
  OrganizationRepository,
  createOrganizationRuntime,
  openOrganizationDb,
} from '../../../packages/organization/src/index.js'
import {
  ClaudeSdkTransport,
  createClaudeProvider,
  resolveClaudeConfig,
  type ClaudeProviderConfig,
  type ClaudeRuntimeTransport,
} from '../../../packages/provider-claude/src/index.js'
import {
  CodexRuntimeProvider,
  spawnCodexAppServer,
} from '../../../packages/provider-codex/src/index.js'
import {
  InMemoryOwnerSecretStore,
  SqliteSessionRepository,
  createAccessService,
  createSessionRegistry,
  type SessionRegistryHandle,
} from '../../../packages/session/src/index.js'
import {
  applyIsolatedClaudeProcessEnv,
  assertNotDesignatedClaudeTestHome,
  cloneClaudeAuthToDisposableConfigDir,
} from '../../integration/claude/p0-b-support.mjs'
import {
  createIsolatedDshHost,
  type BootedDshProcess,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import { buildIsolatedCodexEnv } from '../codex/codex-env-isolation.mjs'
import { buildDshRingDriverPlugin } from '../ring/dsh-live-session.js'
import type { LiveHarnessSession } from '../ring/live-ring-runner.js'
import type { ModelIdentity, ProbeEvidenceManifest, WrittenProbeEvidence } from '../support/evidence.js'
import {
  HarnessIsolationError,
  assertNotOwnerHarnessHome,
  resolveCanonicalPath,
} from '../support/isolation.js'
import {
  cleanupDisposableDshHost,
  copyDshCredentialsReadOnly,
  preflightDshTestHome,
  verifyDshSourceHomeUntouched,
} from './dsh-home-copy.js'
import {
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_EVIDENCE_ROOT,
  createSessionTurnWaiter,
  makeScratchDir,
  preflightThreeHomesIsolated,
  recordAttempt,
  unwrapOk,
  verifyLiveSessionBinding,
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
  /** Optional test seam for verifying outer cleanup when preflight throws unexpectedly. */
  readonly preflightThreeHomes?: typeof preflightThreeHomesIsolated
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

function assertNoParentOverlap(parentDir: string, forbiddenDir: string, code: string): void {
  const canonicalParent = resolveCanonicalPath(parentDir)
  const canonicalForbidden = resolveCanonicalPath(forbiddenDir)
  if (isSameOrInside(canonicalParent, canonicalForbidden) || isSameOrInside(canonicalForbidden, canonicalParent)) {
    throw new HarnessIsolationError(
      code,
      'Refusing disposable Codex clone parent that overlaps CONDUCTABLE_TEST_CODEX_HOME.',
    )
  }
}

/**
 * Clones ONLY regular non-symlink Codex auth/config files (`auth.json`, optional `config.toml`)
 * into a fresh mode-`0700` directory under `artifacts/tmp/` with mode `0600` files, checking
 * containment BEFORE `mkdirSync`/`mkdtempSync` and rejecting `~/.codex` or any overlap with
 * `CONDUCTABLE_TEST_CODEX_HOME`.
 */
export function cloneCodexAuthToDisposableHome(
  sourceCodexHome: string,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): DisposableCodexHomeClone {
  const canonicalSource = assertNotOwnerHarnessHome(sourceCodexHome, 'codex')
  const tmpBase = join(REPO_ROOT, 'artifacts', 'tmp', 'disposable-codex-home')

  // Guard parent directory overlap BEFORE mkdirSync / mkdtempSync.
  assertNotOwnerHarnessHome(tmpBase, 'codex')
  assertNoParentOverlap(tmpBase, canonicalSource, 'TEST_CODEX_HOME_DIRECT_USE_FORBIDDEN')
  const envCodexRaw = sourceEnv['CONDUCTABLE_TEST_CODEX_HOME']?.trim()
  if (envCodexRaw) {
    assertNoParentOverlap(tmpBase, envCodexRaw, 'TEST_CODEX_HOME_DIRECT_USE_FORBIDDEN')
  }

  // Validate source auth.json BEFORE creating any disposable directory.
  const srcAuthPath = join(canonicalSource, 'auth.json')
  if (!existsSync(srcAuthPath)) {
    throw new HarnessIsolationError(
      'MISSING_CODEX_AUTH',
      'Source CONDUCTABLE_TEST_CODEX_HOME lacks regular auth.json.',
    )
  }
  const srcAuthStat = lstatSync(srcAuthPath)
  if (srcAuthStat.isSymbolicLink() || !srcAuthStat.isFile()) {
    throw new HarnessIsolationError(
      'SYMLINK_CODEX_AUTH_FORBIDDEN',
      'Refusing symlink or non-regular auth.json in CONDUCTABLE_TEST_CODEX_HOME.',
    )
  }

  mkdirSync(tmpBase, { recursive: true })
  const destDir = mkdtempSync(join(tmpBase, 'e03-codex-'))
  chmodSync(destDir, 0o700)

  const copiedFiles: string[] = []
  try {
    for (const filename of CODEX_AUTH_FILES) {
      const srcPath = join(canonicalSource, filename)
      if (!existsSync(srcPath)) continue
      const st = lstatSync(srcPath)
      if (st.isSymbolicLink() || !st.isFile()) continue
      const destPath = join(destDir, filename)
      copyFileSync(srcPath, destPath)
      chmodSync(destPath, 0o600)
      copiedFiles.push(filename)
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
 * Wraps a `ClaudeRuntimeTransport` to capture the real observed `init.model` from the Claude Code
 * SDK `init` stream event rather than trusting the requested default model string.
 */
function wrapClaudeTransportForModelObservation(
  inner: ClaudeRuntimeTransport,
  onModel: (modelId: string) => void,
): ClaudeRuntimeTransport {
  return {
    startTurn(input) {
      const handle = inner.startTurn(input)
      return {
        ...handle,
        events: {
          async *[Symbol.asyncIterator]() {
            for await (const ev of handle.events) {
              if (ev.kind === 'init' && typeof ev.model === 'string' && ev.model.trim().length > 0) {
                onModel(ev.model.trim())
              }
              yield ev
            }
          },
        },
      }
    },
    listHistory: inner.listHistory.bind(inner),
    ...(inner.discoverPersisted ? { discoverPersisted: inner.discoverPersisted.bind(inner) } : {}),
    ...(inner.persistPendingSession ? { persistPendingSession: inner.persistPendingSession.bind(inner) } : {}),
    ...(inner.clearPendingSession ? { clearPendingSession: inner.clearPendingSession.bind(inner) } : {}),
  }
}

/**
 * Creates a live Claude provider session for E03 strictly inside `#215`'s disposable `0700`
 * config clone (never pointing `CLAUDE_CONFIG_DIR` at `CONDUCTABLE_TEST_CLAUDE_HOME`) and
 * captures the observed `init.model` from the Claude SDK transport.
 */
export async function createClaudeE03Session(params: {
  readonly homeDir: string
  readonly workspace: string
  readonly sourceEnv: NodeJS.ProcessEnv
}): Promise<{
  readonly provider: ReturnType<typeof createClaudeProvider>
  readonly configDir: string
  getObservedModelId(): string | null
  dispose(): Promise<void>
}> {
  const disposable = cloneClaudeAuthToDisposableConfigDir(params.homeDir, undefined, params.sourceEnv)
  let restoreEnv: (() => void) | null = null
  let provider: ReturnType<typeof createClaudeProvider> | null = null
  let observedModelId: string | null = null
  try {
    assertNotDesignatedClaudeTestHome(disposable.configDir, params.sourceEnv)
    restoreEnv = applyIsolatedClaudeProcessEnv(disposable.configDir, params.sourceEnv)
    const config: ClaudeProviderConfig = {
      providerInstanceId: asProviderInstanceId('claude:e03-live'),
      defaultWorkspace: { rootPath: params.workspace },
      model: DEFAULT_CLAUDE_MODEL,
      configDir: disposable.configDir,
      settingSources: ['user', 'project'],
      permissionMode: 'default',
    }
    const baseTransport = new ClaudeSdkTransport(resolveClaudeConfig(config))
    const observedTransport = wrapClaudeTransportForModelObservation(baseTransport, (m) => {
      observedModelId = m
    })
    provider = createClaudeProvider(config, observedTransport)
  } catch (err) {
    if (restoreEnv) restoreEnv()
    disposable.dispose()
    throw err
  }

  let disposed = false
  return {
    provider,
    configDir: disposable.configDir,
    getObservedModelId: () => observedModelId,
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

interface DshReadyPayload {
  readonly ok: boolean
  readonly port?: number
  readonly nativeId?: string
  readonly modelId?: string
  readonly error?: string
}

async function waitForReadyFile(path: string, timeoutMs = 60_000): Promise<DshReadyPayload> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      return JSON.parse(readFileSync(path, 'utf8')) as DshReadyPayload
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  return { ok: false, error: `Timed out after ${timeoutMs}ms waiting for E03 DSH driver` }
}

/**
 * Boots an isolated disposable DSH host for E03 using `dsh-home-copy.ts` (`cliPath` bound to
 * preflight, `0600` read-only `.credentials.yaml` copy, and unconditional `cleanupDisposableDshHost`
 * on BOTH startup failure and disposal even when `KEEP_DSH_TMP=1`).
 */
export async function createDisposableDshE03Session(params: {
  readonly sourceDshHome: string
  readonly dshVersion: string
  readonly cliPath: string
  readonly sourceEnv: NodeJS.ProcessEnv
}): Promise<
  LiveHarnessSession & {
    readonly hostHomeDir: string
  }
> {
  const controlToken = randomBytes(24).toString('hex')
  const dummyBridgeToken = randomBytes(24).toString('hex')
  let host: IsolatedDshHost | null = null
  let proc: BootedDshProcess | null = null
  try {
    host = await createIsolatedDshHost({ prefix: 'e03-dsh-live-', cliPath: params.cliPath })
    copyDshCredentialsReadOnly(params.sourceDshHome, host.homeDir, params.sourceEnv)

    const pluginDir = join(host.homeDir, 'e03-dsh-driver-plugin')
    mkdirSync(pluginDir, { recursive: true })
    writeFileSync(
      join(pluginDir, 'package.json'),
      JSON.stringify(
        {
          name: 'conductable-ring-dsh-live',
          version: '0.0.0',
          type: 'module',
          main: 'index.js',
          dsh: { bundle: { patch: './cordis.patch.yml' } },
        },
        null,
        2,
      ),
      'utf8',
    )
    writeFileSync(
      join(pluginDir, 'cordis.patch.yml'),
      '- insert:\n    - id: conductable-ring-dsh-live\n      name: conductable-ring-dsh-live\n',
      'utf8',
    )
    writeFileSync(join(pluginDir, 'index.js'), buildDshRingDriverPlugin(params.dshVersion), 'utf8')

    await host.pluginAdd(pluginDir)
    const readyFile = join(host.homeDir, 'e03-dsh-ready.json')
    proc = await host.boot({
      extraEnv: {
        CONDUCTABLE_RING_DSH_READY: readyFile,
        CONDUCTABLE_RING_BRIDGE_URL: 'http://127.0.0.1:1',
        CONDUCTABLE_RING_BRIDGE_TOKEN: dummyBridgeToken,
        CONDUCTABLE_RING_CONTROL_TOKEN: controlToken,
      },
    })
    const ready = await waitForReadyFile(readyFile, 60_000)
    if (!ready.ok || !ready.port || !ready.nativeId || !ready.modelId) {
      throw new Error(`E03 DSH driver failed to start: ${ready.error ?? 'missing ready fields'}`)
    }

    const controlUrl = `http://127.0.0.1:${ready.port}`
    const bootedHost = host
    const bootedProc = proc
    host = null
    proc = null

    return {
      harness: 'dsh',
      nativeId: ready.nativeId,
      modelId: ready.modelId,
      hostHomeDir: bootedHost.homeDir,
      async runPrompt(prompt: string, requestId: string): Promise<void> {
        const resp = await fetch(`${controlUrl}/prompt`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${controlToken}`,
          },
          body: JSON.stringify({ prompt, requestId }),
        })
        const data = (await resp.json()) as { ok?: boolean; error?: string }
        if (!resp.ok || !data.ok) {
          throw new Error(`E03 DSH turn failed (${resp.status}): ${data.error ?? 'unknown error'}`)
        }
      },
      async dispose(): Promise<void> {
        try {
          await bootedProc.shutdown()
        } finally {
          await cleanupDisposableDshHost(bootedHost)
        }
      },
    }
  } catch (err) {
    try {
      if (proc) await proc.shutdown()
    } finally {
      if (host) await cleanupDisposableDshHost(host)
    }
    throw err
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
 * Reconciles all three E03 providers on the shared session registry, creates the DSH, Codex, and
 * Claude sessions with their explicit isolated workspaces, and fails closed BEFORE any live turn
 * if any provider fails to return a non-empty `sessionId`.
 */
export async function createAndValidateE03Sessions(params: {
  readonly sessionReg: Pick<SessionRegistryHandle, 'reconcileProvider'>
  readonly owner: Awaited<ReturnType<AccessServiceV1['authenticate']>> extends infer R
    ? R extends { readonly ok: true; readonly value: infer V }
      ? V
      : never
    : never
  readonly dshId: ReturnType<typeof asProviderInstanceId>
  readonly codexId: ReturnType<typeof asProviderInstanceId>
  readonly claudeId: ReturnType<typeof asProviderInstanceId>
  readonly codexWorkspace: string
  readonly claudeWorkspace: string
  readonly requestPrefix?: string
}): Promise<{
  readonly dshSessionId: SessionId
  readonly codexSessionId: SessionId
  readonly claudeSessionId: SessionId
}> {
  const { sessionReg, owner, dshId, codexId, claudeId, codexWorkspace, claudeWorkspace, requestPrefix = 'e03' } = params
  await sessionReg.reconcileProvider(dshId)
  await sessionReg.reconcileProvider(codexId)
  await sessionReg.reconcileProvider(claudeId)

  const dshCreated = unwrapOk(
    await owner.session.command('create', {
      requestId: asRequestId(`${requestPrefix}-dsh-create`),
      providerInstanceId: dshId,
      title: 'E03 Root DSH',
    }),
    'e03 dsh create',
  )
  const codexCreated = unwrapOk(
    await owner.session.command('create', {
      requestId: asRequestId(`${requestPrefix}-codex-create`),
      providerInstanceId: codexId,
      workspace: { rootPath: codexWorkspace },
      title: 'E03 Lead Codex',
    }),
    'e03 codex create',
  )
  const claudeCreated = unwrapOk(
    await owner.session.command('create', {
      requestId: asRequestId(`${requestPrefix}-claude-create`),
      providerInstanceId: claudeId,
      workspace: { rootPath: claudeWorkspace },
      title: 'E03 Sublead Claude',
    }),
    'e03 claude create',
  )

  const dshSessionId = typeof dshCreated.sessionId === 'string' && dshCreated.sessionId.trim().length > 0
    ? dshCreated.sessionId
    : null
  const codexSessionId = typeof codexCreated.sessionId === 'string' && codexCreated.sessionId.trim().length > 0
    ? codexCreated.sessionId
    : null
  const claudeSessionId = typeof claudeCreated.sessionId === 'string' && claudeCreated.sessionId.trim().length > 0
    ? claudeCreated.sessionId
    : null

  if (!dshSessionId || !codexSessionId || !claudeSessionId) {
    throw new Error(
      `E03 session create preflight failed before live turns: missing sessionId (dsh=${String(dshCreated.sessionId)} codex=${String(codexCreated.sessionId)} claude=${String(claudeCreated.sessionId)})`,
    )
  }

  return { dshSessionId, codexSessionId, claudeSessionId }
}

/**
 * Shared E03 bound-session, scoped-grant, delegated claim, independent report, and task completion
 * flow executed by both `runLiveE03` (against real DSH/Codex/Claude SessionRefs) and offline
 * deterministic controls.
 */
export async function executeE03BoundTaskAndReport(params: {
  readonly owner: Awaited<ReturnType<AccessServiceV1['authenticate']>> extends infer R
    ? R extends { readonly ok: true; readonly value: infer V }
      ? V
      : never
    : never
  readonly access: AccessServiceV1
  readonly coordRuntime: CoordinationRuntime
  readonly deliveredReports: ReadonlyArray<{ readonly taskId: string; readonly recipients: readonly ParticipantId[] }>
  readonly registerIngressToken: (endpointRef: EndpointRef) => string
  readonly dshRef: SessionRef
  readonly codexRef: SessionRef
  readonly claudeRef: SessionRef
  readonly nonce: string
}): Promise<{
  readonly taskId: string
  readonly reportId: string
  readonly reportAuthorId: ParticipantId
  readonly taskState: string
  readonly deliveredReportsCount: number
}> {
  const { owner, access, coordRuntime, deliveredReports, registerIngressToken, dshRef, codexRef, claudeRef, nonce } =
    params
  const dshEndpoint = `${dshRef.providerInstanceId}:${dshRef.nativeId}` as EndpointRef
  const codexEndpoint = `${codexRef.providerInstanceId}:${codexRef.nativeId}` as EndpointRef
  const claudeEndpoint = `${claudeRef.providerInstanceId}:${claudeRef.nativeId}` as EndpointRef

  unwrapOk(
    await owner.organization.command('bindEndpoint', {
      requestId: asRequestId(`e03-bind-root-live-${nonce}`),
      participantId: 'p_root' as ParticipantId,
      endpointRef: dshEndpoint,
      primary: true,
    }),
    'bind p_root live session',
  )
  unwrapOk(
    await owner.organization.command('bindEndpoint', {
      requestId: asRequestId(`e03-bind-lead-live-${nonce}`),
      participantId: 'p_lead' as ParticipantId,
      endpointRef: codexEndpoint,
      primary: true,
    }),
    'bind p_lead live session',
  )
  unwrapOk(
    await owner.organization.command('bindEndpoint', {
      requestId: asRequestId(`e03-bind-sublead-live-${nonce}`),
      participantId: 'p_sublead' as ParticipantId,
      endpointRef: claudeEndpoint,
      primary: true,
    }),
    'bind p_sublead live session',
  )

  const rootBindings = unwrapOk(
    await owner.organization.query('bindings', { participantId: 'p_root' as ParticipantId, status: 'active' }),
    'bindings p_root',
  )
  const leadBindings = unwrapOk(
    await owner.organization.query('bindings', { participantId: 'p_lead' as ParticipantId, status: 'active' }),
    'bindings p_lead',
  )
  const subleadBindings = unwrapOk(
    await owner.organization.query('bindings', { participantId: 'p_sublead' as ParticipantId, status: 'active' }),
    'bindings p_sublead',
  )

  for (const [label, check] of [
    ['p_root/dsh', verifyLiveSessionBinding(rootBindings.items, dshRef)],
    ['p_lead/codex', verifyLiveSessionBinding(leadBindings.items, codexRef)],
    ['p_sublead/claude', verifyLiveSessionBinding(subleadBindings.items, claudeRef)],
  ] as const) {
    if (!check.ok) {
      throw new Error(`E03 live session binding check failed for ${label}: matched=${String(check.matchedEndpointRef)}`)
    }
  }

  const coord = owner.coordination
  if (!coord) throw new Error('Expected owner.coordination bound view')
  const subleadRoute = unwrapOk(
    await owner.organization.query('resolveReportRecipients', {
      subjectParticipantId: 'p_sublead' as ParticipantId,
      scopeId: 'scope_alpha',
    }),
    'resolveReportRecipients p_sublead',
  )
  if (
    subleadRoute.deadLetter ||
    !subleadRoute.recipients.includes('p_human_audit' as ParticipantId) ||
    subleadRoute.recipients.includes('p_lead' as ParticipantId) ||
    subleadRoute.recipients.includes('p_root' as ParticipantId)
  ) {
    throw new Error(`Unexpected p_sublead report route: ${JSON.stringify(subleadRoute)}`)
  }

  const taskCreated = unwrapOk(
    await coord.command('createTask', {
      requestId: asRequestId(`e03-live-create-task-${nonce}`),
      scopeId: 'scope_alpha',
      title: 'E03 Live Hierarchy Verification Task',
      goal: `Verify 4-level hierarchy with live bound providers (${nonce})`,
      mode: 'exclusive',
      completionCriteria: {
        summary: 'Live bound providers executed and independent report delivered to p_human_audit',
        requiresReviewer: false,
      },
      reportRoutes: subleadRoute.recipients,
    }),
    'createTask',
  )
  const taskId = taskCreated.data.id
  const taskResource = taskResourceRef(taskId)

  // Grant p_sublead least-privilege task-scoped authority to claim and submit reports for this task.
  unwrapOk(
    await owner.organization.command('commit', {
      requestId: asRequestId(`e03-live-sublead-task-grants-${nonce}`),
      changes: [
        {
          kind: 'grantCapability',
          id: `g_e03_sublead_claim_${nonce}`,
          principalId: 'p_sublead',
          capability: 'coordination.task.claim',
          scopeId: 'scope_alpha',
          resourceRef: taskResource,
        },
        {
          kind: 'grantCapability',
          id: `g_e03_sublead_report_${nonce}`,
          principalId: 'p_sublead',
          capability: 'coordination.report.submit',
          scopeId: 'scope_alpha',
          resourceRef: taskResource,
        },
      ],
    }),
    'grant p_sublead task-scoped claim/report capabilities',
  )

  const delegated = unwrapOk(
    await coord.command('delegate', {
      requestId: asRequestId(`e03-live-delegate-${nonce}`),
      taskId,
      participantId: 'p_sublead' as ParticipantId,
    }),
    'delegate to p_sublead',
  )

  // Mint a per-run random bearer token mapped strictly to the bound live Claude endpoint;
  // reject spoofed/unregistered tokens.
  const spoofAuth = await access.authenticate({
    kind: 'hostCall',
    ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
    context: { token: 'unregistered-spoof-token', endpointRef: claudeEndpoint },
  })
  if (spoofAuth.ok) {
    throw new Error('Expected unregistered ingress token to be rejected')
  }

  const subleadToken = registerIngressToken(claudeEndpoint)
  const subleadClient = unwrapOk(
    await access.authenticate({
      kind: 'hostCall',
      ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
      context: { token: subleadToken },
    }),
    'auth p_sublead via token-authenticated ingress bound to live Claude endpoint',
  )
  if (!subleadClient.coordination) {
    throw new Error('Expected subleadClient.coordination bound view')
  }
  unwrapOk(
    await subleadClient.coordination.command('claimAssignment', {
      requestId: asRequestId(`e03-live-sublead-claim-${nonce}`),
      taskId,
      assignmentId: delegated.data.id,
    }),
    'p_sublead claimAssignment',
  )
  const reportSubmitted = unwrapOk(
    await subleadClient.coordination.command('submitReport', {
      requestId: asRequestId(`e03-live-report-${nonce}`),
      taskId,
      assignmentId: delegated.data.id,
      summary: `E03 live hierarchy report from bound p_sublead (${nonce})`,
    }),
    'p_sublead submitReport',
  )
  if (reportSubmitted.data.author !== ('p_sublead' as ParticipantId)) {
    throw new Error(`Expected report author=p_sublead, got ${String(reportSubmitted.data.author)}`)
  }
  while ((await coordRuntime.processOutboxOnce()) === 'processed') {
    // Drain report delivery outbox rows.
  }
  if (
    !deliveredReports.some(
      (r) =>
        r.taskId === taskId &&
        r.recipients.includes('p_human_audit' as ParticipantId) &&
        !r.recipients.includes('p_lead' as ParticipantId) &&
        !r.recipients.includes('p_root' as ParticipantId),
    )
  ) {
    throw new Error('Expected independent task report delivery solely to p_human_audit')
  }
  const taskBeforeComplete = unwrapOk(
    await coord.query('getTask', { taskId }),
    'getTask before complete',
  )
  unwrapOk(
    await coord.command('completeTask', {
      requestId: asRequestId(`e03-live-complete-${nonce}`),
      taskId,
      expectedRevision: taskBeforeComplete.revision,
      evidence: {
        kind: 'verification',
        summary: 'E03 live bound hierarchy and independent report verified',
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
  return {
    taskId,
    reportId: reportSubmitted.data.id,
    reportAuthorId: reportSubmitted.data.author,
    taskState: completedTask.state,
    deliveredReportsCount: deliveredReports.length,
  }
}

/**
 * Runs the `mode=real` E03 scenario (4-level hierarchy, cross-group membership, independent
 * reporting, bounded grant expiry/revocation, real DSH + Codex + Claude provider sessions bound
 * to the hierarchy, and delegated task/report completion), emitting an `E03` manifest under
 * `evidenceRoot`.
 */
export async function runLiveE03(options: LiveE03RunOptions = {}): Promise<LiveE03RunResult> {
  const sourceEnv = options.env ?? process.env
  const evidenceRoot = options.evidenceRoot ?? DEFAULT_EVIDENCE_ROOT
  const runThreeHomePreflight = options.preflightThreeHomes ?? preflightThreeHomesIsolated
  const attempts: LiveAttemptRecord[] = []

  const expected = {
    fourLevelAcyclicHierarchy: true,
    cycleRejected: true,
    crossGroupMembership: true,
    independentReportRoute: true,
    unroutableDeadLetter: true,
    boundedGrantExpiryAndRevocation: true,
    unauthorizedMutationRefused: true,
    realProvidersExecuted: true,
    sessionBindingsVerified: true,
    taskAndIndependentReportCompleted: true,
    liveProvidersCompleted: 3,
  }

  // 1. Preflight DSH (including DSH_EXPECTED_VERSION pin) and clone Codex auth BEFORE any Codex
  //    CLI invocation so `codex --version` / `codex login status` NEVER touch the source home.
  //    Protect the Codex clone with an outer try/finally immediately upon allocation so even a
  //    thrown preflight or SQLite setup error cannot leave auth.json behind.
  const dshPreflight = preflightDshTestHome(sourceEnv)
  const rawCodexHome = sourceEnv['CONDUCTABLE_TEST_CODEX_HOME']?.trim() ?? ''
  let codexClone: DisposableCodexHomeClone | null = null
  let codexCloneDir: string | null = null
  const earlyReasons: string[] = []

  if (!dshPreflight.ok) {
    earlyReasons.push(...dshPreflight.reasons)
  }
  if (!rawCodexHome) {
    earlyReasons.push('CONDUCTABLE_TEST_CODEX_HOME is not set')
  } else {
    try {
      codexClone = cloneCodexAuthToDisposableHome(rawCodexHome, sourceEnv)
      codexCloneDir = codexClone.codexHome
    } catch (err) {
      earlyReasons.push(err instanceof Error ? err.message : String(err))
    }
  }

  try {
    const preflightEnv: NodeJS.ProcessEnv = codexClone
      ? { ...sourceEnv, CONDUCTABLE_TEST_CODEX_HOME: codexClone.codexHome }
      : sourceEnv
    const preflight =
      earlyReasons.length === 0 ? runThreeHomePreflight(preflightEnv) : null

    if (!dshPreflight.ok || !codexClone || !preflight || !preflight.ok) {
      if (codexClone) {
        codexClone.dispose()
        codexClone = null
      }
      const reasons =
        earlyReasons.length > 0
          ? earlyReasons
          : preflight && !preflight.ok
            ? [...preflight.reasons]
            : ['Three-home preflight failed']
      const emitted = await emitScenarioProbeEvidence({
        requirement: 'R02',
        testId: 'E03',
        status: 'NOT_VERIFIED',
        credentialsPresent: false,
        versions: {
          dsh: dshPreflight.dshVersion,
          ...(preflight ? preflight.versions : {}),
          node: process.version,
        },
        command: E03_LIVE_COMMAND,
        expected,
        actual: { preflightReady: false, reasons, attempts },
        sideEffects: {
          liveProvidersLaunched: false,
          disposableCodexCloneCleaned: codexCloneDir === null ? true : !existsSync(codexCloneDir),
        },
        logs: [`[E03-live] NOT_VERIFIED: ${reasons.join('; ')}`],
        trace: [{ phase: 'preflight', ready: false, reasons }],
        notes: `NOT_VERIFIED: ${reasons.join('; ')}`,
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

    const access = createAccessService({ ownerSecretStore: new InMemoryOwnerSecretStore() })
    const sessionRepo = new SqliteSessionRepository({ dbPath: join(scratch, 'e03-sessions.sqlite') })
    const sessionReg = createSessionRegistry({ repository: sessionRepo })
    const orgDb = openOrganizationDb(join(scratch, 'e03-org.sqlite'))
    const orgRepo = new OrganizationRepository(orgDb)
    orgRepo.ensureDefaultPersonalOrg()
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

    // Per-run random bearer token map for hostCall ingress authentication (never trusts caller-supplied endpointRef).
    const ingressTokens = new Map<string, EndpointRef>()
    const registerIngressToken = (endpointRef: EndpointRef): string => {
      const token = randomBytes(24).toString('hex')
      ingressTokens.set(token, endpointRef)
      return token
    }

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
        const token = typeof ctxRec?.['token'] === 'string' ? ctxRec['token'] : ''
        const mapped = token ? ingressTokens.get(token) : undefined
        return mapped ? { endpointRef: mapped } : undefined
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

    let dshSession: (LiveHarnessSession & { readonly hostHomeDir: string }) | null = null
    let dshHostHomeDir: string | null = null
    let disposeDshReg: (() => void) | null = null
    let codexProvider: CodexRuntimeProvider | null = null
    let disposeCodexReg: (() => void) | null = null
    let claudeSession: Awaited<ReturnType<typeof createClaudeE03Session>> | null = null
    let claudeConfigDir: string | null = null
    let disposeClaudeReg: (() => void) | null = null
    let livePassed = false
    const teardownErrors: unknown[] = []

    try {
      // 2. Seed 4-level acyclic hierarchy (Root -> Lead -> Sublead -> Worker), cross-group
      //    membership, and independent human auditor report routes.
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
            { kind: 'addReportRoute', from: 'p_sublead', to: 'p_human_audit', scopeId: 'scope_alpha' },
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

      // 3. Cycle attempt (Worker manages Root) MUST be rejected with CONFLICT.
      const cycleRes = await owner.organization.command('commit', {
        requestId: asRequestId('e03-live-cycle'),
        changes: [{ kind: 'setManager', memberId: 'p_root', managerId: 'p_worker', scopeId: 'scope_alpha' }],
      })
      if (cycleRes.ok || cycleRes.error.code !== 'CONFLICT') {
        throw new Error(`Expected CONFLICT for cycle attempt, got ${JSON.stringify(cycleRes)}`)
      }

      // 4. Independent reporting route resolves directly to p_human_audit; unrouted dead-letters.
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

      // 5. Bounded grant expiry, scoped revocation (verifying beta is still allowed after alpha
      //    expires and immediately before revoking beta), and unauthorized org mutation refusal.
      const workerEndpoint = 'dsh:e03-live-worker' as EndpointRef
      unwrapOk(
        await owner.organization.command('bindEndpoint', {
          requestId: asRequestId('e03-live-bind-worker'),
          participantId: 'p_worker' as ParticipantId,
          endpointRef: workerEndpoint,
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
      const workerToken = registerIngressToken(workerEndpoint)
      const workerClient = unwrapOk(
        await access.authenticate({
          kind: 'hostCall',
          ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
          context: { token: workerToken },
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

      const betaBeforeRevoke = unwrapOk(
        await workerClient.organization.query('explainAuthority', {
          action: 'organization.read',
          scopeId: 'scope_beta',
        }),
        'explainAuthority beta before revoke',
      )
      if (!betaBeforeRevoke.allowed) {
        throw new Error('Expected worker still allowed in scope_beta after scope_alpha expiry and before revocation')
      }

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
        betaAllowedBeforeRevoke: betaBeforeRevoke.allowed,
        unauthorizedCode: unauthMut.error.code,
      })

      // 6. Boot real DSH (disposable 0700 host), Codex (disposable 0700 clone), and Claude (#215
      //    disposable 0700 clone), execute live turns, and bind the REAL live session endpoints to
      //    p_root (DSH), p_lead (Codex), and p_sublead (Claude).
      const nonce = `E03LIVE-${randomBytes(4).toString('hex').toUpperCase()}`

      dshSession = await recordAttempt(attempts, 'dsh-boot', 'dsh', 'e03-dsh-boot', () =>
        createDisposableDshE03Session({
          sourceDshHome: dshPreflight.dshHome,
          dshVersion: dshPreflight.dshVersion,
          cliPath: dshPreflight.cliPath,
          sourceEnv,
        }),
      )
      dshHostHomeDir = dshSession.hostHomeDir
      const dshId = asProviderInstanceId('dsh:e03-live')
      const dshAdapter = createDshE03RegistryAdapter(dshId, dshPreflight.dshVersion, dshSession)
      disposeDshReg = sessionReg.register('provider', {
        id: dshId,
        apiRange: '^1.0.0',
        capabilities: dshAdapter.describe().supportedCapabilities,
        implementation: dshAdapter,
      })
      models.push({ provider: 'dsh', modelId: dshSession.modelId, kind: 'real' })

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

      const { dshSessionId, codexSessionId, claudeSessionId } = await createAndValidateE03Sessions({
        sessionReg,
        owner,
        dshId,
        codexId,
        claudeId,
        codexWorkspace,
        claudeWorkspace,
      })

      await recordAttempt(attempts, 'dsh-root-turn', 'dsh', 'e03-dsh-turn', () =>
        sendAndAwaitCompleted(
          dshSessionId,
          'e03-dsh-turn',
          `Acknowledge E03 hierarchy root turn with token: ${nonce}`,
        ),
      )
      await recordAttempt(attempts, 'codex-lead-turn', 'codex', 'e03-codex-turn', () =>
        sendAndAwaitCompleted(
          codexSessionId,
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
          claudeSessionId,
          'e03-claude-turn',
          `Acknowledge E03 hierarchy sublead turn with token: ${nonce}`,
        ),
      )
      const observedClaudeModel = claudeSession.getObservedModelId()
      if (!observedClaudeModel) {
        throw new Error('Claude SDK transport did not emit an observed init.model during E03 live run')
      }
      models.push({ provider: 'claude', modelId: observedClaudeModel, kind: 'real' })

      const dshView = unwrapOk(await owner.session.query('get', { sessionId: dshSessionId }), 'get dsh session')
      const codexView = unwrapOk(await owner.session.query('get', { sessionId: codexSessionId }), 'get codex session')
      const claudeView = unwrapOk(await owner.session.query('get', { sessionId: claudeSessionId }), 'get claude session')

      trace.push({
        step: 'live-providers-completed',
        dshSessionId,
        codexSessionId,
        claudeSessionId,
        models,
      })

      // 7. Bind real live sessions to p_root/p_lead/p_sublead, grant task-scoped claim/report
      //    capabilities, claim & submit independent report via per-run token-authenticated ingress,
      //    verify author + auditor delivery, and explicitly complete the task (R04).
      const coordResult = await executeE03BoundTaskAndReport({
        owner,
        access,
        coordRuntime,
        deliveredReports,
        registerIngressToken,
        dshRef: dshView.ref,
        codexRef: codexView.ref,
        claudeRef: claudeView.ref,
        nonce,
      })
      trace.push({
        step: 'coordination-task-and-report',
        ...coordResult,
      })

      logs.push('[E03-live] verified 4-level acyclic hierarchy, cycle CONFLICT, cross-group membership, independent human report route + deadLetter, bounded grant expiry/revocation, and unauthorized FORBIDDEN')
      logs.push(`[E03-live] completed live turns across bound DSH (${dshSession.modelId}), Codex (${codexModelId}), and Claude (${observedClaudeModel}) plus task-scoped bound-participant report and explicit completion`)
      livePassed = true
    } finally {
      const runSafe = async (fn: () => void | Promise<void>) => {
        try {
          await fn()
        } catch (err) {
          teardownErrors.push(err)
        }
      }
      if (disposeClaudeReg) await runSafe(() => disposeClaudeReg!())
      if (claudeSession) await runSafe(() => claudeSession!.dispose())
      if (disposeCodexReg) await runSafe(() => disposeCodexReg!())
      if (codexProvider) await runSafe(() => codexProvider!.dispose())
      if (codexClone) {
        await runSafe(() => codexClone!.dispose())
        codexClone = null
      }
      if (disposeDshReg) await runSafe(() => disposeDshReg!())
      if (dshSession) await runSafe(() => dshSession!.dispose())
      await runSafe(() => disposeIngress())
      await runSafe(() => disposeCoordView())
      await runSafe(() => disposeOrgView())
      await runSafe(() => disposeSessionView())
      await runSafe(() => disposeAuthority())
      await runSafe(() => coordDb.close())
      await runSafe(() => orgDb.close())
      await runSafe(() => sessionRepo.close())
      await runSafe(() => rmSync(scratch, { recursive: true, force: true }))
    }

    if (teardownErrors.length > 0) {
      throw teardownErrors[0]
    }

    const disposableDshHostCleaned = dshHostHomeDir !== null && !existsSync(dshHostHomeDir)
    const disposableCodexCloneCleaned = codexCloneDir !== null && !existsSync(codexCloneDir)
    const disposableClaudeCloneCleaned = claudeConfigDir !== null && !existsSync(claudeConfigDir)
    const dshSourceHomeUntouched = verifyDshSourceHomeUntouched(
      dshPreflight.dshHome,
      dshPreflight.sourceCredsSha256,
      dshPreflight.sourceEntries,
    )
    if (
      !livePassed ||
      !disposableDshHostCleaned ||
      !disposableCodexCloneCleaned ||
      !disposableClaudeCloneCleaned ||
      !dshSourceHomeUntouched
    ) {
      throw new Error(
        `E03 live post-cleanup invariant failed: livePassed=${livePassed} dshCleaned=${disposableDshHostCleaned} codexCleaned=${disposableCodexCloneCleaned} claudeCleaned=${disposableClaudeCloneCleaned} dshSourceUntouched=${dshSourceHomeUntouched}`,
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
      sessionBindingsVerified: 'PASS',
      taskAndIndependentReportCompleted: 'PASS',
    } as const

    const emitted = await emitScenarioProbeEvidence({
      requirement: 'R02',
      testId: 'E03',
      status: 'PASS',
      credentialsPresent: true,
      models,
      versions: { ...preflight.versions, dsh: dshPreflight.dshVersion, node: process.version },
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
        sessionBindingsVerified: true,
        taskAndIndependentReportCompleted: true,
        reportAuthScope: 'runner-token-ingress-bound-endpoint (live Claude MCP ingress auth covered by MSG-03/E02; see A-L8-09)',
        liveProvidersCompleted: 3,
        attempts,
      },
      sideEffects: {
        disposableDshHostCleaned,
        disposableCodexCloneCleaned,
        disposableClaudeCloneCleaned,
        dshSourceHomeUntouched,
      },
      logs,
      trace,
      notes:
        'Real three-provider E03 run (mode=real, disposable DSH/Codex/Claude clones) verified 4-level acyclic hierarchy, cross-group membership, independent reporting, bounded grant expiry/revocation, live bound provider sessions, and task-scoped bound-participant report/completion. Note (A-L8-09): claimAssignment/submitReport are invoked by the runner via a per-run token-authenticated hostCall ingress mapped to the live Claude session binding; end-to-end Claude MCP ingress authentication is covered by MSG-03/E02.',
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
  } finally {
    if (codexClone) {
      codexClone.dispose()
      codexClone = null
    }
  }
}
