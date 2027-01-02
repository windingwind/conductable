/**
 * Real-host integration & restart-durability driver plugin for `@conductable/coordination` (R04; ADR-0010).
 *
 * Loaded alongside the built `@conductable/session`, `@conductable/organization`, and
 * `@conductable/coordination` plugins inside the pinned official DSH CLI across two separate
 * host processes (`seed` -> real process restart -> `verify`).
 */
import { appendFileSync } from 'node:fs'
import { COORDINATION_ACTIONS, taskResourceRef } from '../../../packages/api-v1/lib/coordination/index.js'
import { makeSessionRef } from '../../../packages/api-v1/lib/session/index.js'

/** Cordis plugin name. */
export const name = 'conductable-coordination-host-driver'

/** Injects real access, organization, coordination, and recovery gate services from the mounted plugins. */
export const inject = [
  'conductableAccessV1',
  'conductableOrganizationV1',
  'conductableCoordinationV1',
  'conductableRecoveryGateV1',
]

const TEST_INGRESS_ID = 'coord-host:ingress'
const SESS_A = makeSessionRef('claude:host', 'sess-coord-a')
const SESS_B = makeSessionRef('codex:host', 'sess-coord-b')

function emit(traceFile, record) {
  appendFileSync(traceFile, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`, 'utf8')
}

function unwrapOk(res, label) {
  if (!res || !res.ok) {
    throw new Error(`${label} failed: ${res?.error?.code ?? 'UNKNOWN'} ${res?.error?.message ?? ''}`)
  }
  return res.value
}

async function assertLiveExtTaskReadGrant(ownerClient, taskId, label) {
  const grants = unwrapOk(
    await ownerClient.organization.query('grants', { principalId: 'p_ext', scopeId: 's_coord' }),
    `${label} query grants`,
  ).items
  const expectedResource = taskResourceRef(taskId)
  const live = grants.find(
    (g) =>
      g.capability === COORDINATION_ACTIONS.taskRead &&
      g.resourceRef === expectedResource &&
      typeof g.expiresAt === 'string' &&
      Date.parse(g.expiresAt) > Date.now(),
  )
  if (!live) {
    throw new Error(`${label}: expected active unexpired taskRead grant for p_ext on ${expectedResource}`)
  }
}

function registerTestIngress(access, bindings) {
  return access.register('ingress', {
    id: TEST_INGRESS_ID,
    accepts: ['endpointBinding'],
    async verify(cred) {
      if (cred.kind !== 'endpointBinding') return undefined
      const match = bindings[cred.token]
      return match ? { endpointRef: match.endpointRef, epoch: match.epoch } : undefined
    },
  })
}

async function runSeedPhase(access, coordination, traceFile) {
  const ownerClient = unwrapOk(
    await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
    'authenticate localOwner',
  )
  if (!ownerClient.coordination) throw new Error('BoundClientV1.coordination missing on ownerClient')

  const allCaps = Object.values(COORDINATION_ACTIONS)
  unwrapOk(
    await ownerClient.organization.command('commit', {
      requestId: 'coord-host-org-setup',
      changes: [
        { kind: 'createScope', id: 's_coord', name: 'Coord Scope', parentUnitId: 'personal' },
        { kind: 'createScope', id: 's_other', name: 'Other Scope', parentUnitId: 'personal' },
        { kind: 'createParticipant', id: 'p_lead', participantKind: 'agent', name: 'Lead' },
        { kind: 'createParticipant', id: 'p_worker', participantKind: 'agent', name: 'Worker' },
        { kind: 'createParticipant', id: 'p_ext', participantKind: 'agent', name: 'External' },
        { kind: 'addMember', memberId: 'p_lead', scopeId: 's_coord' },
        { kind: 'addMember', memberId: 'p_worker', scopeId: 's_coord' },
        { kind: 'addMember', memberId: 'p_ext', scopeId: 's_other' },
        ...allCaps.map((cap) => ({ kind: 'grantCapability', principalId: 'p_lead', capability: cap, scopeId: 's_coord' })),
        ...allCaps.map((cap) => ({ kind: 'grantCapability', principalId: 'p_worker', capability: cap, scopeId: 's_coord' })),
      ],
    }),
    'org setup commit',
  )

  const bLead = unwrapOk(
    await ownerClient.organization.command('bindEndpoint', {
      requestId: 'coord-bind-lead',
      participantId: 'p_lead',
      endpointRef: 'dsh:coord-lead',
    }),
    'bind p_lead',
  )
  const bWorker = unwrapOk(
    await ownerClient.organization.command('bindEndpoint', {
      requestId: 'coord-bind-worker',
      participantId: 'p_worker',
      endpointRef: 'dsh:coord-worker',
    }),
    'bind p_worker',
  )
  const bExt = unwrapOk(
    await ownerClient.organization.command('bindEndpoint', {
      requestId: 'coord-bind-ext',
      participantId: 'p_ext',
      endpointRef: 'dsh:coord-ext',
    }),
    'bind p_ext',
  )

  const disposePolicy = coordination.register('reportingPolicy', {
    id: 'host-report-policy',
    resolveRecipients: (_task, existing) => [...new Set([...existing, 'p_lead'])],
  })
  const disposeIngress = registerTestIngress(access, {
    'tok-lead': { endpointRef: 'dsh:coord-lead', epoch: bLead.epoch },
    'tok-worker': { endpointRef: 'dsh:coord-worker', epoch: bWorker.epoch },
    'tok-ext': { endpointRef: 'dsh:coord-ext', epoch: bExt.epoch },
  })

  try {
    const lead = unwrapOk(
      await access.authenticate({ kind: 'endpointBinding', ingressId: TEST_INGRESS_ID, token: 'tok-lead' }),
      'auth lead',
    )
    const worker = unwrapOk(
      await access.authenticate({ kind: 'endpointBinding', ingressId: TEST_INGRESS_ID, token: 'tok-worker' }),
      'auth worker',
    )
    const ext = unwrapOk(
      await access.authenticate({ kind: 'endpointBinding', ingressId: TEST_INGRESS_ID, token: 'tok-ext' }),
      'auth ext',
    )

    // 1. TASK-01 & TASK-02: create -> claim -> startRun -> attempt complete (task stays active) -> explicit completeTask.
    const t1 = unwrapOk(
      await lead.coordination.command('createTask', {
        requestId: 'host-t1-create',
        scopeId: 's_coord',
        title: 'Host Task 1',
        goal: 'Verify lifecycle inside real DSH host',
        mode: 'exclusive',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      }),
      'create t1',
    ).data
    const a1 = unwrapOk(
      await worker.coordination.command('claimAssignment', {
        requestId: 'host-t1-claim',
        taskId: t1.id,
      }),
      'claim t1',
    ).data
    const r1 = unwrapOk(
      await worker.coordination.command('startRun', {
        requestId: 'host-t1-run',
        assignmentId: a1.id,
        sessionRef: SESS_A,
        maxAttempts: 2,
        reason: 'initial run',
      }),
      'startRun t1',
    ).data
    unwrapOk(
      await worker.coordination.command('recordAttemptOutcome', {
        requestId: 'host-t1-outcome',
        attemptId: r1.attempt.id,
        state: 'completed',
        reason: 'turn done',
      }),
      'recordAttemptOutcome t1',
    )
    const t1Active = unwrapOk(await lead.coordination.query('getTask', { taskId: t1.id }), 'getTask t1 active')
    if (t1Active.state !== 'active') throw new Error(`Expected t1 active after turn end, got ${t1Active.state}`)
    const t1Done = unwrapOk(
      await lead.coordination.command('completeTask', {
        requestId: 'host-t1-complete',
        taskId: t1.id,
        expectedRevision: t1Active.revision,
        evidence: { kind: 'summary', summary: 'completed in real host' },
      }),
      'complete t1',
    ).data

    // 2. TASK-03: synchronous terminalFencePolicy registered on conductableOrganizationV1 denies ext immediately on complete.
    const t2 = unwrapOk(
      await lead.coordination.command('createTask', {
        requestId: 'host-t2-create',
        scopeId: 's_coord',
        title: 'Host Fenced Task 2',
        goal: 'Verify terminal fence policy in real DSH host',
        mode: 'exclusive',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      }),
      'create t2',
    ).data
    // Negative control: before grant issuance, external participant cannot see t2.
    const extBeforeGrant = await ext.coordination.query('getTask', { taskId: t2.id })
    if (extBeforeGrant.ok || extBeforeGrant.error.code !== 'NOT_FOUND') {
      throw new Error(`Expected NOT_FOUND before grant, got ${JSON.stringify(extBeforeGrant)}`)
    }
    unwrapOk(
      await ownerClient.organization.command('commit', {
        requestId: 'host-t2-grant-ext',
        changes: [
          {
            kind: 'grantCapability',
            principalId: 'p_ext',
            capability: COORDINATION_ACTIONS.taskRead,
            scopeId: 's_coord',
            resourceRef: taskResourceRef(t2.id),
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          },
        ],
      }),
      'grant ext taskRead on t2',
    )
    unwrapOk(await ext.coordination.query('getTask', { taskId: t2.id }), 'ext read t2 before complete')
    unwrapOk(
      await lead.coordination.command('completeTask', {
        requestId: 'host-t2-complete',
        taskId: t2.id,
        expectedRevision: t2.revision,
        evidence: { kind: 'summary', summary: 'closed' },
      }),
      'complete t2',
    )
    // Prove the org grant is still live and unexpired while terminalFencePolicy denies the read.
    await assertLiveExtTaskReadGrant(ownerClient, t2.id, 'seed post-complete')
    const extAfterComplete = await ext.coordination.query('getTask', { taskId: t2.id })
    if (extAfterComplete.ok || extAfterComplete.error.code !== 'NOT_FOUND') {
      throw new Error(`Expected NOT_FOUND after terminal fence, got ${JSON.stringify(extAfterComplete)}`)
    }

    // 3. Active task + lease left in-flight across real process restart.
    const t3 = unwrapOk(
      await lead.coordination.command('createTask', {
        requestId: 'host-t3-create',
        scopeId: 's_coord',
        title: 'Host Restart Task 3',
        goal: 'Persist active run and lease across restart',
        mode: 'exclusive',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      }),
      'create t3',
    ).data
    const a3 = unwrapOk(
      await worker.coordination.command('claimAssignment', {
        requestId: 'host-t3-claim',
        taskId: t3.id,
      }),
      'claim t3',
    ).data
    const r3 = unwrapOk(
      await worker.coordination.command('startRun', {
        requestId: 'host-t3-run',
        assignmentId: a3.id,
        sessionRef: SESS_B,
        maxAttempts: 2,
        reason: 'active before host restart',
      }),
      'startRun t3',
    ).data

    emit(traceFile, {
      phase: 'seed',
      status: 'PASS',
      t1Id: t1Done.id,
      t2Id: t2.id,
      t3Id: t3.id,
      t3LeaseId: r3.lease.leaseId,
    })
  } finally {
    disposeIngress()
    disposePolicy()
  }
}

async function runVerifyPhase(access, recoveryGate, traceFile) {
  const stage5 = await recoveryGate.waitFor('outbox')
  if (stage5.status !== 'ready') {
    throw new Error(`Expected Stage 5 (outbox) ready after restart, got ${stage5.status}`)
  }
  const stage1 = recoveryGate.snapshot().stages.find((s) => s.stage === 'migration-backup')
  if (stage1?.status !== 'ready') {
    throw new Error(`Expected Stage 1 (migration-backup) ready after restart, got ${stage1?.status}`)
  }

  const ownerClient = unwrapOk(
    await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
    'authenticate localOwner verify',
  )
  if (!ownerClient.coordination) throw new Error('BoundClientV1.coordination missing after restart')
  const disposeIngress = registerTestIngress(access, {
    'tok-lead': { endpointRef: 'dsh:coord-lead', epoch: 1 },
    'tok-ext': { endpointRef: 'dsh:coord-ext', epoch: 1 },
  })
  try {
    const lead = unwrapOk(
      await access.authenticate({ kind: 'endpointBinding', ingressId: TEST_INGRESS_ID, token: 'tok-lead' }),
      'auth lead verify',
    )
    const ext = unwrapOk(
      await access.authenticate({ kind: 'endpointBinding', ingressId: TEST_INGRESS_ID, token: 'tok-ext' }),
      'auth ext verify',
    )

    const tasks = unwrapOk(
      await ownerClient.coordination.query('listTasks', { scopeId: 's_coord' }),
      'listTasks verify',
    ).items
    const t1 = tasks.find((t) => t.title === 'Host Task 1')
    const t2 = tasks.find((t) => t.title === 'Host Fenced Task 2')
    const t3 = tasks.find((t) => t.title === 'Host Restart Task 3')
    if (!t1 || t1.state !== 'completed') throw new Error('t1 missing or not completed after restart')
    if (!t2 || t2.state !== 'completed') throw new Error('t2 missing or not completed after restart')
    if (!t3 || t3.state !== 'active') throw new Error('t3 missing or not active after restart')

    // Command ledger idempotency survives restart.
    const replay = unwrapOk(
      await lead.coordination.command('createTask', {
        requestId: 'host-t1-create',
        scopeId: 's_coord',
        title: 'Host Task 1',
        goal: 'Verify lifecycle inside real DSH host',
        mode: 'exclusive',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      }),
      'replay t1 create after restart',
    )
    if (!replay.replayed || replay.data.id !== t1.id) {
      throw new Error(`Expected replayed t1 receipt after restart, got ${JSON.stringify(replay)}`)
    }

    // Terminal fence policy still denies ext on t2 after restart even while the org grant remains live.
    await assertLiveExtTaskReadGrant(ownerClient, t2.id, 'verify post-restart')
    const extAfterRestart = await ext.coordination.query('getTask', { taskId: t2.id })
    if (extAfterRestart.ok || extAfterRestart.error.code !== 'NOT_FOUND') {
      throw new Error(`Expected NOT_FOUND for ext on t2 after restart, got ${JSON.stringify(extAfterRestart)}`)
    }

    // Boot 2 Stage 5 recovery fenced the stale pre-restart lease on SESS_B and marked t3's run in-doubt.
    const lease = unwrapOk(await lead.coordination.query('getSessionLease', { sessionRef: SESS_B }), 'getSessionLease verify')
    if (lease !== null) {
      throw new Error(`Expected stale lease on SESS_B to be fenced after restart, got ${JSON.stringify(lease)}`)
    }
    const t3Runs = unwrapOk(await lead.coordination.query('listRuns', { taskId: t3.id }), 'listRuns t3 verify').items
    if (t3Runs.length !== 1 || t3Runs[0].state !== 'in-doubt') {
      throw new Error(`Expected t3 run state 'in-doubt' after restart reconcile, got ${JSON.stringify(t3Runs)}`)
    }

    emit(traceFile, {
      phase: 'verify',
      status: 'PASS',
      taskCount: tasks.length,
      replayedT1: replay.replayed,
      extStillFenced: !extAfterRestart.ok,
      stage1Status: stage1.status,
      stage5Status: stage5.status,
      staleLeaseFenced: lease === null,
      t3RunStateAfterRestart: t3Runs[0].state,
    })
  } finally {
    disposeIngress()
  }
}

/** Cordis plugin entry executing `seed` or `verify` and exiting cleanly. */
export function apply(ctx) {
  const traceFile = process.env.COORD_HOST_TRACE_FILE
  const phase = process.env.COORD_HOST_PHASE ?? 'seed'
  if (!traceFile) process.exit(2)

  const keepAlive = setInterval(() => {}, 1_000)
  const finish = (code) => {
    clearInterval(keepAlive)
    process.exit(code)
  }

  try {
    const access = ctx.get('conductableAccessV1')
    const coordination = ctx.get('conductableCoordinationV1')
    const recoveryGate = ctx.get('conductableRecoveryGateV1')
    if (!access || !coordination || !recoveryGate) {
      emit(traceFile, { phase, status: 'FAIL', errorName: 'MissingServiceError' })
      finish(1)
      return
    }
    const run =
      phase === 'seed'
        ? runSeedPhase(access, coordination, traceFile)
        : runVerifyPhase(access, recoveryGate, traceFile)
    run.then(
      () => finish(0),
      (err) => {
        emit(traceFile, {
          phase,
          status: 'FAIL',
          errorName: err instanceof Error ? err.name : 'UnknownError',
          message: err instanceof Error ? err.message : String(err),
        })
        finish(1)
      },
    )
  } catch (err) {
    emit(traceFile, {
      phase,
      status: 'FAIL',
      errorName: err instanceof Error ? err.name : 'UnknownError',
      message: err instanceof Error ? err.message : String(err),
    })
    finish(1)
  }
}
