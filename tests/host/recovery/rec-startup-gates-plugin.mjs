/**
 * Real-DSH-host Cordis plugin driving ADR-0012 (`spec p.32`) observable startup-gate scenarios:
 *   1. `ordered-with-barriers`: strict 6-stage order, held Stage 4 (0 drains, 0 automation),
 *      held Stage 5 coordination with messaging already drained (0 automation), then positive
 *      automation release (`automationCallbackCount === 1`).
 *   2. `held-stage-revocation`: grant valid in Stage 2, revoked while Stage 4 is held (same epoch)
 *      -> refused at point of use with 0 side effects.
 *   3. `degraded-provider`: partial-restart provider degradation on Stages 3 & 4 (`degraded`) with
 *      healthy Stages 5 & 6 advancing cleanly (`hasStrictStageOrdering === true`).
 *   4. `fail-closed`: independent Stage 1 failure and Stage 2 authority-load failure keeping
 *      downstream stages `pending` with 0 drains and 0 automation callbacks.
 */
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const name = 'conductable-rec-startup-gates-driver'
export const inject = ['agents', 'sessions', 'sessionPersistence']

function record(tracePath, event, data = {}) {
  appendFileSync(
    tracePath,
    `${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`,
    'utf8',
  )
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function runOrderedWithBarriers(ctx, mods) {
  const { apiSession, sessionMod, msgMod } = mods
  const gate = sessionMod.createRecoveryGate()
  const coreOwner = gate.registerOwner('core', [
    'migration-backup',
    'identity-grants',
    'provider-register-fence',
    'native-snapshot-reconcile',
  ])
  const coordOwner = gate.registerOwner('coordination', ['outbox'])
  const autoOwner = gate.registerOwner('conductor', ['automation'])

  let captured = null
  const fork = ctx.plugin({
    name: 'rec-gates-ordered-scope',
    apply(scopeCtx) {
      scopeCtx.plugin(sessionMod, { dbPath: ':memory:', recoveryGate: gate })
      scopeCtx.plugin(msgMod, {
        dbPath: ':memory:',
        pollIntervalMs: 10,
      })
      scopeCtx.plugin({
        name: 'rec-gates-capture',
        inject: ['conductableAccessV1', 'conductableMessagingV1', apiSession.RECOVERY_GATE_SERVICE_KEY],
        apply(inner) {
          captured = {
            access: inner.get('conductableAccessV1'),
            msgRegistry: inner.get('conductableMessagingV1'),
            observer: inner.get(apiSession.RECOVERY_GATE_SERVICE_KEY),
          }
        },
      })
    },
  })

  try {
    for (let i = 0; i < 40; i += 1) {
      if (captured) break
      await sleep(25)
    }
    if (!captured) {
      throw new Error('Expected conductableAccessV1, conductableMessagingV1, and conductableRecoveryGateV1')
    }
    const { access, msgRegistry, observer } = captured

    let deliveredCount = 0
    let automationCallbackCount = 0

    msgRegistry.register('endpoint', {
      id: 'rec-gate-transport',
      async deliver(_addr, outbound) {
        deliveredCount += outbound.members.length
        return outbound.members.map((m) => ({
          deliveryId: m.deliveryId,
          receipt: { kind: 'delivered', externalReceiptId: `rec-ext-${m.deliveryId}` },
        }))
      },
    })

    // Stage 6 automation subscriber awaits Stage 5 (`outbox`) via public read-only observer.
    let automationError = null
    const automationPromise = observer
      .waitFor('outbox')
      .then((stage5) => {
        if (stage5.status !== 'ready') return
        autoOwner.start('automation')
        automationCallbackCount += 1
        autoOwner.complete('automation', 'ready')
      })
      .catch((err) => {
        automationError = err
      })

    // Advance Stages 1-3, then HOLD Stage 4 open.
    coreOwner.start('migration-backup')
    coreOwner.complete('migration-backup', 'ready')
    coreOwner.start('identity-grants')
    coreOwner.complete('identity-grants', 'ready')
    coreOwner.start('provider-register-fence')
    coreOwner.complete('provider-register-fence', 'ready')
    coreOwner.start('native-snapshot-reconcile')

    // Seed a durable wake message while Stage 4 is held.
    const ownerAuth = await access.authenticate({
      kind: 'localOwner',
      secret: access.getOwnerSecret(),
    })
    if (!ownerAuth.ok) throw new Error(`Owner auth failed: ${ownerAuth.error.code}`)
    const sendRes = await ownerAuth.value.messaging.command('send', {
      requestId: 'rec-gate-wake-1',
      to: 'owner',
      scopeId: 'personal',
      kind: 'direct',
      delivery: 'wake',
      content: [{ kind: 'text', text: 'held-during-stage-4' }],
    })
    if (!sendRes.ok) throw new Error(`Send failed: ${sendRes.error.code}`)

    // Wait multiple 10ms poll intervals while Stage 4 is held: MUST have 0 drains and 0 automation.
    await sleep(100)
    const deliveredDuringStage4 = deliveredCount
    const automationDuringStage4 = automationCallbackCount

    // Release Stage 4 -> messaging drains its initial pass and completes its Stage 5 handle,
    // while coordination Stage 5 owner is still held open -> MUST have 0 automation!
    coreOwner.complete('native-snapshot-reconcile', 'ready')
    await sleep(100)
    const deliveredAfterStage4 = deliveredCount
    const automationWhileCoordHeld = automationCallbackCount

    // Release coordination Stage 5 owner -> Stage 5 completes -> Stage 6 automation fires once.
    coordOwner.start('outbox')
    coordOwner.complete('outbox', 'ready')
    await automationPromise
    if (automationError) throw automationError

    const snapshot = observer.snapshot()
    return {
      observerKeys: Object.keys(observer).toSorted(),
      deliveredDuringStage4,
      automationDuringStage4,
      deliveredAfterStage4,
      automationWhileCoordHeld,
      automationCallbackCount,
      strictOrder: apiSession.hasStrictStageOrdering(snapshot),
      stageStatuses: snapshot.stages.map((s) => ({
        stage: s.stage,
        status: s.status,
        startSeq: s.startSeq,
        completeSeq: s.completeSeq,
      })),
    }
  } finally {
    await fork.dispose()
    gate.dispose()
  }
}

async function runHeldStageRevocation(mods) {
  const { apiCommon, sessionMod, orgMod } = mods
  const gate = sessionMod.createRecoveryGate()
  const owner = gate.registerOwner('host', [
    'migration-backup',
    'identity-grants',
    'provider-register-fence',
    'native-snapshot-reconcile',
  ])

  const orgDb = orgMod.openOrganizationDb(':memory:')
  try {
    const orgRepo = new orgMod.OrganizationRepository(orgDb)
    orgRepo.ensureDefaultPersonalOrg()
    const orgRuntime = orgMod.createOrganizationRuntime({ repository: orgRepo })
    const access = sessionMod.createAccessService({
      ownerSecretStore: new sessionMod.InMemoryOwnerSecretStore('rec-revoke-owner-secret'),
    })
    const disposeAuth = access.register('authority', orgRuntime.authority)
    const disposeOrgView = access.register('view', orgRuntime.viewProvider)
    try {
      const ownerAuth = await access.authenticate({
        kind: 'localOwner',
        secret: 'rec-revoke-owner-secret',
      })
      if (!ownerAuth.ok) throw new Error('owner auth failed')

      owner.start('migration-backup')
      owner.complete('migration-backup', 'ready')

      // Stage 2: create participant + grant + binding (epoch 1).
      owner.start('identity-grants')
      const setup = await ownerAuth.value.organization.command('commit', {
        requestId: apiCommon.asRequestId('rec-rev-setup'),
        changes: [
          { kind: 'createParticipant', id: 'p_worker', participantKind: 'agent', name: 'Worker' },
          {
            kind: 'grantCapability',
            id: 'grant_rev_1',
            principalId: 'p_worker',
            capability: 'messaging.send',
            scopeId: orgMod.DEFAULT_PERSONAL_SCOPE_ID,
          },
        ],
      })
      if (!setup.ok) throw new Error(`org setup failed: ${setup.error.code}`)
      const bound = await ownerAuth.value.organization.command('bindEndpoint', {
        requestId: apiCommon.asRequestId('rec-rev-bind'),
        participantId: 'p_worker',
        endpointRef: 'dsh:worker-1',
        replaceActiveExecution: true,
      })
      if (!bound.ok) throw new Error(`bind failed: ${bound.error.code}`)
      const epochBefore = bound.value.epoch
      owner.complete('identity-grants', 'ready')

      owner.start('provider-register-fence')
      owner.complete('provider-register-fence', 'ready')

      // Hold Stage 4 and revoke the grant WITHOUT rotating the binding epoch.
      owner.start('native-snapshot-reconcile')
      const revoked = await ownerAuth.value.organization.command('commit', {
        requestId: apiCommon.asRequestId('rec-rev-revoke'),
        changes: [{ kind: 'revokeGrant', grantId: 'grant_rev_1' }],
      })
      if (!revoked.ok) throw new Error(`revoke failed: ${revoked.error.code}`)
      owner.complete('native-snapshot-reconcile', 'ready')

      // Re-check authority immediately before recovered side effect (same epoch!).
      const recheck = await orgRuntime.authority.authorize(
        {
          namespace: 'local',
          subject: {
            kind: 'participant',
            participantId: 'p_worker',
            endpointRef: 'dsh:worker-1',
            epoch: epochBefore,
          },
        },
        { action: 'messaging.send', scopeId: orgMod.DEFAULT_PERSONAL_SCOPE_ID },
      )
      let sideEffects = 0
      if (recheck.ok) sideEffects += 1

      return {
        epochUnchanged: epochBefore === 1,
        recheckOk: recheck.ok,
        recheckCode: recheck.ok ? null : recheck.error.code,
        sideEffects,
      }
    } finally {
      disposeOrgView()
      disposeAuth()
      access.dispose()
    }
  } finally {
    orgDb.close()
    gate.dispose()
  }
}

async function runDegradedProvider(mods) {
  const { apiSession, sessionMod } = mods
  const gate = sessionMod.createRecoveryGate()
  try {
    const owner = gate.registerOwner('host', apiSession.RESTART_RECOVERY_STAGES)
    owner.start('migration-backup')
    owner.complete('migration-backup', 'ready')
    owner.start('identity-grants')
    owner.complete('identity-grants', 'ready')
    owner.start('provider-register-fence')
    owner.complete('provider-register-fence', 'degraded', {
      unavailableProviders: ['codex'],
      errorText: 'Bearer secret-value at /Users/alice/.codex',
    })
    owner.start('native-snapshot-reconcile')
    owner.complete('native-snapshot-reconcile', 'degraded', { unavailableProviders: ['codex'] })
    owner.start('outbox')
    owner.complete('outbox', 'ready')
    owner.start('automation')
    owner.complete('automation', 'ready')

    const snapshot = gate.observer.snapshot()
    const serialized = JSON.stringify(snapshot)
    return {
      strictOrder: apiSession.hasStrictStageOrdering(snapshot),
      providerFenceStatus: snapshot.stages[2]?.status,
      reconcileStatus: snapshot.stages[3]?.status,
      outboxStatus: snapshot.stages[4]?.status,
      automationStatus: snapshot.stages[5]?.status,
      redactedClean: !serialized.includes('secret-value') && !serialized.includes('/Users/alice'),
    }
  } finally {
    gate.dispose()
  }
}

async function runFailClosedCases(mods) {
  const { apiSession, sessionMod } = mods

  // Case A: Stage 1 failure keeps Stages 2-6 pending.
  const g1 = sessionMod.createRecoveryGate()
  const o1 = g1.registerOwner('host', apiSession.RESTART_RECOVERY_STAGES)
  o1.start('migration-backup')
  o1.complete('migration-backup', 'failed', { code: 'MIGRATION_FAILED' })
  let stage2BlockedAfterStage1Fail = false
  try {
    o1.start('identity-grants')
  } catch {
    stage2BlockedAfterStage1Fail = true
  }
  const snap1 = g1.observer.snapshot()
  g1.dispose()

  // Case B: Stage 1 succeeds, Stage 2 authority-load fails -> Stages 3-6 stay pending.
  const g2 = sessionMod.createRecoveryGate()
  const o2 = g2.registerOwner('host', apiSession.RESTART_RECOVERY_STAGES)
  o2.start('migration-backup')
  o2.complete('migration-backup', 'ready')
  o2.start('identity-grants')
  o2.complete('identity-grants', 'failed', { code: 'AUTHORITY_LOAD_FAILED' })
  let stage3BlockedAfterStage2Fail = false
  try {
    o2.start('provider-register-fence')
  } catch {
    stage3BlockedAfterStage2Fail = true
  }
  const snap2 = g2.observer.snapshot()
  g2.dispose()

  return {
    stage1FailedStrictOrder: apiSession.hasStrictStageOrdering(snap1),
    stage2BlockedAfterStage1Fail,
    stage1DownstreamPending: snap1.stages.slice(1).every((s) => s.status === 'pending'),
    stage2FailedStrictOrder: apiSession.hasStrictStageOrdering(snap2),
    stage3BlockedAfterStage2Fail,
    stage2DownstreamPending: snap2.stages.slice(2).every((s) => s.status === 'pending'),
  }
}

export function apply(ctx) {
  const tracePath = process.env['CONDUCTABLE_REC_GATES_TRACE']
  const apiCommonPath = process.env['CONDUCTABLE_API_COMMON_MODULE']
  const apiSessionPath = process.env['CONDUCTABLE_API_SESSION_MODULE']
  const sessionPath = process.env['CONDUCTABLE_SESSION_MODULE']
  const orgPath = process.env['CONDUCTABLE_ORG_MODULE']
  const msgPath = process.env['CONDUCTABLE_MSG_MODULE']
  if (!tracePath || !apiCommonPath || !apiSessionPath || !sessionPath || !orgPath || !msgPath) return

  const run = async () => {
    try {
      const mods = {
        apiCommon: await import(pathToFileURL(apiCommonPath).href),
        apiSession: await import(pathToFileURL(apiSessionPath).href),
        sessionMod: await import(pathToFileURL(sessionPath).href),
        orgMod: await import(pathToFileURL(orgPath).href),
        msgMod: await import(pathToFileURL(msgPath).href),
      }
      const ordered = await runOrderedWithBarriers(ctx, mods)
      const revocation = await runHeldStageRevocation(mods)
      const degraded = await runDegradedProvider(mods)
      const failClosed = await runFailClosedCases(mods)
      record(tracePath, 'rec-gates/summary', { ordered, revocation, degraded, failClosed })
      record(tracePath, 'probe/done', { ok: true })
    } catch (err) {
      record(tracePath, 'probe/error', {
        message: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      })
    }
  }

  const timer = setTimeout(() => {
    void run()
  }, 150)
  ctx.effect(() => () => clearTimeout(timer))
}
