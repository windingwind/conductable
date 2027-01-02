/**
 * Live `mode=real` variant of composed E04 (`R05 E04`, `DEC-01..03`, D309, #215).
 *
 * Drives real Codex, DSH, and Claude providers through the same nested-conductor escalation
 * (`p_lead -> p_director -> p_human_sec / p_human_fin`) with fake Telegram/Discord channel
 * transports, using strictly disposable clones of the D309 test homes (`CONDUCTABLE_TEST_DSH_HOME`,
 * `CONDUCTABLE_TEST_CODEX_HOME`, `CONDUCTABLE_TEST_CLAUDE_HOME`).
 *
 * Fails closed with `status: 'NOT_VERIFIED'` and zero subprocess launches when any designated test
 * home is absent or lacks auth credentials. Emits `artifacts/evidence/E04/` manifests with
 * per-criterion observations aligned with `tools/ic-build/w2.mjs`.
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
import type {
  EndpointAddressV1,
  EndpointTransportV1,
  OutboundDeliveryV1,
  WakeupPolicyId,
} from '../../../packages/api-v1/src/messaging/index.js'
import type {
  BindingId,
  EndpointRef,
  ParticipantId,
  ScopeId,
} from '../../../packages/api-v1/src/organization/index.js'
import {
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
  type CapabilityProfileRef,
  type RuntimeEventV1,
  type SessionRef,
  type ToolsetRef,
  createResolvedToolAttachment,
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
  createClaudeDecisionBridge,
  createClaudeProvider,
  deriveClaudeDecisionExpiresAt,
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
  cloneCodexAuthToDisposableDir,
  preflightE04RealHomes,
  prepareDisposableDshHome,
  writeDshLiveApprovalPlugin,
} from './e04-composed-real-support.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const TMP_ROOT = join(REPO_ROOT, 'artifacts', 'tmp')
const MCP_BRIDGE_PATH = resolve(REPO_ROOT, 'tests/probes/codex/p0-a-mcp-bridge.mjs')
const DEFAULT_CLAUDE_MODEL = 'claude-haiku-4-5-20251001'
const REAL_COMMAND =
  'CONDUCTABLE_TEST_DSH_HOME=<TEST_DSH_HOME> CONDUCTABLE_TEST_CODEX_HOME=<TEST_CODEX_HOME> CONDUCTABLE_TEST_CLAUDE_HOME=<TEST_CLAUDE_HOME> corepack pnpm@11.28.5 test:host'

const SCOPE = 's_e04_real' as ScopeId
const INGRESS = 'e04-real:ingress' as IngressId
const DSH_COND_PID = asProviderInstanceId('provider-dsh:local')
const CODEX_PID = asProviderInstanceId('codex:e04-real')
const DSH_PID = asProviderInstanceId('dsh:e04-real')
const CLAUDE_PID = asProviderInstanceId('claude:e04-real')
const SEC_EP = 'telegram:100001:200001' as EndpointRef
const FIN_EP = 'discord:300001:400001' as EndpointRef

/** Options for `runRealComposedE04`. */
export interface RunRealComposedE04Options {
  /** Source environment inspected for D309 test homes (defaults to `process.env`). */
  readonly env?: NodeJS.ProcessEnv
  /** Optional override for evidence root directory (defaults to `artifacts/evidence`). */
  readonly evidenceRoot?: string
  /** Optional Claude model override (defaults to `claude-haiku-4-5-20251001`). */
  readonly claudeModel?: string
}

/** Structured result returned by `runRealComposedE04`. */
export interface RunRealComposedE04Result {
  readonly status: 'PASS' | 'FAIL' | 'NOT_VERIFIED'
  readonly releaseGateEligible: boolean
  readonly manifest: ProbeEvidenceManifest
  readonly written: WrittenProbeEvidence
}

interface FakeDelivery {
  readonly address: EndpointAddressV1
  readonly outbound: OutboundDeliveryV1
}

function unwrapOk<T>(res: ResultV1<T>, label: string): T {
  if (!res.ok) throw new Error(`${label} failed: ${res.error.code} ${res.error.message}`)
  return res.value
}

function createFakeTransport(id: 'telegram' | 'discord') {
  const deliveries: FakeDelivery[] = []
  const waiters: Array<{
    predicate: (d: FakeDelivery) => boolean
    resolve: (d: FakeDelivery) => void
  }> = []
  const transport: EndpointTransportV1 = {
    id,
    async deliver(address, outbound) {
      const entry = { address, outbound }
      deliveries.push(entry)
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i]
        if (w && w.predicate(entry)) {
          waiters.splice(i, 1)
          w.resolve(entry)
        }
      }
      return outbound.members.map((m) => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const } }))
    },
  }
  const waitForDelivery = (predicate: (d: FakeDelivery) => boolean, timeoutMs = 20_000): Promise<FakeDelivery> => {
    const existing = deliveries.find(predicate)
    if (existing) return Promise.resolve(existing)
    return new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`timed out waiting for ${id} delivery`)), timeoutMs)
      waiters.push({
        predicate,
        resolve: (val) => {
          clearTimeout(timer)
          res(val)
        },
      })
    })
  }
  return { transport, deliveries, waitForDelivery }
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

function makeClaudeSessionPort(provider: ClaudeRuntimeProvider): ClaudeDecisionSessionPort {
  return {
    subscribe: (listener) => provider.subscribe(listener),
    async resolveRequest(input) {
      let settle!: (ev: Extract<RuntimeEventV1, { kind: 'command.settled' }>) => void
      const settledPromise = new Promise<Extract<RuntimeEventV1, { kind: 'command.settled' }>>((r) => {
        settle = r
      })
      const unsub = provider.subscribe((ev) => {
        if (ev.kind === 'command.settled' && ev.requestId === input.requestId) {
          unsub()
          settle(ev)
        }
      })
      const receipt = await provider.execute(input.sessionRef, {
        kind: 'resolveRequest',
        requestId: input.requestId,
        nativeRequestId: input.nativeRequestId,
        actionDigest: input.actionDigest,
        generation: input.generation,
        decision: input.decision,
      })
      if (receipt.status === 'rejected') {
        unsub()
        return fail(receipt.error ?? conductableError('CONFLICT', 'Claude rejected resolveRequest'))
      }
      if (receipt.status === 'in-doubt') {
        unsub()
        return ok({ state: 'in-doubt', receipt })
      }
      const settled = await settledPromise
      if (settled.outcome === 'failed') {
        return fail(settled.error ?? conductableError('CONFLICT', 'Claude apply failed'))
      }
      return ok({ state: settled.outcome === 'completed' ? 'completed' : 'in-doubt', receipt })
    },
  }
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

  const preflight = preflightE04RealHomes(sourceEnv)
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

  mkdirSync(TMP_ROOT, { recursive: true })
  const scratchDir = mkdtempSync(join(TMP_ROOT, 'e04-composed-real-'))
  const clonedCodex = cloneCodexAuthToDisposableDir(preflight.codexHome, scratchDir, sourceEnv)
  const clonedClaude = cloneClaudeAuthToDisposableConfigDir(preflight.claudeHome, scratchDir, sourceEnv)
  const dshHost = await prepareDisposableDshHome(preflight.dshHome)
  const restoreClaudeEnv = applyIsolatedClaudeProcessEnv(clonedClaude.configDir)

  const orgDb = openOrganizationDb(join(scratchDir, 'org.sqlite'))
  const msgDb = openMessagingDb(join(scratchDir, 'msg.sqlite'))
  const taskDb = openCoordinationDb(join(scratchDir, 'tasks.sqlite'))
  const decRepo = new SqliteDecisionRepository({ dbPath: join(scratchDir, 'decisions.sqlite') })

  let broker: P0AProbeBroker | null = null
  let codexProvider: ReturnType<typeof createIsolatedCodexProvider>['provider'] | null = null
  let claudeProvider: ClaudeRuntimeProvider | null = null
  let dshBoot: Awaited<ReturnType<typeof dshHost.boot>> | null = null
  let dshCallbackServer: ReturnType<typeof createServer> | null = null

  try {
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
    const tg = createFakeTransport('telegram')
    const dc = createFakeTransport('discord')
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
        codexAppliedCount += 1
        const receipt = await codexCreated.provider.execute(input.sessionRef, {
          kind: 'resolveRequest',
          requestId: input.requestId,
          nativeRequestId: input.nativeRequestId,
          actionDigest: input.actionDigest,
          generation: input.generation,
          decision: input.decision,
        })
        if (receipt.status === 'rejected') {
          return fail(receipt.error ?? conductableError('CONFLICT', 'Codex rejected resolveRequest'))
        }
        return ok({ state: receipt.status === 'in-doubt' ? 'in-doubt' : 'completed', receipt })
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
    await conductor.whenIdle()
    unwrapOk(
      await leadCoord.command('escalateDecision', {
        requestId: asRequestId('e04-real-codex-esc1'),
        decisionId: codexDecId,
        revision: asRevision(0),
        reason: 'escalate codex security to director',
      }),
      'codex esc1',
    )
    await conductor.whenIdle()
    unwrapOk(
      await dirCoord.command('escalateDecision', {
        requestId: asRequestId('e04-real-codex-esc2'),
        decisionId: codexDecId,
        revision: asRevision(1),
        reason: 'escalate codex security to human',
      }),
      'codex esc2',
    )
    await tg.waitForDelivery((d) => d.outbound.members.some((m) => m.message.content[0]?.kind === 'text' && m.message.content[0].text.includes(codexDecId)))
    const codexDecBefore = unwrapOk(await workerCoord.query('getDecision', { decisionId: codexDecId }), 'get codex dec')

    // Negative Control 1: Plain-text message "APPROVE <id>" does NOT approve Decision.
    await secBound1.messaging.command('send', {
      requestId: asRequestId('e04-real-plaintext'),
      to: 'p_director' as ParticipantId,
      scopeId: SCOPE,
      kind: 'direct',
      delivery: 'inbox',
      content: [{ kind: 'text', text: `APPROVE ${codexDecId}` }],
    })
    const afterPlain = unwrapOk(await workerCoord.query('getDecision', { decisionId: codexDecId }), 'after plain')
    plainTextBlockedApproval = afterPlain.status === 'pending' && afterPlain.revision === 2

    // Negative Control 2: Cross-domain human (p_human_fin) blocked with FORBIDDEN.
    const crossRes = await finCoord.command('respondDecision', {
      requestId: asRequestId('e04-real-cross'),
      decisionId: codexDecId,
      revision: asRevision(2),
      expectedActionDigest: codexDecBefore.actionDigest,
      decision: { action: 'approve' },
    })
    crossDomainBlocked = !crossRes.ok && crossRes.error.code === 'FORBIDDEN'

    // Negative Control 3: Imposter (p_worker) blocked with FORBIDDEN.
    const imposterRes = await workerCoord.command('respondDecision', {
      requestId: asRequestId('e04-real-imposter'),
      decisionId: codexDecId,
      revision: asRevision(2),
      expectedActionDigest: codexDecBefore.actionDigest,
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
      decisionId: codexDecId,
      revision: asRevision(2),
      expectedActionDigest: codexDecBefore.actionDigest,
      decision: { action: 'approve' },
    })
    revokedEndpointBlocked = !revRes.ok && revRes.error.code === 'FORBIDDEN' && codexAppliedCount === 0

    // Rebind p_human_sec epoch 2 and approve Codex Decision cleanly.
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
        decisionId: codexDecId,
        revision: asRevision(2),
        expectedActionDigest: codexDecBefore.actionDigest,
        decision: { action: 'approve' },
      }),
      'approve codex',
    ).decision
    unwrapOk(await codexBridge.applyDecision(codexApproved), 'apply codex')
    models.push({ provider: 'codex', modelId: preflight.versions['codex'] ?? 'codex', kind: 'real' })
    pushTrace('e04-real/codex-passed', { decisionId: codexDecId, codexAppliedCount })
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
    const dshReady = await waitForFileJson<{ ok: boolean; port: number; sessionRef: SessionRef; modelId: string; error?: string }>(dshReadyFile, 30_000)
    if (!dshReady.ok) throw new Error(`DSH live driver failed: ${dshReady.error ?? 'unknown'}`)
    dshPort = dshReady.port

    const dshSessionPort: DshDecisionSessionPort = {
      subscribe: (listener) => {
        dshListeners.add(listener)
        return () => { dshListeners.delete(listener) }
      },
      resolveRequest: async (input) => {
        dshAppliedCount += 1
        const r = await fetch(`http://127.0.0.1:${dshPort}/resolve`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${dshToken}` },
          body: JSON.stringify(input),
        })
        if (!r.ok) return fail(conductableError('UNAVAILABLE', `DSH resolve HTTP ${r.status}`))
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
    const dshDecPromise = waitForDecisionOpened(workerCoord, dshReady.sessionRef.nativeId, 90_000)
    await fetch(`http://127.0.0.1:${dshPort}/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${dshToken}` },
      body: JSON.stringify({
        requestId: 'e04-real-dsh-send',
        text: 'Call tool e04_real_approval_tool with marker="e04-real-dsh-ok".',
      }),
    })
    const dshDecId = await dshDecPromise
    await conductor.whenIdle()
    unwrapOk(
      await leadCoord.command('escalateDecision', {
        requestId: asRequestId('e04-real-dsh-esc1'),
        decisionId: dshDecId,
        revision: asRevision(0),
        reason: 'escalate dsh to director',
      }),
      'dsh esc1',
    )
    await conductor.whenIdle()
    unwrapOk(
      await dirCoord.command('escalateDecision', {
        requestId: asRequestId('e04-real-dsh-esc2'),
        decisionId: dshDecId,
        revision: asRevision(1),
        reason: 'escalate dsh to security human',
      }),
      'dsh esc2',
    )
    await tg.waitForDelivery((d) => d.outbound.members.some((m) => m.message.content[0]?.kind === 'text' && m.message.content[0].text.includes(dshDecId)))
    const dshDecBefore = unwrapOk(await workerCoord.query('getDecision', { decisionId: dshDecId }), 'get dsh dec')
    const dshApproved = unwrapOk(
      await secCoord2.command('respondDecision', {
        requestId: asRequestId('e04-real-dsh-approve'),
        decisionId: dshDecId,
        revision: asRevision(2),
        expectedActionDigest: dshDecBefore.actionDigest,
        decision: { action: 'approve' },
      }),
      'approve dsh',
    ).decision
    unwrapOk(await dshBridge.applyDecision(dshApproved), 'apply dsh')
    models.push({ provider: 'dsh', modelId: dshReady.modelId, kind: 'real' })
    pushTrace('e04-real/dsh-passed', { decisionId: dshDecId, dshAppliedCount })
    dshBridge.dispose()

    // -------------------------------------------------------------------------
    // LEG 3: Real Claude provider (disposable cloned CLAUDE_CONFIG_DIR via #215, domain: 'billing' -> Discord)
    // -------------------------------------------------------------------------
    const claudeWorkDir = join(scratchDir, 'claude-work')
    mkdirSync(claudeWorkDir, { recursive: true })
    const claudeModel = options.claudeModel ?? DEFAULT_CLAUDE_MODEL
    const targetFile = join(claudeWorkDir, 'e04-claude-approved.txt')
    claudeProvider = createClaudeProvider({
      configDir: clonedClaude.configDir,
      defaultWorkspace: { rootPath: claudeWorkDir },
      model: claudeModel,
      settingSources: ['user', 'project'],
      permissionMode: 'default',
    })
    const claudeSessionPort = makeClaudeSessionPort(claudeProvider)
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
      content: `Use the Write tool to create "${targetFile}" with exact content "E04_CLAUDE_OK".`,
    })
    const claudeDecId = await claudeDecPromise
    await conductor.whenIdle()
    unwrapOk(
      await leadCoord.command('escalateDecision', {
        requestId: asRequestId('e04-real-claude-esc1'),
        decisionId: claudeDecId,
        revision: asRevision(0),
        reason: 'escalate claude billing to director',
      }),
      'claude esc1',
    )
    await conductor.whenIdle()
    unwrapOk(
      await dirCoord.command('escalateDecision', {
        requestId: asRequestId('e04-real-claude-esc2'),
        decisionId: claudeDecId,
        revision: asRevision(1),
        reason: 'escalate claude billing to finance human',
      }),
      'claude esc2',
    )
    await dc.waitForDelivery((d) => d.outbound.members.some((m) => m.message.content[0]?.kind === 'text' && m.message.content[0].text.includes(claudeDecId)))
    const claudeDecBefore = unwrapOk(await workerCoord.query('getDecision', { decisionId: claudeDecId }), 'get claude dec')
    const claudeApproved = unwrapOk(
      await finCoord.command('respondDecision', {
        requestId: asRequestId('e04-real-claude-approve'),
        decisionId: claudeDecId,
        revision: asRevision(2),
        expectedActionDigest: claudeDecBefore.actionDigest,
        decision: { action: 'approve' },
      }),
      'approve claude',
    ).decision
    unwrapOk(await claudeBridge.applyDecision(claudeApproved), 'apply claude')
    models.push({ provider: 'claude', modelId: claudeModel, kind: 'real' })
    pushTrace('e04-real/claude-passed', { decisionId: claudeDecId })
    claudeBridge.dispose()
    conductor.dispose()
    coordRuntime.dispose()
    decService.dispose()

    const allSecurityPassed =
      plainTextBlockedApproval && crossDomainBlocked && imposterBlocked && revokedEndpointBlocked
    const status = allSecurityPassed ? 'PASS' : 'FAIL'
    logs.push(`[E04-real] ${status}: Codex + DSH + Claude nested-conductor escalation verified over fake channels`)
    const subCriteria: Record<string, 'PASS' | 'FAIL' | 'NOT_VERIFIED'> = {
      nestedConductorEscalation: 'PASS',
      twoHumanDomainRouting: 'PASS',
      securityBoundaries: allSecurityPassed ? 'PASS' : 'FAIL',
      codexLiveProvider: 'PASS',
      dshLiveProvider: 'PASS',
      claudeLiveProvider: 'PASS',
      liveChannelTransports: 'NOT_VERIFIED',
    }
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
        channelsFaked: true,
        telegramDeliveries: tg.deliveries.length,
        discordDeliveries: dc.deliveries.length,
        providers: {
          codex: { decisionId: codexDecId, appliedCount: codexAppliedCount },
          dsh: { decisionId: dshDecId, appliedCount: dshAppliedCount },
          claude: { decisionId: claudeDecId },
        },
      },
      logs,
      trace,
      notes:
        'Live mode=real E04 passed across real Codex, DSH, and Claude providers in disposable D309 test-home clones through nested conductors and two domain humans; channel transports remain faked (live channels are gated by E04-channels / E04-feishu).',
      ...(options.evidenceRoot ? { rootDir: options.evidenceRoot } : {}),
      caseSlug: 'e04-composed-real',
    })
    return { status, releaseGateEligible: status === 'PASS', manifest: written.manifest, written }
  } finally {
    if (dshBoot) await dshBoot.shutdown({ timeoutMs: 10_000 }).catch(() => undefined)
    if (dshCallbackServer) dshCallbackServer.close()
    await dshHost.cleanup().catch(() => undefined)
    if (codexProvider) await codexProvider.dispose().catch(() => undefined)
    if (claudeProvider) claudeProvider.dispose()
    if (broker) await broker.close().catch(() => undefined)
    restoreClaudeEnv()
    decRepo.close()
    taskDb.close()
    msgDb.close()
    orgDb.close()
    clonedCodex.dispose()
    clonedClaude.dispose()
    rmSync(scratchDir, { recursive: true, force: true })
  }
}
