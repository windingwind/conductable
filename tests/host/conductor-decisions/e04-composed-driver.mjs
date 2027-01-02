/**
 * Composed real-DSH-host E04 driver plugin (`R05 DEC-01..03`, `E04`, spec p.36, ADR-0011).
 *
 * Uses real mounted `conductableAccessV1` (endpointBinding auth + revocation) and
 * `conductableOrganizationV1` (scopes, participants, grants, canonical Telegram/Discord bindings)
 * inside the pinned DSH CLI, paired with a separate `createMessagingRuntime` + `DeliveryWorker`
 * (backed by `owner.organization.query('bindings')` and fake Telegram/Discord `EndpointTransportV1`
 * transports), real `createCoordinationRuntime` / `createDecisionService` / `SqliteDecisionRepository`,
 * real `createConductorRuntime`, real `createCodexDecisionBridge`, and scripted session/apply ports.
 */
import { join } from 'node:path'
import { conductableError, fail, ok } from '../../../packages/api-v1/lib/common/index.js'
import { createConductorRuntime } from '../../../packages/conductor/lib/index.js'
import {
  CoordinationRepository,
  createCoordinationRuntime,
  createDecisionService,
  openCoordinationDb,
  SqliteDecisionRepository,
} from '../../../packages/coordination/lib/index.js'
import {
  createMessagingRuntime,
  MessagingRepository,
  openMessagingDb,
} from '../../../packages/messaging/lib/index.js'
import {
  createCodexDecisionBridge,
  deterministicCodexApplyRequestId,
} from '../../../packages/provider-codex/lib/index.js'
import {
  CODEX_PID,
  CODEX_SESSION,
  createFakeChannelTransport,
  DSH_PID,
  emit,
  EXP,
  FIN_EP,
  INGRESS_ID,
  makeBoundPrincipal,
  makeConductorClient,
  makeEscalationPolicy,
  parseAndAssertWake,
  parseDeliveredDecisionTuple,
  SCOPE,
  setupE04OrgAndBindings,
  T0,
  unwrapOk,
} from './e04-composed-helpers.mjs'

/** Cordis plugin name. */
export const name = 'conductable-e04-composed-driver'

/** Injects real access, organization, messaging, and coordination services from mounted plugins. */
export const inject = [
  'conductableAccessV1',
  'conductableOrganizationV1',
  'conductableMessagingV1',
  'conductableCoordinationV1',
]

function assertApplyCallMatches(call, expected) {
  if (
    !call ||
    call.sessionId !== expected.sessionId ||
    call.nativeRequestId !== expected.nativeRequestId ||
    call.actionDigest !== expected.actionDigest ||
    call.generation !== expected.generation ||
    call.requestId !== expected.requestId ||
    call.action !== expected.action
  ) {
    throw new Error(`resolveRequest mismatch: expected ${JSON.stringify(expected)}, got ${JSON.stringify(call)}`)
  }
}

async function runE04(access, dshHome, tracePath) {
  const ctx = await setupE04OrgAndBindings(access)
  const { owner, leadRef, dirRef, bWorker, bLead, bDir, bSec, bFin, tokenMap, disposeIngress } = ctx
  const { workerBound, leadBound, dirBound, secBound, finBound1 } = ctx

  const msgDb = openMessagingDb(join(dshHome, 'e04-messaging.sqlite'))
  const msgRuntime = createMessagingRuntime({
    repository: new MessagingRepository(msgDb),
    lookupActiveBindings: async (participantId) => {
      const listed = await owner.organization.query('bindings', { participantId, status: 'active' })
      return listed.ok ? listed.value.items : []
    },
  })
  const tg = createFakeChannelTransport('telegram')
  const dc = createFakeChannelTransport('discord')
  const disposeTg = msgRuntime.registry.register('endpoint', tg.transport)
  const disposeDc = msgRuntime.registry.register('endpoint', dc.transport)
  const ownerMsgView = msgRuntime.viewProvider.open({
    namespace: 'localOwner:e04',
    subject: { kind: 'localOwner' },
    check: () => ok(undefined),
    authorize: async () => ok(undefined),
    onInvalidated: () => () => undefined,
  })

  const taskDb = openCoordinationDb(join(dshHome, 'e04-tasks.sqlite'))
  const decRepo = new SqliteDecisionRepository({ dbPath: join(dshHome, 'e04-decisions.sqlite') })
  const decService = createDecisionService({
    repository: decRepo,
    verifyNativeRequest: async () => ok(undefined),
    clock: () => T0,
  })
  const coordRuntime = createCoordinationRuntime({
    repository: new CoordinationRepository(taskDb),
    decisionService: decService,
    autoDispatchDecisionApply: false,
  })
  coordRuntime.registry.register('escalationPolicy', makeEscalationPolicy())

  const workerCoord = coordRuntime.viewProvider.open(makeBoundPrincipal('p_worker', workerBound, bWorker.epoch))
  const leadCoord = coordRuntime.viewProvider.open(makeBoundPrincipal('p_lead', leadBound, bLead.epoch))
  const dirCoord = coordRuntime.viewProvider.open(makeBoundPrincipal('p_director', dirBound, bDir.epoch))
  const secCoord = coordRuntime.viewProvider.open(makeBoundPrincipal('p_human_sec', secBound, bSec.epoch))
  const finCoord1 = coordRuntime.viewProvider.open(makeBoundPrincipal('p_human_fin', finBound1, bFin.epoch))

  const approverBoundByParticipant = new Map([
    ['p_lead', leadBound],
    ['p_director', dirBound],
    ['p_human_sec', secBound],
    ['p_human_fin', finBound1],
  ])

  const disposeHumanNotifier = workerCoord.subscribeDecisions({ kinds: ['decision.escalated'] }, (ev) => {
    void (async () => {
      const got = await workerCoord.query('getDecision', { decisionId: ev.decisionId })
      if (!got.ok) return
      const stage = got.value.route[got.value.currentStage]
      if (stage?.kind !== 'human') return
      await ownerMsgView.command('send', {
        requestId: `e04-human-wake-${got.value.id}-r${got.value.revision}`,
        to: stage.approverId,
        scopeId: SCOPE,
        kind: 'request',
        delivery: 'wake',
        content: [
          {
            kind: 'text',
            text: `Human approval required decisionId=${got.value.id} revision=${got.value.revision} stage=${got.value.currentStage} actionDigest=${got.value.actionDigest}`,
          },
        ],
      })
      while ((await msgRuntime.worker.processOnce()).kind !== 'idle') {
        // Drain until idle deterministically with zero fixed sleeps.
      }
    })()
  })

  // Record every single resolveRequest call with its full payload for exact-once + payload verification.
  const codexListeners = new Set()
  const resolveCalls = []
  const codexBridge = createCodexDecisionBridge({
    providerInstanceId: CODEX_PID,
    scopeId: SCOPE,
    coordination: workerCoord,
    session: {
      subscribe: (listener) => {
        codexListeners.add(listener)
        return () => { codexListeners.delete(listener) }
      },
    },
    defaultExpiresAt: () => EXP,
    resolveDomain: (pending) => pending.detail?.['domain'],
    resolveApproverApplyPort: (decision) => {
      const approverId = decision.decidedBy
      const bound = approverId ? approverBoundByParticipant.get(approverId) : undefined
      if (!bound) return fail(conductableError('FORBIDDEN', 'missing approver bound client'))
      const chk = bound.check()
      if (!chk.ok) return chk
      return ok({
        async resolveRequest(input) {
          const chkNow = bound.check()
          if (!chkNow.ok) return chkNow
          resolveCalls.push({
            sessionId: input.sessionRef.id,
            nativeRequestId: input.nativeRequestId,
            actionDigest: input.actionDigest,
            generation: input.generation,
            requestId: input.requestId,
            action: input.decision.action,
          })
          return ok({ state: 'completed' })
        },
      })
    },
    now: () => T0,
  })

  const conductor = createConductorRuntime({
    bindings: [
      { participantId: 'p_lead', client: makeConductorClient(leadCoord, leadBound, leadRef), providerInstanceId: DSH_PID, sessionId: leadRef.id },
      { participantId: 'p_director', client: makeConductorClient(dirCoord, dirBound, dirRef), providerInstanceId: DSH_PID, sessionId: dirRef.id },
    ],
    clock: () => T0,
  })
  conductor.start()

  try {
    // 1. Low-risk Codex approval: handled directly by inner conductor (p_lead), 0 wakes to director/humans.
    const dLow = unwrapOk(
      await codexBridge.requestDecisionForPending({
        nativeRequestId: 'nr-codex-low',
        sessionRef: CODEX_SESSION,
        kind: 'approval',
        actionDigest: 'sha256:codex-low',
        generation: 1,
        openedAt: T0,
        expiresAt: EXP,
        detail: { domain: 'low-risk' },
      }),
      'codex open low-risk',
    )
    await conductor.whenIdle()
    const leadInboxLow = unwrapOk(await leadBound.messaging.query('inbox', { scopeId: SCOPE }), 'lead inbox low').items
    const wakeLow = parseAndAssertWake(leadInboxLow, {
      to: 'p_lead',
      decisionId: dLow.id,
      stage: 0,
      revision: 0,
      actionDigest: 'sha256:codex-low',
    })
    const lowApproved = unwrapOk(
      await leadCoord.command('respondDecision', {
        requestId: 'e04-low-approve',
        decisionId: wakeLow.decisionId,
        revision: wakeLow.revision,
        expectedActionDigest: wakeLow.actionDigest,
        decision: { action: 'approve' },
      }),
      'lead approve low-risk',
    ).decision
    const lowApply = unwrapOk(await codexBridge.applyDecision(lowApproved), 'codex apply low-risk')
    if (lowApply.kind !== 'applied' && lowApply.kind !== 'replayed') {
      throw new Error(`expected lowApply=applied|replayed, got ${JSON.stringify(lowApply)}`)
    }
    const dirInboxAfterLow = unwrapOk(await dirBound.messaging.query('inbox', { scopeId: SCOPE }), 'dir inbox').items
    if (dirInboxAfterLow.length !== 0) throw new Error('low-risk decision must not wake outer conductor')

    // 2. Security Codex approval: p_lead -> p_director -> p_human_sec (Telegram), concurrent CAS at rev 2.
    const dSec = unwrapOk(
      await codexBridge.requestDecisionForPending({
        nativeRequestId: 'nr-codex-sec',
        sessionRef: CODEX_SESSION,
        kind: 'approval',
        actionDigest: 'sha256:codex-sec',
        generation: 1,
        openedAt: T0,
        expiresAt: EXP,
        detail: { domain: 'security' },
      }),
      'codex open security',
    )
    await conductor.whenIdle()
    const wakeSecLead = parseAndAssertWake(
      unwrapOk(await leadBound.messaging.query('inbox', { scopeId: SCOPE }), 'lead inbox sec').items,
      { to: 'p_lead', decisionId: dSec.id, stage: 0, revision: 0, actionDigest: 'sha256:codex-sec' },
    )
    const escSec1 = unwrapOk(
      await leadCoord.command('escalateDecision', {
        requestId: 'e04-sec-esc-1',
        decisionId: wakeSecLead.decisionId,
        revision: wakeSecLead.revision,
        reason: 'escalate security to director',
      }),
      'escalate sec -> director',
    ).decision
    if (escSec1.id !== dSec.id) throw new Error('DecisionId changed on stage 0 -> 1 escalation')
    await conductor.whenIdle()

    const wakeSecDir = parseAndAssertWake(
      unwrapOk(await dirBound.messaging.query('inbox', { scopeId: SCOPE }), 'dir inbox sec').items,
      { to: 'p_director', decisionId: dSec.id, stage: 1, revision: 1, actionDigest: 'sha256:codex-sec' },
    )
    const escSec2 = unwrapOk(
      await dirCoord.command('escalateDecision', {
        requestId: 'e04-sec-esc-2',
        decisionId: wakeSecDir.decisionId,
        revision: wakeSecDir.revision,
        reason: 'escalate security to human',
      }),
      'escalate sec -> human',
    ).decision
    if (escSec2.id !== dSec.id) throw new Error('DecisionId changed on stage 1 -> 2 escalation')

    const tgDelivery = await tg.waitForDelivery((addr) => addr.accountId === '200001')
    const tgTuple = parseDeliveredDecisionTuple(tgDelivery, {
      accountId: '200001',
      to: 'p_human_sec',
      decisionId: dSec.id,
      stage: 2,
      revision: 2,
      actionDigest: 'sha256:codex-sec',
    })
    if (dc.deliveries.length !== 0) throw new Error('security domain must not wake Discord human')

    // Concurrent revision CAS driven from the parsed Telegram notification tuple.
    const [casA, casB] = await Promise.all([
      secCoord.command('respondDecision', {
        requestId: 'e04-sec-cas-a',
        decisionId: tgTuple.decisionId,
        revision: tgTuple.revision,
        expectedActionDigest: tgTuple.actionDigest,
        decision: { action: 'approve' },
      }),
      secCoord.command('respondDecision', {
        requestId: 'e04-sec-cas-b',
        decisionId: tgTuple.decisionId,
        revision: tgTuple.revision,
        expectedActionDigest: tgTuple.actionDigest,
        decision: { action: 'deny' },
      }),
    ])
    const winners = [casA, casB].filter((r) => r.ok)
    const losers = [casA, casB].filter((r) => !r.ok)
    if (winners.length !== 1 || losers.length !== 1 || losers[0].error.code !== 'CONFLICT') {
      throw new Error(`expected 1 winner + 1 CONFLICT under concurrent CAS, got ${JSON.stringify([casA, casB])}`)
    }
    const secWinner = winners[0].value.decision
    const secWinnerAction = secWinner.status === 'approved' ? 'approve' : 'deny'
    const secApply = unwrapOk(await codexBridge.applyDecision(secWinner), 'codex apply security')
    if (secApply.kind !== 'applied' && secApply.kind !== 'replayed') {
      throw new Error(`expected secApply=applied|replayed, got ${JSON.stringify(secApply)}`)
    }

    // 3. Billing Codex approval: p_lead -> p_director -> p_human_fin (Discord), parsing every wake & channel tuple.
    const dFin = unwrapOk(
      await codexBridge.requestDecisionForPending({
        nativeRequestId: 'nr-codex-fin',
        sessionRef: CODEX_SESSION,
        kind: 'approval',
        actionDigest: 'sha256:codex-fin',
        generation: 1,
        openedAt: T0,
        expiresAt: EXP,
        detail: { domain: 'billing' },
      }),
      'codex open billing',
    )
    await conductor.whenIdle()
    const wakeFinLead = parseAndAssertWake(
      unwrapOk(await leadBound.messaging.query('inbox', { scopeId: SCOPE }), 'lead inbox fin').items,
      { to: 'p_lead', decisionId: dFin.id, stage: 0, revision: 0, actionDigest: 'sha256:codex-fin' },
    )
    const escFin1 = unwrapOk(
      await leadCoord.command('escalateDecision', {
        requestId: 'e04-fin-esc-1',
        decisionId: wakeFinLead.decisionId,
        revision: wakeFinLead.revision,
        reason: 'escalate billing to director',
      }),
      'escalate fin -> director',
    ).decision
    if (escFin1.id !== dFin.id) throw new Error('DecisionId changed on billing stage 0 -> 1 escalation')
    await conductor.whenIdle()

    const wakeFinDir = parseAndAssertWake(
      unwrapOk(await dirBound.messaging.query('inbox', { scopeId: SCOPE }), 'dir inbox fin').items,
      { to: 'p_director', decisionId: dFin.id, stage: 1, revision: 1, actionDigest: 'sha256:codex-fin' },
    )
    const escFin2 = unwrapOk(
      await dirCoord.command('escalateDecision', {
        requestId: 'e04-fin-esc-2',
        decisionId: wakeFinDir.decisionId,
        revision: wakeFinDir.revision,
        reason: 'escalate billing to finance human',
      }),
      'escalate fin -> human',
    ).decision
    if (escFin2.id !== dFin.id) throw new Error('DecisionId changed on billing stage 1 -> 2 escalation')

    const dcDelivery = await dc.waitForDelivery((addr) => addr.accountId === '400001')
    const dcTuple = parseDeliveredDecisionTuple(dcDelivery, {
      accountId: '400001',
      to: 'p_human_fin',
      decisionId: dFin.id,
      stage: 2,
      revision: 2,
      actionDigest: 'sha256:codex-fin',
    })
    if (tg.deliveries.length !== 1) throw new Error('billing domain must not wake Telegram human')

    // Stale actionDigest control (derived from dcTuple with only digest tampered) -> CONFLICT, 0 finance applies.
    const staleDigest = await finCoord1.command('respondDecision', {
      requestId: 'e04-fin-stale-digest',
      decisionId: dcTuple.decisionId,
      revision: dcTuple.revision,
      expectedActionDigest: 'sha256:stale-wrong-digest',
      decision: { action: 'approve' },
    })
    if (staleDigest.ok || staleDigest.error.code !== 'CONFLICT') {
      throw new Error(`expected CONFLICT for stale actionDigest, got ${JSON.stringify(staleDigest)}`)
    }
    if (resolveCalls.length !== 2) throw new Error(`stale digest must not emit resolveRequest; saw ${JSON.stringify(resolveCalls)}`)

    // Revoke p_human_fin binding -> FORBIDDEN, 0 finance applies.
    unwrapOk(
      await owner.organization.command('revoke', {
        requestId: 'e04-revoke-fin',
        target: { kind: 'binding', bindingId: bFin.bindingId },
      }),
      'revoke p_human_fin binding',
    )
    const revokedResp = await finCoord1.command('respondDecision', {
      requestId: 'e04-fin-revoked-resp',
      decisionId: dcTuple.decisionId,
      revision: dcTuple.revision,
      expectedActionDigest: dcTuple.actionDigest,
      decision: { action: 'approve' },
    })
    if (revokedResp.ok || revokedResp.error.code !== 'FORBIDDEN') {
      throw new Error(`expected FORBIDDEN after binding revocation, got ${JSON.stringify(revokedResp)}`)
    }
    if (resolveCalls.length !== 2) throw new Error(`revoked approver must not emit resolveRequest; saw ${JSON.stringify(resolveCalls)}`)

    // Re-bind p_human_fin at epoch 2 and approve using the parsed Discord tuple.
    const bFin2 = unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: 'e04-rebind-fin',
        participantId: 'p_human_fin',
        endpointRef: FIN_EP,
        primary: true,
      }),
      'rebind p_human_fin',
    )
    tokenMap.set('tok-fin-2', { endpointRef: FIN_EP, epoch: bFin2.epoch })
    const finBound2 = unwrapOk(
      await access.authenticate({ kind: 'endpointBinding', ingressId: INGRESS_ID, token: 'tok-fin-2' }),
      'auth p_human_fin epoch 2',
    )
    approverBoundByParticipant.set('p_human_fin', finBound2)
    const finCoord2 = coordRuntime.viewProvider.open(makeBoundPrincipal('p_human_fin', finBound2, bFin2.epoch))
    const finApproved = unwrapOk(
      await finCoord2.command('respondDecision', {
        requestId: 'e04-fin-approve-epoch2',
        decisionId: dcTuple.decisionId,
        revision: dcTuple.revision,
        expectedActionDigest: dcTuple.actionDigest,
        decision: { action: 'approve' },
      }),
      'approve fin epoch 2',
    ).decision
    const finApply = unwrapOk(await codexBridge.applyDecision(finApproved), 'codex apply billing')
    if (finApply.kind !== 'applied' && finApply.kind !== 'replayed') {
      throw new Error(`expected finApply=applied|replayed, got ${JSON.stringify(finApply)}`)
    }

    // Exact-once + full payload assertions across the complete call list (no extraneous calls permitted).
    if (resolveCalls.length !== 3) {
      throw new Error(`expected exactly 3 resolveRequest calls total, got ${JSON.stringify(resolveCalls)}`)
    }
    assertApplyCallMatches(resolveCalls[0], {
      sessionId: CODEX_SESSION.id,
      nativeRequestId: 'nr-codex-low',
      actionDigest: 'sha256:codex-low',
      generation: 1,
      requestId: deterministicCodexApplyRequestId(dLow.id, lowApproved.revision),
      action: 'approve',
    })
    assertApplyCallMatches(resolveCalls[1], {
      sessionId: CODEX_SESSION.id,
      nativeRequestId: 'nr-codex-sec',
      actionDigest: 'sha256:codex-sec',
      generation: 1,
      requestId: deterministicCodexApplyRequestId(dSec.id, secWinner.revision),
      action: secWinnerAction,
    })
    assertApplyCallMatches(resolveCalls[2], {
      sessionId: CODEX_SESSION.id,
      nativeRequestId: 'nr-codex-fin',
      actionDigest: 'sha256:codex-fin',
      generation: 1,
      requestId: deterministicCodexApplyRequestId(dFin.id, finApproved.revision),
      action: 'approve',
    })

    emit(tracePath, 'e04/pass', {
      dec01: { nestedConductorLevels: 2, lowLevelHandledByInnerConductor: true, serialEscalationPreservedDecisionId: true },
      dec02: { concurrentRevisionCasSingleWinner: true, staleActionDigestRefused: true, revokedApproverBlockedAndNeverRelayed: true },
      dec03: {
        codexBridgeAppliedExactlyOnce: true,
        exactOnceCounts: { 'nr-codex-low': 1, 'nr-codex-sec': 1, 'nr-codex-fin': 1 },
      },
      e04: {
        securityHumanAccountId: tgDelivery.address.accountId,
        billingHumanAccountId: dcDelivery.address.accountId,
        telegramDeliveries: tg.deliveries.length,
        discordDeliveries: dc.deliveries.length,
      },
    })
  } finally {
    conductor.dispose()
    codexBridge.dispose()
    disposeHumanNotifier()
    coordRuntime.dispose()
    decService.dispose()
    decRepo.close()
    taskDb.close()
    disposeTg()
    disposeDc()
    msgDb.close()
    disposeIngress()
  }
}

/** Cordis plugin entry point executed inside the real DSH host. */
export function apply(ctx) {
  const tracePath = process.env.E04_COMPOSED_TRACE_FILE
  const dshHome = process.env.DSH_HOME
  if (!tracePath || !dshHome) return
  void runE04(ctx.conductableAccessV1, dshHome, tracePath).catch((err) => {
    emit(tracePath, 'probe/error', { message: err instanceof Error ? err.message : String(err) })
    process.exitCode = 1
  })
}
