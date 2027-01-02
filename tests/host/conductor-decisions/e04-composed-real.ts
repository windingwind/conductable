/**
 * Live `mode=real` variant of composed E04 (`R05 E04`, `DEC-01..03`, D309, #215).
 *
 * Drives real Codex, DSH, and Claude providers through the same nested-conductor escalation
 * (`p_lead -> p_director -> p_human_sec / p_human_fin`) with fake Telegram/Discord channel
 * transports, using strictly disposable clones of the D309 test homes (`CONDUCTABLE_TEST_DSH_HOME`,
 * `CONDUCTABLE_TEST_CODEX_HOME`, `CONDUCTABLE_TEST_CLAUDE_HOME`).
 *
 * Evidence honesty:
 * - Fails closed `NOT_VERIFIED` with zero subprocesses when credentials are absent.
 * - Even when all three real providers and security controls pass, overall `E04` stays
 *   `status: 'NOT_VERIFIED'` (`releaseGateEligible: false`) while channel transports are faked;
 *   individual real-provider & security criteria are recorded as `'PASS'` under `actual.subCriteria`,
 *   and any failure forces overall `status: 'FAIL'`.
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import type { AccessPrincipalV1, BoundClientV1, IngressId } from '../../../packages/api-v1/src/access/index.js'
import {
  asRequestId,
  asRevision,
  conductableError,
  fail,
  nowIsoTimestamp,
  ok,
  type IsoTimestamp,
  type RequestId,
  type ResultV1,
} from '../../../packages/api-v1/src/common/index.js'
import {
  asEscalationPolicyId,
  COORDINATION_ACTIONS,
  type CoordinationClientV1,
  type DecisionId,
} from '../../../packages/api-v1/src/coordination/index.js'
import type { WakeupPolicyId } from '../../../packages/api-v1/src/messaging/index.js'
import type {
  BindingId,
  EndpointRef,
  ParticipantId,
  ScopeId,
} from '../../../packages/api-v1/src/organization/index.js'
import {
  asNativeSessionId,
  asProviderInstanceId,
  createResolvedToolAttachment,
  makeSessionRef,
  type CapabilityProfileRef,
  type RuntimeEventV1,
  type SessionRef,
  type ToolsetRef,
} from '../../../packages/api-v1/src/session/index.js'
import { createConductorRuntime } from '../../../packages/conductor/src/index.js'
import {
  CoordinationRepository,
  createCoordinationRuntime,
  createDecisionService,
  openCoordinationDb,
  SqliteDecisionRepository,
} from '../../../packages/coordination/src/index.js'
import {
  createMessagingRuntime,
  MessagingRepository,
  openMessagingDb,
} from '../../../packages/messaging/src/index.js'
import {
  createOrganizationRuntime,
  openOrganizationDb,
  OrganizationRepository,
} from '../../../packages/organization/src/index.js'
import {
  ClaudeSdkTransport,
  createClaudeDecisionBridge,
  createClaudeProvider,
  deriveClaudeDecisionExpiresAt,
  resolveClaudeConfig,
  type ClaudeDecisionSessionPort,
  type ClaudeRuntimeProvider,
} from '../../../packages/provider-claude/src/index.js'
import {
  createCodexDecisionBridge,
  deriveStableExpiresAt as deriveCodexExpiresAt,
  type CodexDecisionSessionPort,
} from '../../../packages/provider-codex/src/index.js'
import {
  createDshDecisionBridge,
  deriveStableExpiresAt as deriveDshExpiresAt,
  type DshDecisionSessionPort,
} from '../../../packages/provider-dsh/src/index.js'
import { createTestAccessService } from '../../contracts/access-fixture.js'
import {
  applyIsolatedClaudeProcessEnv,
  cloneClaudeAuthToDisposableConfigDir,
} from '../../integration/claude/p0-b-support.mjs'
import { createIsolatedCodexProvider, PINNED_CODEX_VERSION } from '../../probes/codex/l3-codex-harness.js'
import { P0AProbeBroker } from '../../probes/codex/p0-a-broker.js'
import {
  writeProbeEvidence,
  type ModelIdentity,
  type ProbeEvidenceManifest,
  type WrittenProbeEvidence,
} from '../../probes/support/index.js'
import { writeHostRestartPatch } from '../support/index.js'
import {
  assertStrictBridgeApplied,
  createCorrelatedSendSettlementWaiter,
  createFakeChannelTransport,
  driveNestedConductorEscalation,
  extractCodexModelFromTraces,
  resolveWithCorrelatedSettlement,
  verifyPlainTextApprovalBlocked,
  wrapClaudeTransportForModelObservation,
} from './e04-composed-real-escalation.js'
import {
  cloneCodexAuthToDisposableDir,
  preflightE04RealHomes,
  prepareDisposableDshHome,
  writeDshLiveApprovalPlugin,
  type DisposableCodexHome,
  type E04RealPreflightResult,
} from './e04-composed-real-support.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const TMP_ROOT = join(REPO_ROOT, 'artifacts', 'tmp')
const MCP_BRIDGE_PATH = resolve(REPO_ROOT, 'tests/probes/codex/p0-a-mcp-bridge.mjs')
const DEFAULT_CLAUDE_MODEL = 'claude-haiku-4-5-20251001'
const REAL_COMMAND =
  'CONDUCTABLE_TEST_DSH_HOME=<TEST_DSH_HOME> CONDUCTABLE_TEST_CODEX_HOME=<TEST_CODEX_HOME> CONDUCTABLE_TEST_CLAUDE_HOME=<TEST_CLAUDE_HOME> corepack pnpm@11.28.5 test:host'

const SCOPE = 's_e04_real' as ScopeId
const INGRESS = 'e04-real:ingress' as IngressId
export const DSH_COND_PID = asProviderInstanceId('provider-dsh:local')
export const CODEX_PID = asProviderInstanceId('codex:e04-real')
export const DSH_PID = asProviderInstanceId('dsh:e04-real')
export const CLAUDE_PID = asProviderInstanceId('claude:e04-real')
const SEC_EP = 'telegram:100001:200001' as EndpointRef
const FIN_EP = 'discord:300001:400001' as EndpointRef
const SEC_ACCOUNT_ID = '200001'
const FIN_ACCOUNT_ID = '400001'

/** Options for `runRealComposedE04`. */
export interface RunRealComposedE04Options {
  /** Source environment inspected for D309 test homes (defaults to `process.env`). */
  readonly env?: NodeJS.ProcessEnv
  /** Optional override for evidence root directory (defaults to `artifacts/evidence`). */
  readonly evidenceRoot?: string
  /** Optional Claude model override (defaults to `claude-haiku-4-5-20251001`). */
  readonly claudeModel?: string
  /** Optional test-only preflight override (used by offline cleanup-on-throw controls). */
  readonly preflightOverride?: E04RealPreflightResult
  /** Optional test-only hook invoked right after disposable clones + env isolation (for throw cleanup tests). */
  readonly onAfterClones?: (ctx: { readonly codexCloneDir: string; readonly claudeCloneDir: string }) => void
}

/** Structured result returned by `runRealComposedE04`. */
export interface RunRealComposedE04Result {
  readonly status: 'FAIL' | 'NOT_VERIFIED'
  readonly releaseGateEligible: boolean
  readonly manifest: ProbeEvidenceManifest
  readonly written: WrittenProbeEvidence
}

function unwrapOk<T>(res: ResultV1<T>, label: string): T {
  if (!res.ok) throw new Error(`${label} failed: ${res.error.code} ${res.error.message}`)
  return res.value
}

function makePrincipal(participantId: ParticipantId, bound: BoundClientV1, epoch: number): AccessPrincipalV1 {
  return {
    namespace: `ns:${participantId}:${epoch}` as AccessPrincipalV1['namespace'],
    subject: { kind: 'participant', participantId, epoch },
    check: () => bound.check(),
    authorize: async () => bound.check(),
    onInvalidated: (fn: () => void) => bound.onInvalidated(fn),
  } as unknown as AccessPrincipalV1
}

function makeConductorClient(coord: CoordinationClientV1, bound: BoundClientV1, sessionRef: SessionRef): BoundClientV1 {
  return {
    check: () => bound.check(),
    onInvalidated: (fn: () => void) => bound.onInvalidated(fn),
    organization: bound.organization,
    messaging: bound.messaging,
    coordination: coord,
    session: {
      query: async (qName: string, input: unknown) => {
        if (qName === 'get' && (input as { sessionId?: string }).sessionId === sessionRef.id) {
          return ok({ ref: sessionRef })
        }
        return fail(conductableError('NOT_FOUND', 'session not found'))
      },
      command: async (cName: string, input: unknown) => {
        if (cName === 'resume' || cName === 'create') {
          const reqId = (input as { requestId: RequestId }).requestId
          const ts = nowIsoTimestamp()
          return ok({
            requestId: reqId,
            operation: cName,
            payloadDigest: 'sha256:e04-real-cond',
            state: 'completed',
            sessionId: sessionRef.id,
            created: { sessionRef, nativeState: 'created' },
            createdAt: ts,
            updatedAt: ts,
            replayed: false,
          })
        }
        return fail(conductableError('UNSUPPORTED', `unsupported ${String(cName)}`))
      },
      subscribe: () => () => undefined,
    },
  } as unknown as BoundClientV1
}

function waitForDecisionOpened(coord: CoordinationClientV1, nativeSessionId: string, timeoutMs = 60_000): Promise<DecisionId> {
  return new Promise((res, rej) => {
    const timer = setTimeout(() => {
      unsub()
      rej(new Error(`timed out waiting for decision.opened for session ${nativeSessionId}`))
    }, timeoutMs)
    const unsub = coord.subscribeDecisions({ kinds: ['decision.opened'] }, (ev) => {
      void (async () => {
        const got = await coord.query('getDecision', { decisionId: ev.decisionId })
        if (!got.ok) return
        if (got.value.target.nativeId === nativeSessionId) {
          clearTimeout(timer)
          unsub()
          res(ev.decisionId)
        }
      })()
    })
  })
}

async function waitForFileJson<T>(filePath: string, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const raw = readFileSync(filePath, 'utf8').trim()
      if (raw.length > 0) return JSON.parse(raw) as T
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`Timed out waiting for ${filePath}`)
}

async function waitForClaudeIdle(provider: ClaudeRuntimeProvider, ref: SessionRef, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if ((await provider.snapshot(ref)).activity === 'idle') return
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`Claude session ${ref.id} did not settle to idle within ${timeoutMs}ms`)
}

function extractObservedModelId(value: unknown): string | null {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  return null
}

/**
 * Executes the live `mode=real` composed E04 scenario across real Codex, DSH, and Claude providers
 * (with fake Telegram/Discord channel transports), or fails closed `NOT_VERIFIED` when any D309
 * test home is absent or unusable.
 */
export async function runRealComposedE04(
  options: RunRealComposedE04Options = {},
): Promise<RunRealComposedE04Result> {
  const sourceEnv = options.env ?? process.env
  const trace: Record<string, unknown>[] = []
  const logs: string[] = []
  const pushTrace = (event: string, data: Record<string, unknown> = {}) => {
    trace.push({ ts: nowIsoTimestamp(), event, ...data })
  }

  const preflight = options.preflightOverride ?? preflightE04RealHomes(sourceEnv)
  if (!preflight.ok) {
    pushTrace('e04-real/preflight-not-verified', { reasons: preflight.reasons })
    logs.push(`[E04-real] NOT_VERIFIED: ${preflight.reasons.join('; ')}`)
    const subCriteria: Record<string, 'PASS' | 'FAIL' | 'NOT_VERIFIED'> = {
      nestedConductorEscalation: 'NOT_VERIFIED',
      twoHumanDomainRouting: 'NOT_VERIFIED',
      securityBoundaries: 'NOT_VERIFIED',
      codexLiveProvider: 'NOT_VERIFIED',
      dshLiveProvider: 'NOT_VERIFIED',
      claudeLiveProvider: 'NOT_VERIFIED',
      liveChannelTransports: 'NOT_VERIFIED',
    }
    const written = writeProbeEvidence({
      requirement: 'R05',
      testId: 'E04',
      status: 'NOT_VERIFIED',
      mode: 'real',
      credentialsPresent: false,
      models: [],
      command: REAL_COMMAND,
      versions: { node: process.version, ...preflight.versions },
      expected: {
        nestedConductorEscalated: true,
        twoHumansDomainRouted: true,
        securityBoundariesEnforced: true,
        realProviders: ['codex', 'dsh', 'claude'],
      },
      actual: {
        subCriteria,
        reasons: preflight.reasons,
        channelsFaked: true,
      },
      logs,
      trace,
      notes: `E04 real-mode probe failed closed (NOT_VERIFIED): ${preflight.reasons.join('; ')}`,
      ...(options.evidenceRoot ? { rootDir: options.evidenceRoot } : {}),
      caseSlug: 'e04-composed-real',
    })
    return { status: 'NOT_VERIFIED', releaseGateEligible: false, manifest: written.manifest, written }
  }

  // Acquire EVERY disposable resource inside try so mid-setup failures release every clone & env mutation.
  let scratchDir: string | null = null
  let clonedCodex: DisposableCodexHome | null = null
  let clonedClaude: { readonly configDir: string; dispose(): void } | null = null
  let dshHost: Awaited<ReturnType<typeof prepareDisposableDshHome>> | null = null
  let restoreClaudeEnv: (() => void) | null = null
  let orgDb: ReturnType<typeof openOrganizationDb> | null = null
  let msgDb: ReturnType<typeof openMessagingDb> | null = null
  let taskDb: ReturnType<typeof openCoordinationDb> | null = null
  let decRepo: SqliteDecisionRepository | null = null
  let broker: P0AProbeBroker | null = null
  let codexProvider: ReturnType<typeof createIsolatedCodexProvider>['provider'] | null = null
  let claudeProvider: ClaudeRuntimeProvider | null = null
  let dshBoot: Awaited<ReturnType<Awaited<ReturnType<typeof prepareDisposableDshHome>>['boot']>> | null = null
  let dshCallbackServer: ReturnType<typeof createServer> | null = null

  try {
    mkdirSync(TMP_ROOT, { recursive: true })
    scratchDir = mkdtempSync(join(TMP_ROOT, 'e04-composed-real-'))
    clonedCodex = cloneCodexAuthToDisposableDir(preflight.codexHome, scratchDir, sourceEnv)
    clonedClaude = cloneClaudeAuthToDisposableConfigDir(preflight.claudeHome, scratchDir, sourceEnv)
    restoreClaudeEnv = applyIsolatedClaudeProcessEnv(clonedClaude.configDir)
    options.onAfterClones?.({ codexCloneDir: clonedCodex.homeDir, claudeCloneDir: clonedClaude.configDir })
    dshHost = await prepareDisposableDshHome(preflight.dshHome, preflight.dshCliPath)

    orgDb = openOrganizationDb(join(scratchDir, 'org.sqlite'))
    msgDb = openMessagingDb(join(scratchDir, 'msg.sqlite'))
    taskDb = openCoordinationDb(join(scratchDir, 'tasks.sqlite'))
    decRepo = new SqliteDecisionRepository({ dbPath: join(scratchDir, 'decisions.sqlite') })

    // 1. Real Organization + Access + Messaging (fake Telegram/Discord) + Coordination + Conductor.
    const orgRepo = new OrganizationRepository(orgDb)
    orgRepo.ensureDefaultPersonalOrg()
    const orgRuntime = createOrganizationRuntime({ repository: orgRepo })
    const access = createTestAccessService()
    access.register('authority', orgRuntime.authority)
    access.register('view', orgRuntime.viewProvider)

    const owner = unwrapOk(
      await access.authenticate({ kind: 'localOwner', secret: 'test-local-owner-secret' }),
      'auth localOwner',
    )
    const caps = [
      ...Object.values(COORDINATION_ACTIONS),
      'messaging.send',
      'messaging.read',
      'organization.read',
      'session.resolveRequest',
      'request.approval',
    ]
    const participants: readonly ParticipantId[] = [
      'p_worker' as ParticipantId,
      'p_lead' as ParticipantId,
      'p_director' as ParticipantId,
      'p_human_sec' as ParticipantId,
      'p_human_fin' as ParticipantId,
    ]
    unwrapOk(
      await owner.organization.command('commit', {
        requestId: asRequestId('e04-real-org'),
        changes: [
          { kind: 'createScope', id: SCOPE, name: 'E04 Real Scope', parentUnitId: 'personal' },
          ...participants.map((id) => ({
            kind: 'createParticipant' as const,
            id,
            participantKind: id.startsWith('p_human') ? ('human' as const) : ('agent' as const),
            name: id,
          })),
          ...participants.map((id) => ({ kind: 'addMember' as const, memberId: id, scopeId: SCOPE })),
          ...participants.flatMap((id) =>
            caps.map((cap) => ({
              kind: 'grantCapability' as const,
              principalId: id,
              capability: cap,
              scopeId: SCOPE,
            })),
          ),
        ],
      }),
      'org commit',
    )

    const leadRef = makeSessionRef(DSH_COND_PID, asNativeSessionId('cond-lead-real'))
    const dirRef = makeSessionRef(DSH_COND_PID, asNativeSessionId('cond-dir-real'))
    const leadEp = `${DSH_COND_PID}:cond-lead-real` as EndpointRef
    const dirEp = `${DSH_COND_PID}:cond-dir-real` as EndpointRef
    const workerEp = `${CODEX_PID}:worker-real` as EndpointRef

    const bWorker = unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: asRequestId('bind-w'),
        participantId: 'p_worker' as ParticipantId,
        endpointRef: workerEp,
        primary: true,
      }),
      'bind worker',
    )
    const bLead = unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: asRequestId('bind-l'),
        participantId: 'p_lead' as ParticipantId,
        endpointRef: leadEp,
        primary: true,
      }),
      'bind lead',
    )
    const bDir = unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: asRequestId('bind-d'),
        participantId: 'p_director' as ParticipantId,
        endpointRef: dirEp,
        primary: true,
      }),
      'bind dir',
    )
    const bSec1 = unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: asRequestId('bind-sec1'),
        participantId: 'p_human_sec' as ParticipantId,
        endpointRef: SEC_EP,
        primary: true,
      }),
      'bind sec1',
    )
    const bFin = unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: asRequestId('bind-fin'),
        participantId: 'p_human_fin' as ParticipantId,
        endpointRef: FIN_EP,
        primary: true,
      }),
      'bind fin',
    )

    const tokenMap = new Map<string, { readonly endpointRef: EndpointRef; readonly epoch: number }>([
      ['tok-w', { endpointRef: workerEp, epoch: bWorker.epoch }],
      ['tok-l', { endpointRef: leadEp, epoch: bLead.epoch }],
      ['tok-d', { endpointRef: dirEp, epoch: bDir.epoch }],
      ['tok-sec-1', { endpointRef: SEC_EP, epoch: bSec1.epoch }],
      ['tok-fin', { endpointRef: FIN_EP, epoch: bFin.epoch }],
    ])
    access.register('ingress', {
      id: INGRESS,
      accepts: ['endpointBinding'],
      async verify(cred) {
        if (cred.kind !== 'endpointBinding') return undefined
        return tokenMap.get(cred.token)
      },
    })

    const msgRuntime = createMessagingRuntime({
      repository: new MessagingRepository(msgDb),
      lookupActiveBindings: async (participantId) => {
        const listed = await owner.organization.query('bindings', { participantId, status: 'active' })
        return listed.ok ? listed.value.items : []
      },
    })
    access.register('view', msgRuntime.viewProvider)
    const tg = createFakeChannelTransport('telegram')
    const dc = createFakeChannelTransport('discord')
    msgRuntime.registry.register('endpoint', tg.transport)
    msgRuntime.registry.register('endpoint', dc.transport)
    msgRuntime.registry.register('wakeupPolicy', {
      id: 'e04-real-no-cooldown' as WakeupPolicyId,
      maxHops: 8,
      cooldownMs: 0,
      batchWindowMs: 0,
      perParticipantBudget: 20,
      budgetWindowMs: 60_000,
      queueWhenRunning: false,
    })

    const auth = async (token: string) =>
      unwrapOk(await access.authenticate({ kind: 'endpointBinding', ingressId: INGRESS, token }), `auth ${token}`)
    const workerBound = await auth('tok-w')
    const leadBound = await auth('tok-l')
    const dirBound = await auth('tok-d')
    const secBound1 = await auth('tok-sec-1')
    const finBound = await auth('tok-fin')

    const decService = createDecisionService({
      repository: decRepo,
      verifyNativeRequest: async () => ok(undefined),
    })
    const coordRuntime = createCoordinationRuntime({
      repository: new CoordinationRepository(taskDb),
      decisionService: decService,
      autoDispatchDecisionApply: false,
    })
    coordRuntime.registry.register('escalationPolicy', {
      id: asEscalationPolicyId('pol-e04-real'),
      evaluate: (input) => {
        const human = (input.domain === 'billing' ? 'p_human_fin' : 'p_human_sec') as ParticipantId
        return {
          route: [
            { stageIndex: 0, approverId: 'p_lead' as ParticipantId, kind: 'conductor', ...(input.domain ? { domain: input.domain } : {}) },
            { stageIndex: 1, approverId: 'p_director' as ParticipantId, kind: 'conductor', ...(input.domain ? { domain: input.domain } : {}) },
            { stageIndex: 2, approverId: human, kind: 'human', ...(input.domain ? { domain: input.domain } : {}) },
          ],
          reason: `nested conductors -> ${human}`,
        }
      },
    })

    const workerCoord = coordRuntime.viewProvider.open(makePrincipal('p_worker' as ParticipantId, workerBound, bWorker.epoch))
    const leadCoord = coordRuntime.viewProvider.open(makePrincipal('p_lead' as ParticipantId, leadBound, bLead.epoch))
    const dirCoord = coordRuntime.viewProvider.open(makePrincipal('p_director' as ParticipantId, dirBound, bDir.epoch))
    const secCoord1 = coordRuntime.viewProvider.open(makePrincipal('p_human_sec' as ParticipantId, secBound1, bSec1.epoch))
    const finCoord = coordRuntime.viewProvider.open(makePrincipal('p_human_fin' as ParticipantId, finBound, bFin.epoch))

    const ownerMsgView = msgRuntime.viewProvider.open({
      namespace: 'localOwner:e04-real' as AccessPrincipalV1['namespace'],
      subject: { kind: 'localOwner' },
      check: () => ok(undefined),
      authorize: async () => ok(undefined),
      onInvalidated: () => () => undefined,
    } as unknown as AccessPrincipalV1)

    workerCoord.subscribeDecisions({ kinds: ['decision.escalated'] }, (ev) => {
      void (async () => {
        const got = await workerCoord.query('getDecision', { decisionId: ev.decisionId })
        if (!got.ok) return
        const stage = got.value.route[got.value.currentStage]
        if (stage?.kind !== 'human') return
        await ownerMsgView.command('send', {
          requestId: asRequestId(`e04-real-human-wake-${got.value.id}-r${got.value.revision}`),
          to: stage.approverId,
          scopeId: SCOPE,
          kind: 'request',
          delivery: 'wake',
          content: [
            {
              kind: 'text',
              text: `Approval decisionId=${got.value.id} revision=${got.value.revision} stage=${got.value.currentStage} actionDigest=${got.value.actionDigest}`,
            },
          ],
        })
        while ((await msgRuntime.worker.processOnce()).kind !== 'idle') {
          // Deterministic drain.
        }
      })()
    })

    const conductor = createConductorRuntime({
      bindings: [
        { participantId: 'p_lead' as ParticipantId, client: makeConductorClient(leadCoord, leadBound, leadRef), providerInstanceId: DSH_COND_PID, sessionId: leadRef.id },
        { participantId: 'p_director' as ParticipantId, client: makeConductorClient(dirCoord, dirBound, dirRef), providerInstanceId: DSH_COND_PID, sessionId: dirRef.id },
      ],
    })
    conductor.start()

    const models: ModelIdentity[] = []
    let plainTextBlockedApproval = false
    let crossDomainBlocked = false
    let imposterBlocked = false
    let revokedEndpointBlocked = false

    // -------------------------------------------------------------------------
    // LEG 1: Real Codex provider (domain: 'security' -> Telegram) + 4 negative security controls
    // -------------------------------------------------------------------------
    const codexWorkDir = join(scratchDir, 'codex-work')
    mkdirSync(codexWorkDir, { recursive: true })
    broker = new P0AProbeBroker()
    const brokerUrl = await broker.start()
    const brokerBinding = broker.issueBinding('e04-real-codex-sender', 1)
    const codexCreated = createIsolatedCodexProvider({
      instanceId: CODEX_PID,
      codexVersion: preflight.versions['codex'] ?? PINNED_CODEX_VERSION,
      testCodexHome: clonedCodex.homeDir,
      workDir: codexWorkDir,
      logDir: join(scratchDir, 'codex-logs'),
    })
    codexProvider = codexCreated.provider
    let codexAppliedCount = 0
    const codexSessionPort: CodexDecisionSessionPort = {
      subscribe: (listener) => codexCreated.provider.subscribe(listener),
      resolveRequest: async (input) => {
        const settled = await resolveWithCorrelatedSettlement(codexCreated.provider, input)
        if (settled.ok && settled.value.state === 'completed') codexAppliedCount += 1
        return settled
      },
    }
    const codexBridge = createCodexDecisionBridge({
      providerInstanceId: CODEX_PID,
      scopeId: SCOPE,
      coordination: workerCoord,
      session: codexSessionPort,
      defaultExpiresAt: (pending) => deriveCodexExpiresAt(pending, 600_000) as IsoTimestamp,
      resolveDomain: () => 'security',
      resolveApproverApplyPort: () => ok({ resolveRequest: codexSessionPort.resolveRequest }),
    })

    const mcpAttachment = createResolvedToolAttachment(
      {
        bindingId: 'e04-real-codex-bind' as BindingId,
        participantId: 'p_worker' as ParticipantId,
        toolsetRef: 'e04-real-mcp' as ToolsetRef,
        capabilityProfileRef: 'e04-real-cap' as CapabilityProfileRef,
        epoch: bWorker.epoch,
      },
      {
        kind: 'mcp-stdio',
        serverName: 'conductable',
        command: process.execPath,
        args: [MCP_BRIDGE_PATH],
        env: {
          CONDUCTABLE_BROKER_URL: brokerUrl,
          CONDUCTABLE_BINDING_TOKEN: brokerBinding.token,
        },
      },
    )
    await codexCreated.provider.connect()
    const codexCreatedSess = await codexCreated.provider.create(
      {
        requestId: asRequestId('e04-real-codex-create'),
        workspace: { rootPath: codexWorkDir },
        title: 'e04-real-codex',
      },
      { toolAttachment: mcpAttachment },
    )
    const codexSessRef = codexCreatedSess.data?.sessionRef
    if (!codexSessRef) throw new Error('Expected sessionRef from Codex provider.create()')
    const codexDecisionPromise = waitForDecisionOpened(workerCoord, codexSessRef.nativeId, 90_000)
    await codexCreated.provider.execute(codexSessRef, {
      kind: 'send',
      requestId: asRequestId('e04-real-codex-send'),
      content: 'Call the MCP tool conductable_send with to="p_director" and text="e04-real-codex-ping".',
    })
    const codexDecId = await codexDecisionPromise
    const codexHumanTuple = await driveNestedConductorEscalation({
      decisionId: codexDecId,
      scopeId: SCOPE,
      requestPrefix: 'e04-real-codex',
      conductor,
      leadBound,
      dirBound,
      leadCoord,
      dirCoord,
      expectedHuman: 'p_human_sec' as ParticipantId,
      expectedAccountId: SEC_ACCOUNT_ID,
      channel: tg,
    })

    // Negative Control 1: Plain-text "APPROVE <id>" delivered & observed in inbox, zero Decision mutation.
    plainTextBlockedApproval = await verifyPlainTextApprovalBlocked({
      senderBound: secBound1,
      recipientBound: dirBound,
      recipientId: 'p_director' as ParticipantId,
      workerCoord,
      scopeId: SCOPE,
      decisionId: codexHumanTuple.decisionId,
      getAppliedCount: () => codexAppliedCount,
    })

    // Negative Control 2: Cross-domain human (p_human_fin) blocked with FORBIDDEN.
    const crossRes = await finCoord.command('respondDecision', {
      requestId: asRequestId('e04-real-cross'),
      decisionId: codexHumanTuple.decisionId,
      revision: asRevision(codexHumanTuple.revision),
      expectedActionDigest: codexHumanTuple.actionDigest,
      decision: { action: 'approve' },
    })
    crossDomainBlocked = !crossRes.ok && crossRes.error.code === 'FORBIDDEN'

    // Negative Control 3: Imposter (p_worker) blocked with FORBIDDEN.
    const imposterRes = await workerCoord.command('respondDecision', {
      requestId: asRequestId('e04-real-imposter'),
      decisionId: codexHumanTuple.decisionId,
      revision: asRevision(codexHumanTuple.revision),
      expectedActionDigest: codexHumanTuple.actionDigest,
      decision: { action: 'approve' },
    })
    imposterBlocked = !imposterRes.ok && imposterRes.error.code === 'FORBIDDEN'

    // Negative Control 4: Revoked epoch-1 binding of p_human_sec blocked with FORBIDDEN.
    unwrapOk(
      await owner.organization.command('revoke', {
        requestId: asRequestId('e04-real-revoke-sec1'),
        target: { kind: 'binding', bindingId: bSec1.bindingId },
      }),
      'revoke sec1',
    )
    const revRes = await secCoord1.command('respondDecision', {
      requestId: asRequestId('e04-real-revoked-sec1'),
      decisionId: codexHumanTuple.decisionId,
      revision: asRevision(codexHumanTuple.revision),
      expectedActionDigest: codexHumanTuple.actionDigest,
      decision: { action: 'approve' },
    })
    revokedEndpointBlocked = !revRes.ok && revRes.error.code === 'FORBIDDEN' && codexAppliedCount === 0

    // Rebind p_human_sec epoch 2 and approve Codex Decision using the delivered tuple.
    const bSec2 = unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: asRequestId('bind-sec2'),
        participantId: 'p_human_sec' as ParticipantId,
        endpointRef: SEC_EP,
        primary: true,
      }),
      'bind sec2',
    )
    tokenMap.set('tok-sec-2', { endpointRef: SEC_EP, epoch: bSec2.epoch })
    const secBound2 = await auth('tok-sec-2')
    const secCoord2 = coordRuntime.viewProvider.open(makePrincipal('p_human_sec' as ParticipantId, secBound2, bSec2.epoch))
    const codexApproved = unwrapOk(
      await secCoord2.command('respondDecision', {
        requestId: asRequestId('e04-real-codex-approve'),
        decisionId: codexHumanTuple.decisionId,
        revision: asRevision(codexHumanTuple.revision),
        expectedActionDigest: codexHumanTuple.actionDigest,
        decision: { action: 'approve' },
      }),
      'approve codex',
    ).decision
    assertStrictBridgeApplied(await codexBridge.applyDecision(codexApproved), 'apply codex')
    const codexObservedModel = extractCodexModelFromTraces(codexCreated.rawTraces)
    if (codexObservedModel) models.push({ provider: 'codex', modelId: codexObservedModel, kind: 'real' })
    pushTrace('e04-real/codex-passed', { decisionId: codexDecId, codexAppliedCount, codexObservedModel })
    codexBridge.dispose()

    // -------------------------------------------------------------------------
    // LEG 2: Real DSH provider (disposable DSH_HOME, domain: 'security' -> Telegram)
    // -------------------------------------------------------------------------
    const dshToken = randomBytes(16).toString('hex')
    const dshReadyFile = join(scratchDir, 'dsh-ready.json')
    const dshPluginPath = join(scratchDir, 'e04-real-dsh-driver.mjs')
    writeDshLiveApprovalPlugin(dshPluginPath)
    const dshListeners = new Set<(ev: RuntimeEventV1) => void>()
    let dshPort = 0
    let dshAppliedCount = 0

    dshCallbackServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      if (req.headers.authorization !== `Bearer ${dshToken}`) {
        res.writeHead(403).end()
        return
      }
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { event?: RuntimeEventV1 }
      if (body.event) {
        for (const fn of dshListeners) fn(body.event)
      }
      res.writeHead(200).end('ok')
    })
    await new Promise<void>((r) => dshCallbackServer?.listen(0, '127.0.0.1', r))
    const cbPort = (dshCallbackServer.address() as AddressInfo).port
    const dshPatchPath = writeHostRestartPatch(
      dshHost.homeDir,
      [{ id: 'conductable-e04-real-dsh-driver', name: dshPluginPath }],
      'e04-real-dsh.yml',
    )
    dshBoot = await dshHost.boot({
      patches: [dshPatchPath],
      timeoutMs: 45_000,
      extraEnv: {
        E04_DSH_READY_FILE: dshReadyFile,
        E04_DSH_TOKEN: dshToken,
        E04_DSH_CALLBACK_URL: `http://127.0.0.1:${cbPort}/event`,
      },
    })
    const dshReady = await waitForFileJson<{
      ok: boolean
      port: number
      sessionRef: SessionRef
      observedModelId: string | null
      error?: string
    }>(dshReadyFile, 30_000)
    if (!dshReady.ok) throw new Error(`DSH live driver failed: ${dshReady.error ?? 'unknown'}`)
    dshPort = dshReady.port

    const dshSessionPort: DshDecisionSessionPort = {
      subscribe: (listener) => {
        dshListeners.add(listener)
        return () => { dshListeners.delete(listener) }
      },
      resolveRequest: async (input) => {
        const r = await fetch(`http://127.0.0.1:${dshPort}/resolve`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${dshToken}` },
          body: JSON.stringify(input),
        })
        const payload = (await r.json().catch(() => ({}))) as {
          ok?: boolean
          state?: string
          error?: { code?: string; message?: string }
        }
        if (!r.ok || payload.ok === false) {
          return fail(conductableError('CONFLICT', payload.error?.message ?? `DSH resolve HTTP ${r.status}`))
        }
        if (payload.state !== 'completed') {
          return ok({ state: 'in-doubt' })
        }
        dshAppliedCount += 1
        return ok({ state: 'completed' })
      },
    }
    const dshBridge = createDshDecisionBridge({
      providerInstanceId: DSH_PID,
      scopeId: SCOPE,
      coordination: workerCoord,
      session: dshSessionPort,
      defaultExpiresAt: (pending) => deriveDshExpiresAt(pending, 600_000) as IsoTimestamp,
      resolveDomain: () => 'security',
      resolveApproverApplyPort: () => ok({ resolveRequest: dshSessionPort.resolveRequest }),
    })
    const dshSendRequestId = 'e04-real-dsh-send'
    const dshSendWaiter = createCorrelatedSendSettlementWaiter(
      (listener) => {
        dshListeners.add(listener)
        return () => { dshListeners.delete(listener) }
      },
      { nativeSessionId: dshReady.sessionRef.nativeId, sendRequestId: dshSendRequestId, timeoutMs: 90_000 },
    )
    const dshDecPromise = waitForDecisionOpened(workerCoord, dshReady.sessionRef.nativeId, 90_000)
    const dshSendRes = await fetch(`http://127.0.0.1:${dshPort}/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${dshToken}` },
      body: JSON.stringify({
        requestId: dshSendRequestId,
        content: 'Call tool e04_real_approval_tool with marker="e04-real-dsh-ok".',
      }),
    })
    if (!dshSendRes.ok) {
      dshSendWaiter.cancel()
      throw new Error(`DSH /send failed with HTTP ${dshSendRes.status}`)
    }
    const dshDecId = await dshDecPromise
    const dshHumanTuple = await driveNestedConductorEscalation({
      decisionId: dshDecId,
      scopeId: SCOPE,
      requestPrefix: 'e04-real-dsh',
      conductor,
      leadBound,
      dirBound,
      leadCoord,
      dirCoord,
      expectedHuman: 'p_human_sec' as ParticipantId,
      expectedAccountId: SEC_ACCOUNT_ID,
      channel: tg,
    })
    const dshPendingSnap = (await (
      await fetch(`http://127.0.0.1:${dshPort}/snapshot`, {
        headers: { authorization: `Bearer ${dshToken}` },
      })
    ).json()) as { executed?: number }
    if ((dshPendingSnap.executed ?? 0) !== 0) {
      throw new Error(`DSH approval tool executed before approval (executed=${dshPendingSnap.executed})`)
    }
    const dshApproved = unwrapOk(
      await secCoord2.command('respondDecision', {
        requestId: asRequestId('e04-real-dsh-approve'),
        decisionId: dshHumanTuple.decisionId,
        revision: asRevision(dshHumanTuple.revision),
        expectedActionDigest: dshHumanTuple.actionDigest,
        decision: { action: 'approve' },
      }),
      'approve dsh',
    ).decision
    assertStrictBridgeApplied(await dshBridge.applyDecision(dshApproved), 'apply dsh')
    // Await correlated command.settled(outcome=completed) for the original send request (registered before /send).
    await dshSendWaiter.promise
    const dshSnapRes = await fetch(`http://127.0.0.1:${dshPort}/snapshot`, {
      headers: { authorization: `Bearer ${dshToken}` },
    })
    const dshSnapJson = (await dshSnapRes.json().catch(() => ({}))) as {
      observedModelId?: string | null
      executed?: number
    }
    const dshExecuted = typeof dshSnapJson.executed === 'number' ? dshSnapJson.executed : 0
    const dshObservedModel = extractObservedModelId(dshSnapJson.observedModelId ?? dshReady.observedModelId)
    if (dshObservedModel) models.push({ provider: 'dsh', modelId: dshObservedModel, kind: 'real' })
    pushTrace('e04-real/dsh-passed', { decisionId: dshDecId, dshAppliedCount, dshExecuted, dshObservedModel })
    dshBridge.dispose()

    // -------------------------------------------------------------------------
    // LEG 3: Real Claude provider (disposable cloned CLAUDE_CONFIG_DIR via #215, domain: 'billing' -> Discord)
    // -------------------------------------------------------------------------
    const claudeWorkDir = join(scratchDir, 'claude-work')
    mkdirSync(claudeWorkDir, { recursive: true })
    const claudeModel = options.claudeModel ?? DEFAULT_CLAUDE_MODEL
    const targetFile = join(claudeWorkDir, 'e04-claude-approved.txt')
    const expectedClaudeContent = 'E04_CLAUDE_OK'
    const claudeConfig = {
      providerInstanceId: CLAUDE_PID,
      configDir: clonedClaude.configDir,
      defaultWorkspace: { rootPath: claudeWorkDir },
      model: claudeModel,
      settingSources: ['user', 'project'] as const,
      permissionMode: 'default' as const,
    }
    const claudeTransportObs = wrapClaudeTransportForModelObservation(
      new ClaudeSdkTransport(resolveClaudeConfig(claudeConfig)),
    )
    claudeProvider = createClaudeProvider(claudeConfig, claudeTransportObs.transport)
    let claudeAppliedCount = 0
    const claudeSessionPort: ClaudeDecisionSessionPort = {
      subscribe: (listener) => claudeProvider!.subscribe(listener),
      resolveRequest: async (input) => {
        const settled = await resolveWithCorrelatedSettlement(claudeProvider!, input)
        if (settled.ok && settled.value.state === 'completed') claudeAppliedCount += 1
        return settled
      },
    }
    const claudeBridge = createClaudeDecisionBridge({
      providerInstanceId: CLAUDE_PID,
      scopeId: SCOPE,
      coordination: workerCoord,
      session: claudeSessionPort,
      defaultExpiresAt: (pending) => deriveClaudeDecisionExpiresAt(pending, 600_000) as IsoTimestamp,
      resolveDomain: () => 'billing',
      resolveApproverApplyPort: () => ok({ resolveRequest: claudeSessionPort.resolveRequest }),
    })
    const claudeCreated = await claudeProvider.create({
      requestId: asRequestId('e04-real-claude-create'),
      workspace: { rootPath: claudeWorkDir },
    })
    const claudeSessRef = claudeCreated.data?.sessionRef
    if (!claudeSessRef) throw new Error('Expected sessionRef from Claude provider.create()')
    const claudeDecPromise = waitForDecisionOpened(workerCoord, claudeSessRef.nativeId, 90_000)
    await claudeProvider.execute(claudeSessRef, {
      kind: 'send',
      requestId: asRequestId('e04-real-claude-send'),
      content: `Use the Write tool to create "${targetFile}" with exact content "${expectedClaudeContent}".`,
    })
    const claudeDecId = await claudeDecPromise
    const claudeHumanTuple = await driveNestedConductorEscalation({
      decisionId: claudeDecId,
      scopeId: SCOPE,
      requestPrefix: 'e04-real-claude',
      conductor,
      leadBound,
      dirBound,
      leadCoord,
      dirCoord,
      expectedHuman: 'p_human_fin' as ParticipantId,
      expectedAccountId: FIN_ACCOUNT_ID,
      channel: dc,
    })
    const claudeApproved = unwrapOk(
      await finCoord.command('respondDecision', {
        requestId: asRequestId('e04-real-claude-approve'),
        decisionId: claudeHumanTuple.decisionId,
        revision: asRevision(claudeHumanTuple.revision),
        expectedActionDigest: claudeHumanTuple.actionDigest,
        decision: { action: 'approve' },
      }),
      'approve claude',
    ).decision
    assertStrictBridgeApplied(await claudeBridge.applyDecision(claudeApproved), 'apply claude')
    await waitForClaudeIdle(claudeProvider, claudeSessRef)
    const claudeFileMatches =
      existsSync(targetFile) && readFileSync(targetFile, 'utf8').trim() === expectedClaudeContent
    const claudeObservedModel = claudeTransportObs.getObservedModel(claudeSessRef.nativeId)
    if (claudeObservedModel) models.push({ provider: 'claude', modelId: claudeObservedModel, kind: 'real' })
    pushTrace('e04-real/claude-passed', {
      decisionId: claudeDecId,
      claudeAppliedCount,
      claudeFileMatches,
      claudeObservedModel,
    })
    claudeBridge.dispose()
    conductor.dispose()
    coordRuntime.dispose()
    decService.dispose()

    const allSecurityPassed =
      plainTextBlockedApproval && crossDomainBlocked && imposterBlocked && revokedEndpointBlocked
    const allProvidersVerified =
      codexAppliedCount === 1 &&
      dshAppliedCount === 1 &&
      dshExecuted === 1 &&
      claudeAppliedCount === 1 &&
      claudeFileMatches
    const allModelsObserved = models.length === 3
    // With fake Telegram/Discord transports, overall E04 MUST stay NOT_VERIFIED (never PASS / release-gate eligible);
    // any failed real-provider or security assertion forces overall FAIL.
    const status: 'FAIL' | 'NOT_VERIFIED' =
      allSecurityPassed && allProvidersVerified ? 'NOT_VERIFIED' : 'FAIL'
    logs.push(
      `[E04-real] overall=${status} (allSecurityPassed=${String(allSecurityPassed)}, allProvidersVerified=${String(allProvidersVerified)}, allModelsObserved=${String(allModelsObserved)}, channelsFaked=true)`,
    )
    const subCriteria: Record<string, 'PASS' | 'FAIL' | 'NOT_VERIFIED'> = {
      nestedConductorEscalation: 'PASS',
      twoHumanDomainRouting: 'PASS',
      securityBoundaries: allSecurityPassed ? 'PASS' : 'FAIL',
      codexLiveProvider: codexAppliedCount === 1 ? 'PASS' : 'FAIL',
      dshLiveProvider: dshAppliedCount === 1 && dshExecuted === 1 ? 'PASS' : 'FAIL',
      claudeLiveProvider: claudeAppliedCount === 1 && claudeFileMatches ? 'PASS' : 'FAIL',
      observedRealModels: allModelsObserved ? 'PASS' : 'NOT_VERIFIED',
      liveChannelTransports: 'NOT_VERIFIED',
    }
    const notes =
      status === 'FAIL'
        ? 'Live mode=real E04 failed one or more real-provider or security assertions (see actual.subCriteria).'
        : 'Real-provider E04 legs (Codex, DSH, Claude in disposable D309 clones) and all 4 security controls passed over nested conductors and two domain humans; overall E04 stays NOT_VERIFIED (releaseGateEligible=false) while Telegram/Discord transports are faked.'

    const written = writeProbeEvidence({
      requirement: 'R05',
      testId: 'E04',
      status,
      mode: 'real',
      credentialsPresent: true,
      models,
      command: REAL_COMMAND,
      versions: { node: process.version, ...preflight.versions },
      expected: {
        nestedConductorEscalated: true,
        twoHumansDomainRouted: true,
        plainTextBlockedApproval: true,
        crossDomainBlocked: true,
        imposterBlocked: true,
        revokedEndpointBlocked: true,
        dshExecuted: 1,
        claudeFileMatches: true,
      },
      actual: {
        subCriteria,
        nestedConductorEscalated: true,
        escalatedPreservingDecisionId: true,
        twoHumansDomainRouted: true,
        twoHumanDomainRoutingVerified: true,
        plainTextBlockedApproval,
        crossDomainBlocked,
        imposterBlocked,
        revokedEndpointBlocked,
        allModelsObserved,
        channelsFaked: true,
        telegramDeliveries: tg.deliveries.length,
        discordDeliveries: dc.deliveries.length,
        providers: {
          codex: { decisionId: codexDecId, appliedCount: codexAppliedCount, observedModelId: codexObservedModel },
          dsh: {
            decisionId: dshDecId,
            appliedCount: dshAppliedCount,
            executed: dshExecuted,
            observedModelId: dshObservedModel,
          },
          claude: {
            decisionId: claudeDecId,
            appliedCount: claudeAppliedCount,
            fileContentMatches: claudeFileMatches,
            observedModelId: claudeObservedModel,
          },
        },
      },
      logs,
      trace,
      notes,
      ...(options.evidenceRoot ? { rootDir: options.evidenceRoot } : {}),
      caseSlug: 'e04-composed-real',
    })
    return { status, releaseGateEligible: false, manifest: written.manifest, written }
  } finally {
    if (dshBoot) await dshBoot.shutdown({ timeoutMs: 10_000 }).catch(() => undefined)
    if (dshCallbackServer) dshCallbackServer.close()
    if (dshHost) await dshHost.cleanup().catch(() => undefined)
    if (codexProvider) await codexProvider.dispose().catch(() => undefined)
    if (claudeProvider) claudeProvider.dispose()
    if (broker) await broker.close().catch(() => undefined)
    restoreClaudeEnv?.()
    decRepo?.close()
    taskDb?.close()
    msgDb?.close()
    orgDb?.close()
    clonedCodex?.dispose()
    clonedClaude?.dispose()
    if (scratchDir) rmSync(scratchDir, { recursive: true, force: true })
  }
}
