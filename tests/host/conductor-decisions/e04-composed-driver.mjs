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
import { createFeishuChannelRuntime } from '../../../packages/channel-feishu/lib/index.js'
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
  createClaudeDecisionBridge,
  deterministicClaudeApplyRequestId,
} from '../../../packages/provider-claude/lib/index.js'
import {
  createCodexDecisionBridge,
  deterministicCodexApplyRequestId,
} from '../../../packages/provider-codex/lib/index.js'
import {
  createDshDecisionBridge,
  deterministicDshApplyRequestId,
} from '../../../packages/provider-dsh/lib/index.js'
import {
  assertApplyCallMatches,
  buildSignedFeishuWebhook,
  CLAUDE_WORKER_PID,
  CLAUDE_WORKER_SESSION,
  CODEX_PID,
  CODEX_SESSION,
  createEphemeralFeishuTestConfig,
  createFakeChannelTransport,
  createObservableFeishuApiClient,
  DSH_PID,
  DSH_WORKER_PID,
  DSH_WORKER_SESSION,
  emit,
  EXP,
  FEISHU_APP_ID,
  FEISHU_OPEN_ID,
  FIN_EP,
  INGRESS_ID,
  makeBoundPrincipal,
  makeConductorClient,
  makeEscalationPolicy,
  OPS_EP,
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

async function runE04(access, dshHome, tracePath) {
  const ctx = await setupE04OrgAndBindings(access)
  const { owner, leadRef, dirRef, bWorker, bLead, bDir, bSec, bFin, bOps, tokenMap, disposeIngress } = ctx
  const { workerBound, leadBound, dirBound, secBound, finBound1, opsBound } = ctx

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
  const disposeWakePolicy = msgRuntime.registry.register('wakeupPolicy', {
    id: 'e04-no-cooldown',
    maxHops: 8,
    cooldownMs: 0,
    maxWakesPerWindow: 20,
    budgetWindowMs: 60_000,
    queueWhenRunning: false,
  })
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
    ['p_human_ops', opsBound],
  ])

  const feishuApiObs = createObservableFeishuApiClient()
  const feishuCfg = createEphemeralFeishuTestConfig()
  let feishuCallbackVerified = false
  const feishuRuntime = createFeishuChannelRuntime({
    appId: FEISHU_APP_ID,
    dbPath: join(dshHome, 'e04-feishu.sqlite'),
    apiClient: feishuApiObs.client,
    access,
    mode: 'http',
    encryptKey: feishuCfg.encryptKey,
    verificationToken: feishuCfg.verificationToken,
    onDecisionCallback: async (client, input) => {
      const chk = client.check()
      if (!chk.ok) return chk
      feishuCallbackVerified = true
      const opsCoord = coordRuntime.viewProvider.open(makeBoundPrincipal('p_human_ops', client, bOps.epoch))
      return opsCoord.command('respondDecision', {
        requestId: input.requestId,
        decisionId: input.decisionId,
        revision: input.revision,
        expectedActionDigest: input.actionDigest,
        decision: { action: input.action },
      })
    },
  })
  const disposeFeishuIngress = access.register('ingress', feishuRuntime.ingressVerifier)
  const disposeFeishuTransport = msgRuntime.registry.register('endpoint', feishuRuntime.transport)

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

  // Record every single resolveRequest call for Codex, DSH, and Claude bridges.
  const codexListeners = new Set()
  const dshListeners = new Set()
  const claudeListeners = new Set()
  const resolveCalls = []
  const dshResolveCalls = []
  const claudeResolveCalls = []
  const makeApplyResolver = (sink) => (decision) => {
    const approverId = decision.decidedBy
    const bound = approverId ? approverBoundByParticipant.get(approverId) : undefined
    if (!bound) return fail(conductableError('FORBIDDEN', 'missing approver bound client'))
    const chk = bound.check()
    if (!chk.ok) return chk
    return ok({
      async resolveRequest(input) {
        const chkNow = bound.check()
        if (!chkNow.ok) return chkNow
        sink.push({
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
  }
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
    resolveApproverApplyPort: makeApplyResolver(resolveCalls),
    now: () => T0,
  })
  const dshBridge = createDshDecisionBridge({
    providerInstanceId: DSH_WORKER_PID,
    scopeId: SCOPE,
    coordination: workerCoord,
    session: {
      subscribe: (listener) => {
        dshListeners.add(listener)
        return () => { dshListeners.delete(listener) }
      },
    },
    defaultExpiresAt: () => EXP,
    resolveDomain: (pending) => pending.detail?.['domain'],
    resolveApproverApplyPort: makeApplyResolver(dshResolveCalls),
    now: () => T0,
  })
  const claudeBridge = createClaudeDecisionBridge({
    providerInstanceId: CLAUDE_WORKER_PID,
    scopeId: SCOPE,
    coordination: workerCoord,
    session: {
      subscribe: (listener) => {
        claudeListeners.add(listener)
        return () => { claudeListeners.delete(listener) }
      },
    },
    defaultExpiresAt: () => EXP,
    resolveDomain: (pending) => pending.detail?.['domain'],
    resolveApproverApplyPort: makeApplyResolver(claudeResolveCalls),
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

    // 4. DSH native approval (#172): p_lead -> p_director -> p_human_sec (Telegram), exact-once via DSH bridge.
    const dDsh = unwrapOk(
      await dshBridge.requestDecisionForPending({
        nativeRequestId: 'nr-dsh-sec',
        sessionRef: DSH_WORKER_SESSION,
        kind: 'approval',
        actionDigest: 'sha256:dsh-sec',
        generation: 1,
        openedAt: T0,
        expiresAt: EXP,
        detail: { domain: 'security' },
      }),
      'dsh open security',
    )
    await conductor.whenIdle()
    const wakeDshLead = parseAndAssertWake(
      unwrapOk(await leadBound.messaging.query('inbox', { scopeId: SCOPE }), 'lead inbox dsh').items,
      { to: 'p_lead', decisionId: dDsh.id, stage: 0, revision: 0, actionDigest: 'sha256:dsh-sec' },
    )
    const escDsh1 = unwrapOk(
      await leadCoord.command('escalateDecision', {
        requestId: 'e04-dsh-esc-1',
        decisionId: wakeDshLead.decisionId,
        revision: wakeDshLead.revision,
        reason: 'escalate dsh security to director',
      }),
      'escalate dsh -> director',
    ).decision
    if (escDsh1.id !== dDsh.id) throw new Error('DecisionId changed on DSH stage 0 -> 1 escalation')
    await conductor.whenIdle()

    const wakeDshDir = parseAndAssertWake(
      unwrapOk(await dirBound.messaging.query('inbox', { scopeId: SCOPE }), 'dir inbox dsh').items,
      { to: 'p_director', decisionId: dDsh.id, stage: 1, revision: 1, actionDigest: 'sha256:dsh-sec' },
    )
    const escDsh2 = unwrapOk(
      await dirCoord.command('escalateDecision', {
        requestId: 'e04-dsh-esc-2',
        decisionId: wakeDshDir.decisionId,
        revision: wakeDshDir.revision,
        reason: 'escalate dsh security to human',
      }),
      'escalate dsh -> human',
    ).decision
    if (escDsh2.id !== dDsh.id) throw new Error('DecisionId changed on DSH stage 1 -> 2 escalation')

    const tgDshDelivery = await tg.waitForDelivery(
      (addr, out) =>
        addr.accountId === '200001' &&
        out.members.some((m) => m.message.content[0]?.text?.includes(`decisionId=${dDsh.id}`)),
    )
    const tgDshTuple = parseDeliveredDecisionTuple(tgDshDelivery, {
      accountId: '200001',
      to: 'p_human_sec',
      decisionId: dDsh.id,
      stage: 2,
      revision: 2,
      actionDigest: 'sha256:dsh-sec',
    })
    const dshApproved = unwrapOk(
      await secCoord.command('respondDecision', {
        requestId: 'e04-dsh-sec-approve',
        decisionId: tgDshTuple.decisionId,
        revision: tgDshTuple.revision,
        expectedActionDigest: tgDshTuple.actionDigest,
        decision: { action: 'approve' },
      }),
      'approve dsh security',
    ).decision
    const dshApply = unwrapOk(await dshBridge.applyDecision(dshApproved), 'dsh apply security')
    if (dshApply.kind !== 'applied' && dshApply.kind !== 'replayed') {
      throw new Error(`expected dshApply=applied|replayed, got ${JSON.stringify(dshApply)}`)
    }

    // 5. Claude native approval (#171): p_lead -> p_director -> p_human_fin (Discord), exact-once via Claude bridge.
    const dClaude = unwrapOk(
      await claudeBridge.requestDecisionForPending({
        nativeRequestId: 'nr-claude-fin',
        sessionRef: CLAUDE_WORKER_SESSION,
        kind: 'approval',
        actionDigest: 'sha256:claude-fin',
        generation: 1,
        openedAt: T0,
        expiresAt: EXP,
        detail: { domain: 'billing' },
      }),
      'claude open billing',
    )
    await conductor.whenIdle()
    const wakeClaudeLead = parseAndAssertWake(
      unwrapOk(await leadBound.messaging.query('inbox', { scopeId: SCOPE }), 'lead inbox claude').items,
      { to: 'p_lead', decisionId: dClaude.id, stage: 0, revision: 0, actionDigest: 'sha256:claude-fin' },
    )
    const escClaude1 = unwrapOk(
      await leadCoord.command('escalateDecision', {
        requestId: 'e04-claude-esc-1',
        decisionId: wakeClaudeLead.decisionId,
        revision: wakeClaudeLead.revision,
        reason: 'escalate claude billing to director',
      }),
      'escalate claude -> director',
    ).decision
    if (escClaude1.id !== dClaude.id) throw new Error('DecisionId changed on Claude stage 0 -> 1 escalation')
    await conductor.whenIdle()

    const wakeClaudeDir = parseAndAssertWake(
      unwrapOk(await dirBound.messaging.query('inbox', { scopeId: SCOPE }), 'dir inbox claude').items,
      { to: 'p_director', decisionId: dClaude.id, stage: 1, revision: 1, actionDigest: 'sha256:claude-fin' },
    )
    const escClaude2 = unwrapOk(
      await dirCoord.command('escalateDecision', {
        requestId: 'e04-claude-esc-2',
        decisionId: wakeClaudeDir.decisionId,
        revision: wakeClaudeDir.revision,
        reason: 'escalate claude billing to finance human',
      }),
      'escalate claude -> human',
    ).decision
    if (escClaude2.id !== dClaude.id) throw new Error('DecisionId changed on Claude stage 1 -> 2 escalation')

    const dcClaudeDelivery = await dc.waitForDelivery(
      (addr, out) =>
        addr.accountId === '400001' &&
        out.members.some((m) => m.message.content[0]?.text?.includes(`decisionId=${dClaude.id}`)),
    )
    const dcClaudeTuple = parseDeliveredDecisionTuple(dcClaudeDelivery, {
      accountId: '400001',
      to: 'p_human_fin',
      decisionId: dClaude.id,
      stage: 2,
      revision: 2,
      actionDigest: 'sha256:claude-fin',
    })
    const claudeApproved = unwrapOk(
      await finCoord2.command('respondDecision', {
        requestId: 'e04-claude-fin-approve',
        decisionId: dcClaudeTuple.decisionId,
        revision: dcClaudeTuple.revision,
        expectedActionDigest: dcClaudeTuple.actionDigest,
        decision: { action: 'approve' },
      }),
      'approve claude billing',
    ).decision
    const claudeApply = unwrapOk(await claudeBridge.applyDecision(claudeApproved), 'claude apply billing')
    if (claudeApply.kind !== 'applied' && claudeApply.kind !== 'replayed') {
      throw new Error(`expected claudeApply=applied|replayed, got ${JSON.stringify(claudeApply)}`)
    }

    // 6. Feishu adapter leg (E04-feishu): ops domain routes through nested conductors to Feishu endpoint
    //    with exact-once FakeFeishuApiClient delivery; signature-mismatch HTTP webhook is rejected
    //    fail-closed before auth/mutation; valid signed+encrypted card callback approves and applies once.
    const dOps = unwrapOk(
      await codexBridge.requestDecisionForPending({
        nativeRequestId: 'nr-codex-ops',
        sessionRef: CODEX_SESSION,
        kind: 'approval',
        actionDigest: 'sha256:codex-ops',
        generation: 1,
        openedAt: T0,
        expiresAt: EXP,
        detail: { domain: 'ops' },
      }),
      'open codex ops decision',
    )
    await conductor.whenIdle()
    const leadInboxOps = unwrapOk(await leadBound.messaging.query('inbox', { scopeId: SCOPE }), 'lead inbox ops').items
    const wakeOpsLead = parseAndAssertWake(leadInboxOps, {
      to: 'p_lead',
      decisionId: dOps.id,
      stage: 0,
      revision: 0,
      actionDigest: 'sha256:codex-ops',
    })
    const escOps1 = unwrapOk(
      await leadCoord.command('escalateDecision', {
        requestId: 'e04-ops-esc-1',
        decisionId: wakeOpsLead.decisionId,
        revision: wakeOpsLead.revision,
        reason: 'escalate ops to director',
      }),
      'escalate ops -> director',
    ).decision
    if (escOps1.id !== dOps.id) throw new Error('DecisionId changed on ops stage 0 -> 1 escalation')
    await conductor.whenIdle()

    const dirInboxOps = unwrapOk(await dirBound.messaging.query('inbox', { scopeId: SCOPE }), 'dir inbox ops').items
    const wakeOpsDir = parseAndAssertWake(dirInboxOps, {
      to: 'p_director',
      decisionId: dOps.id,
      stage: 1,
      revision: 1,
      actionDigest: 'sha256:codex-ops',
    })
    const escOps2 = unwrapOk(
      await dirCoord.command('escalateDecision', {
        requestId: 'e04-ops-esc-2',
        decisionId: wakeOpsDir.decisionId,
        revision: wakeOpsDir.revision,
        reason: 'escalate ops to Feishu human',
      }),
      'escalate ops -> Feishu human',
    ).decision
    if (escOps2.id !== dOps.id) throw new Error('DecisionId changed on ops stage 1 -> 2 escalation')

    const feishuSent = await feishuApiObs.waitForSent(
      (msg) => msg.request.receiveId === FEISHU_OPEN_ID && msg.request.content.includes(`decisionId=${dOps.id}`),
    )
    if (feishuSent.request.receiveIdType !== 'open_id' || feishuApiObs.client.sent.length !== 1) {
      throw new Error(`expected exact-once Feishu open_id delivery, got ${JSON.stringify(feishuApiObs.client.sent)}`)
    }
    if (
      !feishuSent.request.content.includes('revision=2') ||
      !feishuSent.request.content.includes('stage=2') ||
      !feishuSent.request.content.includes('actionDigest=sha256:codex-ops')
    ) {
      throw new Error(`Feishu delivery missing decision tuple: ${feishuSent.request.content}`)
    }

    const nowSec = Math.floor(Date.now() / 1000)
    const feishuCardPayload = (eventId) => ({
      schema: '2.0',
      header: {
        event_id: eventId,
        event_type: 'card.action.trigger',
        token: feishuCfg.verificationToken,
        app_id: FEISHU_APP_ID,
      },
      event: {
        operator: { open_id: FEISHU_OPEN_ID },
        context: { open_chat_id: 'oc_e04ops0001' },
        action: {
          value: {
            decisionId: dOps.id,
            revision: 2,
            actionDigest: 'sha256:codex-ops',
            action: 'approve',
            reason: 'approved via Feishu card',
          },
        },
      },
    })

    // 6a. Signature-mismatch HTTP webhook MUST be rejected with FORBIDDEN and zero side effects.
    const badSigHook = buildSignedFeishuWebhook({
      payload: feishuCardPayload('evt_e04_feishu_bad_sig'),
      encryptKey: feishuCfg.encryptKey,
      timestampSec: nowSec,
      nonce: 'n_e04_bad_sig_1',
      tamperSignature: true,
    })
    const badSigRes = await feishuRuntime.handleHttpWebhook(badSigHook)
    if (badSigRes.kind !== 'rejected' || badSigRes.code !== 'FORBIDDEN') {
      throw new Error(`expected signature-mismatch webhook rejection (FORBIDDEN), got ${JSON.stringify(badSigRes)}`)
    }
    const stillPendingOps = unwrapOk(await workerCoord.query('getDecision', { decisionId: dOps.id }), 'get ops after bad sig')
    if (stillPendingOps.status !== 'pending' || stillPendingOps.revision !== 2 || resolveCalls.length !== 3) {
      throw new Error(`signature-mismatch webhook mutated state: ${JSON.stringify({ stillPendingOps, calls: resolveCalls.length })}`)
    }

    // 6b. Valid signed+encrypted HTTP webhook card callback authenticates p_human_ops and approves once.
    const validHook = buildSignedFeishuWebhook({
      payload: feishuCardPayload('evt_e04_feishu_ok'),
      encryptKey: feishuCfg.encryptKey,
      timestampSec: nowSec,
      nonce: 'n_e04_valid_1',
    })
    const validRes = await feishuRuntime.handleHttpWebhook(validHook)
    if (validRes.kind !== 'dispatched') {
      throw new Error(`expected valid Feishu webhook dispatched, got ${JSON.stringify(validRes)}`)
    }
    if (!feishuCallbackVerified) {
      throw new Error('expected Feishu onDecisionCallback to run with live authenticated BoundClientV1')
    }
    const opsApproved = unwrapOk(await workerCoord.query('getDecision', { decisionId: dOps.id }), 'get ops after valid webhook')
    if (opsApproved.status !== 'approved' || opsApproved.decidedBy !== 'p_human_ops') {
      throw new Error(`expected ops decision approved by p_human_ops, got ${JSON.stringify(opsApproved)}`)
    }
    const opsApply = unwrapOk(await codexBridge.applyDecision(opsApproved), 'codex apply ops')
    if (opsApply.kind !== 'applied' && opsApply.kind !== 'replayed') {
      throw new Error(`expected opsApply=applied|replayed, got ${JSON.stringify(opsApply)}`)
    }

    // Exact-once + full payload assertions across Codex (4), DSH (1), and Claude (1) bridges.
    if (resolveCalls.length !== 4) {
      throw new Error(`expected exactly 4 Codex resolveRequest calls total, got ${JSON.stringify(resolveCalls)}`)
    }
    if (dshResolveCalls.length !== 1) {
      throw new Error(`expected exactly 1 DSH resolveRequest call total, got ${JSON.stringify(dshResolveCalls)}`)
    }
    if (claudeResolveCalls.length !== 1) {
      throw new Error(`expected exactly 1 Claude resolveRequest call total, got ${JSON.stringify(claudeResolveCalls)}`)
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
    assertApplyCallMatches(resolveCalls[3], {
      sessionId: CODEX_SESSION.id,
      nativeRequestId: 'nr-codex-ops',
      actionDigest: 'sha256:codex-ops',
      generation: 1,
      requestId: deterministicCodexApplyRequestId(dOps.id, opsApproved.revision),
      action: 'approve',
    })
    assertApplyCallMatches(dshResolveCalls[0], {
      sessionId: DSH_WORKER_SESSION.id,
      nativeRequestId: 'nr-dsh-sec',
      actionDigest: 'sha256:dsh-sec',
      generation: 1,
      requestId: deterministicDshApplyRequestId(dDsh.id, dshApproved.revision),
      action: 'approve',
    })
    assertApplyCallMatches(claudeResolveCalls[0], {
      sessionId: CLAUDE_WORKER_SESSION.id,
      nativeRequestId: 'nr-claude-fin',
      actionDigest: 'sha256:claude-fin',
      generation: 1,
      requestId: deterministicClaudeApplyRequestId(dClaude.id, claudeApproved.revision),
      action: 'approve',
    })

    emit(tracePath, 'e04/pass', {
      dec01: { nestedConductorLevels: 2, lowLevelHandledByInnerConductor: true, serialEscalationPreservedDecisionId: true },
      dec02: { concurrentRevisionCasSingleWinner: true, staleActionDigestRefused: true, revokedApproverBlockedAndNeverRelayed: true },
      dec03: {
        codexBridgeAppliedExactlyOnce: true,
        dshBridgeAppliedExactlyOnce: true,
        claudeBridgeAppliedExactlyOnce: true,
        exactOnceCounts: {
          'nr-codex-low': 1,
          'nr-codex-sec': 1,
          'nr-codex-fin': 1,
          'nr-codex-ops': 1,
          'nr-dsh-sec': 1,
          'nr-claude-fin': 1,
        },
      },
      e04: {
        securityHumanAccountId: tgDelivery.address.accountId,
        billingHumanAccountId: dcDelivery.address.accountId,
        opsHumanEndpointRef: OPS_EP,
        telegramDeliveries: tg.deliveries.length,
        discordDeliveries: dc.deliveries.length,
        feishuDeliveries: feishuApiObs.client.sent.length,
      },
      e04Feishu: {
        feishuEndpointRef: OPS_EP,
        feishuDeliveries: feishuApiObs.client.sent.length,
        exactOnceDelivery: feishuApiObs.client.sent.length === 1,
        signatureMismatchRejected: true,
        signatureMismatchCode: badSigRes.code,
        distinctHumanRoutingVerified: true,
        cardCallbackVerified: true,
        feishuAppliedExactlyOnce: true,
      },
    })
  } finally {
    conductor.dispose()
    codexBridge.dispose()
    dshBridge.dispose()
    claudeBridge.dispose()
    disposeHumanNotifier()
    coordRuntime.dispose()
    decService.dispose()
    decRepo.close()
    taskDb.close()
    disposeFeishuTransport()
    disposeFeishuIngress()
    feishuRuntime.dispose()
    disposeTg()
    disposeDc()
    disposeWakePolicy()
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
    emit(tracePath, 'probe/error', {
      message: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    })
    process.exitCode = 1
  })
}
