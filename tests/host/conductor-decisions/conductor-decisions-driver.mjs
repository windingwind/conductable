/**
 * Real-DSH-host driver plugin for `@conductable/conductor` + `@conductable/coordination` Decisions
 * (R05 DEC-01..03, R08 REC-01..02, ADR-0011 §§2-6).
 *
 * Runs inside the pinned official DSH CLI across two separate host processes:
 * 1. `seed-and-kill`: sets up organization participants/scopes/grants/bindings, verifies Cordis
 *    `BoundClientV1.coordination` fail-closed behavior, runs nested >=2-level conductor wakes +
 *    escalation + durable SQLite commit, then pauses for `SIGKILL`.
 * 2. `recover-and-verify`: reboots against the same isolated `DSH_HOME`, verifies Decision &
 *    idempotency durability across `SIGKILL`, manual human approval with conductor disabled, and
 *    safe expiry of a stale volatile native request with zero blind resend.
 */
import { appendFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { ok, fail, conductableError } from '../../../packages/api-v1/lib/common/index.js'
import { COORDINATION_ACTIONS } from '../../../packages/api-v1/lib/coordination/index.js'
import { makeSessionRef } from '../../../packages/api-v1/lib/session/index.js'
import { createConductorRuntime } from '../../../packages/conductor/lib/index.js'
import {
  CoordinationRepository,
  createCoordinationRuntime,
  createDecisionService,
  deterministicApplyRequestId,
  openCoordinationDb,
  SqliteDecisionRepository,
} from '../../../packages/coordination/lib/index.js'

/** Cordis plugin name. */
export const name = 'conductable-conductor-decisions-driver'

/** Injects real access, organization, messaging, and coordination services from mounted plugins. */
export const inject = [
  'conductableAccessV1',
  'conductableOrganizationV1',
  'conductableMessagingV1',
  'conductableCoordinationV1',
]

const TEST_INGRESS_ID = 'conductor-decisions:ingress'
const DSH_PID = 'provider-dsh:local'
const WORKER_TARGET = makeSessionRef(DSH_PID, 'worker-host-1')
const SCOPE = 's_dec'
const T0 = '2027-01-01T12:00:00.000Z'
const EXP = '2028-01-01T00:00:00.000Z'

function emit(tracePath, event, data = {}) {
  appendFileSync(tracePath, `${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`, 'utf8')
}

function unwrapOk(res, label) {
  if (!res || !res.ok) {
    throw new Error(`${label} failed: ${res?.error?.code ?? 'UNKNOWN'} ${res?.error?.message ?? ''}`)
  }
  return res.value
}

function parseAndAssertWake(inboxItems, expected) {
  for (const item of inboxItems) {
    const part = item?.message?.content?.[0]
    if (!part || part.kind !== 'text' || typeof part.text !== 'string') continue
    const field = (key) => {
      const m = new RegExp(`(?:^|\\s)${key}=([^\\s]+)`).exec(part.text)
      return m?.[1]
    }
    const parsed = {
      to: item.message.to,
      decisionId: field('decisionId'),
      revision: Number(field('revision')),
      stage: Number(field('stage')),
      actionDigest: field('actionDigest'),
    }
    if (
      parsed.to === expected.to &&
      parsed.decisionId === expected.decisionId &&
      parsed.revision === expected.revision &&
      parsed.stage === expected.stage &&
      parsed.actionDigest === expected.actionDigest
    ) {
      return parsed
    }
  }
  throw new Error(`no matching wake in inbox for ${JSON.stringify(expected)}; saw ${JSON.stringify(inboxItems)}`)
}

function makePrincipal(participantId, epoch = 1) {
  return {
    namespace: `ns:${participantId}:${epoch}`,
    subject: { kind: 'participant', participantId, epoch },
    check: () => ok(undefined),
    authorize: async () => ok(undefined),
    onInvalidated: () => () => undefined,
  }
}

function makeEscalationPolicy() {
  return {
    id: 'pol-host-dec-01-03',
    evaluate: (input) => {
      const human = input.domain === 'billing' ? 'p_human_fin' : 'p_human_sec'
      return {
        route: [
          { stageIndex: 0, approverId: 'p_lead', kind: 'conductor', domain: input.domain },
          { stageIndex: 1, approverId: 'p_director', kind: 'conductor', domain: input.domain },
          { stageIndex: 2, approverId: human, kind: 'human', domain: input.domain },
        ],
        reason: `nested conductors -> ${human}`,
      }
    },
  }
}

function makeConductorClient(participantId, coordClient, orgClient, msgClient, sessionRef) {
  return {
    check: () => ok(undefined),
    onInvalidated: () => () => undefined,
    organization: orgClient,
    messaging: msgClient,
    coordination: coordClient,
    session: {
      query: async (qName, input) => {
        if (qName === 'get' && input.sessionId === sessionRef.id) return ok({ ref: sessionRef })
        return fail(conductableError('NOT_FOUND', 'session not found'))
      },
      command: async (cName, input) => {
        if (cName === 'resume' || cName === 'create') {
          return ok({
            requestId: input.requestId,
            operation: cName,
            payloadDigest: 'sha256:host-sess',
            state: 'completed',
            sessionId: sessionRef.id,
            created: { sessionRef, nativeState: 'created' },
            createdAt: T0,
            updatedAt: T0,
            replayed: false,
          })
        }
        return fail(conductableError('UNSUPPORTED', `unsupported ${cName}`))
      },
      subscribe: () => () => undefined,
    },
  }
}

async function setupOrgAndBindings(access) {
  const owner = unwrapOk(
    await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
    'authenticate localOwner',
  )
  const caps = [
    ...Object.values(COORDINATION_ACTIONS),
    'messaging.send',
    'messaging.read',
    'organization.read',
  ]
  const participants = ['p_worker', 'p_lead', 'p_director', 'p_human_sec', 'p_human_fin']
  unwrapOk(
    await owner.organization.command('commit', {
      requestId: 'host-dec-org-setup',
      changes: [
        { kind: 'createScope', id: SCOPE, name: 'Decision Scope', parentUnitId: 'personal' },
        ...participants.map((id) => ({
          kind: 'createParticipant',
          id,
          participantKind: id.startsWith('p_human') ? 'human' : 'agent',
          name: id,
        })),
        ...participants.map((id) => ({ kind: 'addMember', memberId: id, scopeId: SCOPE })),
        ...participants.flatMap((id) =>
          caps.map((cap) => ({ kind: 'grantCapability', principalId: id, capability: cap, scopeId: SCOPE })),
        ),
      ],
    }),
    'org setup commit',
  )

  const leadRef = makeSessionRef(DSH_PID, 'cond-lead-host')
  const dirRef = makeSessionRef(DSH_PID, 'cond-dir-host')
  const leadEp = `${DSH_PID}:cond-lead-host`
  const dirEp = `${DSH_PID}:cond-dir-host`
  const bLead = unwrapOk(
    await owner.organization.command('bindEndpoint', {
      requestId: 'host-dec-bind-lead',
      participantId: 'p_lead',
      endpointRef: leadEp,
      primary: true,
    }),
    'bind p_lead',
  )
  const bDir = unwrapOk(
    await owner.organization.command('bindEndpoint', {
      requestId: 'host-dec-bind-dir',
      participantId: 'p_director',
      endpointRef: dirEp,
      primary: true,
    }),
    'bind p_director',
  )

  const disposeIngress = access.register('ingress', {
    id: TEST_INGRESS_ID,
    accepts: ['endpointBinding'],
    async verify(cred) {
      if (cred.kind !== 'endpointBinding') return undefined
      if (cred.token === 'tok-lead') return { endpointRef: leadEp, epoch: bLead.epoch }
      if (cred.token === 'tok-dir') return { endpointRef: dirEp, epoch: bDir.epoch }
      return undefined
    },
  })

  const leadBound = unwrapOk(
    await access.authenticate({ kind: 'endpointBinding', ingressId: TEST_INGRESS_ID, token: 'tok-lead' }),
    'auth p_lead',
  )
  const dirBound = unwrapOk(
    await access.authenticate({ kind: 'endpointBinding', ingressId: TEST_INGRESS_ID, token: 'tok-dir' }),
    'auth p_director',
  )
  return { owner, leadBound, dirBound, leadRef, dirRef, disposeIngress }
}

async function runSeedAndHold(access, decisionDbPath, taskDbPath, tracePath) {
  const { owner, leadBound, dirBound, leadRef, dirRef, disposeIngress } = await setupOrgAndBindings(access)

  // Verify the Cordis-mounted BoundClientV1.coordination wires native verifyNativeRequest and rejects non-existent targets.
  if (!owner.coordination) throw new Error('BoundClientV1.coordination missing on owner client')
  const unverified = await owner.coordination.command('requestDecision', {
    requestId: 'req-cordis-unverified',
    scopeId: SCOPE,
    target: WORKER_TARGET,
    nativeRequestId: 'nr-unverified',
    actionDigest: 'sha256:unverified',
    sessionGeneration: 1,
    expiresAt: EXP,
  })
  if (unverified.ok || unverified.error.code !== 'NOT_FOUND') {
    throw new Error(`expected NOT_FOUND for unverified Cordis requestDecision, got ${JSON.stringify(unverified)}`)
  }

  const taskDb = openCoordinationDb(taskDbPath)
  const decRepo = new SqliteDecisionRepository({ dbPath: decisionDbPath })
  const decService = createDecisionService({
    repository: decRepo,
    verifyNativeRequest: async () => ok(undefined),
    clock: () => T0,
  })
  const runtime = createCoordinationRuntime({
    repository: new CoordinationRepository(taskDb),
    decisionService: decService,
    autoDispatchDecisionApply: false,
  })
  runtime.registry.register('escalationPolicy', makeEscalationPolicy())

  const workerCoord = runtime.viewProvider.open(makePrincipal('p_worker'))
  const leadCoord = runtime.viewProvider.open(makePrincipal('p_lead'))
  const dirCoord = runtime.viewProvider.open(makePrincipal('p_director'))

  // R08 Stage 6: start conductor automation LAST after durable stores & policies are ready.
  const conductor = createConductorRuntime({
    bindings: [
      {
        participantId: 'p_lead',
        client: makeConductorClient('p_lead', leadCoord, leadBound.organization, leadBound.messaging, leadRef),
        providerInstanceId: DSH_PID,
        sessionId: leadRef.id,
      },
      {
        participantId: 'p_director',
        client: makeConductorClient('p_director', dirCoord, dirBound.organization, dirBound.messaging, dirRef),
        providerInstanceId: DSH_PID,
        sessionId: dirRef.id,
      },
    ],
    clock: () => T0,
  })
  conductor.start()

  // Decision 1 (security): Lead wakes -> escalates to Director -> Director wakes -> escalates to Human.
  const d1 = unwrapOk(
    await workerCoord.command('requestDecision', {
      requestId: 'host-dec-1-open',
      scopeId: SCOPE,
      target: WORKER_TARGET,
      nativeRequestId: 'nr-host-1',
      actionDigest: 'sha256:host-1',
      sessionGeneration: 1,
      domain: 'security',
      expiresAt: EXP,
    }),
    'open d1',
  ).decision
  await conductor.whenIdle()
  const leadInbox1 = unwrapOk(await leadBound.messaging.query('inbox', { scopeId: SCOPE }), 'lead inbox').items
  const leadWake = parseAndAssertWake(leadInbox1, {
    to: 'p_lead',
    decisionId: d1.id,
    stage: 0,
    revision: 0,
    actionDigest: 'sha256:host-1',
  })

  unwrapOk(
    await leadCoord.command('escalateDecision', {
      requestId: 'host-dec-1-esc-1',
      decisionId: leadWake.decisionId,
      revision: leadWake.revision,
      reason: 'escalate to director',
    }),
    'escalate d1 -> director',
  )
  await conductor.whenIdle()
  const dirInbox1 = unwrapOk(await dirBound.messaging.query('inbox', { scopeId: SCOPE }), 'dir inbox').items
  const dirWake = parseAndAssertWake(dirInbox1, {
    to: 'p_director',
    decisionId: d1.id,
    stage: 1,
    revision: 1,
    actionDigest: 'sha256:host-1',
  })

  unwrapOk(
    await dirCoord.command('escalateDecision', {
      requestId: 'host-dec-1-esc-2',
      decisionId: dirWake.decisionId,
      revision: dirWake.revision,
      reason: 'escalate to security human',
    }),
    'escalate d1 -> human',
  )

  // Decision 2 (billing): approved & committed to SQLite outbox right before SIGKILL.
  const d2 = unwrapOk(
    await workerCoord.command('requestDecision', {
      requestId: 'host-dec-2-open',
      scopeId: SCOPE,
      target: WORKER_TARGET,
      nativeRequestId: 'nr-host-2',
      actionDigest: 'sha256:host-2',
      sessionGeneration: 1,
      domain: 'billing',
      expiresAt: EXP,
    }),
    'open d2',
  ).decision
  unwrapOk(
    await leadCoord.command('respondDecision', {
      requestId: 'host-dec-2-approve',
      decisionId: d2.id,
      revision: 0,
      expectedActionDigest: 'sha256:host-2',
      decision: { action: 'approve' },
    }),
    'approve d2',
  )
  const preKillCorr = decRepo.getApplyCorrelation(d2.id)
  if (
    !preKillCorr ||
    preKillCorr.applyRequestId !== deterministicApplyRequestId(d2.id, 1) ||
    preKillCorr.approverNamespace !== 'ns:p_lead:1' ||
    preKillCorr.dispatchable !== true
  ) {
    throw new Error(`expected dispatchable d2 outbox correlation before SIGKILL, got ${JSON.stringify(preKillCorr)}`)
  }

  emit(tracePath, 'driver/ready-for-sigkill', { d1Id: d1.id, d2Id: d2.id, leadWakes: leadInbox1.length, dirWakes: dirInbox1.length })
  // Hold process alive until parent sends SIGKILL; keep cleanup references in closure.
  await new Promise(() => {
    void disposeIngress
    void conductor
  })
}

async function runRecoverAndVerify(decisionDbPath, taskDbPath, tracePath, d1Id, d2Id) {
  const mode = statSync(decisionDbPath).mode & 0o777
  if (mode !== 0o600) throw new Error(`expected 0600 on ${decisionDbPath}, got ${mode.toString(8)}`)

  const taskDb = openCoordinationDb(taskDbPath)
  const decRepo = new SqliteDecisionRepository({ dbPath: decisionDbPath })
  const resolveSpyCalls = []
  const spySession = {
    command: async (cName, input) => {
      if (cName === 'resolveRequest') {
        resolveSpyCalls.push({ requestId: input.requestId, nativeRequestId: input.nativeRequestId })
        return ok({
          requestId: input.requestId,
          operation: 'resolveRequest',
          payloadDigest: 'sha256:spy',
          state: 'completed',
          sessionId: input.sessionId,
          createdAt: T0,
          updatedAt: T0,
          replayed: false,
        })
      }
      return fail(conductableError('UNSUPPORTED', `unsupported ${cName}`))
    },
    query: async () => fail(conductableError('NOT_FOUND', 'no apply command')),
    subscribe: () => () => undefined,
  }
  const decService = createDecisionService({
    repository: decRepo,
    verifyNativeRequest: async () => ok(undefined),
    resolveSessionClient: () => spySession,
    clock: () => T0,
  })
  const runtime = createCoordinationRuntime({
    repository: new CoordinationRepository(taskDb),
    decisionService: decService,
    resolveSessionClient: () => spySession,
    autoDispatchDecisionApply: false,
  })

  try {
    const leadPrincipal = makePrincipal('p_lead')
    const humanSecPrincipal = makePrincipal('p_human_sec')
    const leadCoord = runtime.viewProvider.open(leadPrincipal)
    const humanSecCoord = runtime.viewProvider.open(humanSecPrincipal)

    // 1. Decision 1 survived SIGKILL at stage 2, rev 2; original escalate requestId replays idempotently.
    const got1 = unwrapOk(await humanSecCoord.query('getDecision', { decisionId: d1Id }), 'get d1 after restart')
    if (got1.status !== 'pending' || got1.currentStage !== 2 || got1.revision !== 2) {
      throw new Error(`unexpected d1 state after restart: ${JSON.stringify(got1)}`)
    }
    const replay = unwrapOk(
      await leadCoord.command('escalateDecision', {
        requestId: 'host-dec-1-esc-1',
        decisionId: d1Id,
        revision: 0,
        reason: 'escalate to director',
      }),
      'idempotent replay d1 escalate',
    )
    if (!replay.replayed) throw new Error('expected replayed=true on post-restart escalate retry')

    // 2. Manual human approval works with conductor completely disabled (not even started).
    const approved1 = unwrapOk(
      await humanSecCoord.command('respondDecision', {
        requestId: 'host-dec-1-human-approve',
        decisionId: d1Id,
        revision: 2,
        expectedActionDigest: 'sha256:host-1',
        decision: { action: 'approve' },
      }),
      'human approve d1',
    ).decision
    if (approved1.status !== 'approved') throw new Error(`expected d1 approved, got ${approved1.status}`)

    // 3. Decision 2 AND its apply outbox correlation survived SIGKILL intact.
    const got2 = unwrapOk(await leadCoord.query('getDecision', { decisionId: d2Id }), 'get d2 after restart')
    if (got2.status !== 'approved' || got2.applyState !== 'pending') {
      throw new Error(`unexpected d2 state after restart: ${JSON.stringify(got2)}`)
    }
    const corrBefore = decRepo.getApplyCorrelation(d2Id)
    const expectedApplyReqId = deterministicApplyRequestId(d2Id, 1)
    if (
      !corrBefore ||
      corrBefore.applyRequestId !== expectedApplyReqId ||
      corrBefore.approverNamespace !== 'ns:p_lead:1' ||
      corrBefore.dispatchable !== true
    ) {
      throw new Error(`unexpected d2 outbox correlation after SIGKILL: ${JSON.stringify(corrBefore)}`)
    }

    // 4. Volatile native request expiry fences the outbox row; subsequent dispatchApply sends 0 commands.
    await decService.handleSessionEvent({
      kind: 'request.closed',
      source: 'native-event',
      providerInstanceId: DSH_PID,
      generation: 1,
      confidence: 'high',
      sequence: 1,
      occurredAt: T0,
      sessionRef: WORKER_TARGET,
      nativeRequestId: 'nr-host-2',
      requestGeneration: 1,
      status: 'expired',
    })
    const corrAfter = decRepo.getApplyCorrelation(d2Id)
    if (!corrAfter || corrAfter.dispatchable !== false) {
      throw new Error(`expected d2 outbox correlation fenced (dispatchable=false), got ${JSON.stringify(corrAfter)}`)
    }
    const postExpireDispatch = unwrapOk(
      await decService.dispatchApply(d2Id, { principal: leadPrincipal, session: spySession }),
      'dispatchApply on expired d2',
    )
    if (postExpireDispatch.status !== 'expired' || postExpireDispatch.applyState !== 'not-applied') {
      throw new Error(`expected d2 expired/not-applied after dispatchApply, got ${JSON.stringify(postExpireDispatch)}`)
    }
    const blindResendCount = resolveSpyCalls.length
    if (blindResendCount !== 0) {
      throw new Error(`expected 0 blind resends for expired d2, got ${JSON.stringify(resolveSpyCalls)}`)
    }

    // 5. Positive control: dispatchApply on live pending-apply d1 DOES invoke spySession.command('resolveRequest').
    const liveDispatch = unwrapOk(
      await decService.dispatchApply(d1Id, { principal: humanSecPrincipal, session: spySession }),
      'positive control dispatchApply on d1',
    )
    if (
      liveDispatch.applyState !== 'applied' ||
      resolveSpyCalls.length !== 1 ||
      resolveSpyCalls[0]?.nativeRequestId !== 'nr-host-1'
    ) {
      throw new Error(`positive control spy failed: ${JSON.stringify({ liveDispatch, resolveSpyCalls })}`)
    }

    emit(tracePath, 'driver/verify-ok', {
      d1Status: approved1.status,
      d2Status: postExpireDispatch.status,
      d2ApplyState: postExpireDispatch.applyState,
      blindResendCount,
      positiveControlCount: resolveSpyCalls.length,
    })
  } finally {
    runtime.dispose()
    decService.dispose()
    decRepo.close()
    taskDb.close()
  }
}

/** Cordis plugin entry point executed inside the real DSH host. */
export function apply(ctx) {
  const phase = process.env.COND_DEC_PHASE
  const tracePath = process.env.COND_DEC_TRACE_FILE
  const dshHome = process.env.DSH_HOME
  if (!phase || !tracePath || !dshHome) return

  const decisionDbPath = join(dshHome, 'conductor-decisions.sqlite')
  const taskDbPath = join(dshHome, 'conductor-tasks.sqlite')
  const access = ctx.conductableAccessV1

  const run = async () => {
    try {
      if (phase === 'seed-and-kill') {
        await runSeedAndHold(access, decisionDbPath, taskDbPath, tracePath)
      } else if (phase === 'recover-and-verify') {
        await runRecoverAndVerify(
          decisionDbPath,
          taskDbPath,
          tracePath,
          process.env.COND_DEC_D1_ID,
          process.env.COND_DEC_D2_ID,
        )
      }
    } catch (err) {
      emit(tracePath, 'probe/error', { message: err instanceof Error ? err.message : String(err) })
      process.exitCode = 1
    }
  }
  void run()
}
