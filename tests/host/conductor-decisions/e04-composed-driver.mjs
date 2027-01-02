/**
 * Composed real-DSH-host E04 driver plugin (`R05 DEC-01..03`, `E04`, spec p.36, ADR-0011).
 *
 * Exercises real mounted `@conductable/session`, `@conductable/organization`,
 * `@conductable/messaging`, and `@conductable/coordination` alongside `@conductable/conductor`
 * and `@conductable/provider-codex`'s `createCodexDecisionBridge` inside the pinned DSH CLI:
 * - >=2 nested DSH conductor levels (`p_lead` -> `p_director`)
 * - 2 distinct human decision makers routed by domain (`security` -> Telegram, `billing` -> Discord)
 *   over fake `EndpointTransportV1` transports registered on real `conductableMessagingV1`
 * - Low-level inner-conductor handling vs multi-level serial escalation preserving `DecisionId`
 * - Concurrent `revision` CAS (`Promise.all`), stale `actionDigest` refusal, live binding revocation
 *   blocking relay back to Codex, and exact-once native `resolveRequest` application.
 */
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { conductableError, fail, ok } from '../../../packages/api-v1/lib/common/index.js'
import { COORDINATION_ACTIONS } from '../../../packages/api-v1/lib/coordination/index.js'
import { makeSessionRef } from '../../../packages/api-v1/lib/session/index.js'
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
import { createCodexDecisionBridge } from '../../../packages/provider-codex/lib/index.js'

/** Cordis plugin name. */
export const name = 'conductable-e04-composed-driver'

/** Injects real access, organization, messaging, and coordination services from mounted plugins. */
export const inject = [
  'conductableAccessV1',
  'conductableOrganizationV1',
  'conductableMessagingV1',
  'conductableCoordinationV1',
]

const INGRESS_ID = 'e04-composed:ingress'
const DSH_PID = 'provider-dsh:local'
const CODEX_PID = 'codex:e04'
const CODEX_SESSION = makeSessionRef(CODEX_PID, 'sess-codex-e04')
const SCOPE = 's_e04'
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
  throw new Error(`missing wake for ${JSON.stringify(expected)} in ${JSON.stringify(inboxItems)}`)
}

function makeEscalationPolicy() {
  return {
    id: 'pol-e04-composed',
    evaluate: (input) => {
      if (input.domain === 'low-risk') {
        return {
          route: [{ stageIndex: 0, approverId: 'p_lead', kind: 'conductor', domain: 'low-risk' }],
          reason: 'low-risk handled by inner conductor',
        }
      }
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

function makeBoundPrincipal(participantId, boundClient, epoch = 1) {
  return {
    namespace: `ns:${participantId}:${epoch}`,
    subject: { kind: 'participant', participantId, epoch },
    check: () => boundClient.check(),
    authorize: async () => boundClient.check(),
    onInvalidated: (fn) => boundClient.onInvalidated(fn),
  }
}

function makeConductorClient(coordClient, boundClient, sessionRef) {
  return {
    check: () => boundClient.check(),
    onInvalidated: (fn) => boundClient.onInvalidated(fn),
    organization: boundClient.organization,
    messaging: boundClient.messaging,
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
            payloadDigest: 'sha256:e04-sess',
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

function createFakeChannelTransport(id) {
  const deliveries = []
  const waiters = []
  const transport = {
    id,
    async deliver(address, outbound) {
      deliveries.push({ address, outbound })
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i]
        if (w.predicate(address, outbound)) {
          waiters.splice(i, 1)
          w.resolve({ address, outbound })
        }
      }
      return outbound.members.map((m) => ({
        deliveryId: m.deliveryId,
        receipt: { kind: 'delivered' },
      }))
    },
  }
  const waitForDelivery = (predicate, timeoutMs = 15_000) => {
    const existing = deliveries.find((d) => predicate(d.address, d.outbound))
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${id} delivery`)), timeoutMs)
      waiters.push({
        predicate,
        resolve: (val) => {
          clearTimeout(timer)
          resolve(val)
        },
      })
    })
  }
  return { transport, deliveries, waitForDelivery }
}

async function runE04(access, dshHome, tracePath) {
  const owner = unwrapOk(
    await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
    'authenticate localOwner',
  )
  const caps = [
    ...Object.values(COORDINATION_ACTIONS),
    'messaging.send',
    'messaging.read',
    'organization.read',
    'session.resolveRequest',
    'request.approval',
  ]
  const participants = ['p_worker', 'p_lead', 'p_director', 'p_human_sec', 'p_human_fin']
  unwrapOk(
    await owner.organization.command('commit', {
      requestId: 'e04-org-setup',
      changes: [
        { kind: 'createScope', id: SCOPE, name: 'E04 Scope', parentUnitId: 'personal' },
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

  const leadRef = makeSessionRef(DSH_PID, 'cond-lead-e04')
  const dirRef = makeSessionRef(DSH_PID, 'cond-dir-e04')
  const leadEp = `${DSH_PID}:cond-lead-e04`
  const dirEp = `${DSH_PID}:cond-dir-e04`
  const workerEp = `${CODEX_PID}:sess-codex-e04`
  const secEp = 'telegram:100001:200001'
  const finEp = 'discord:300001:400001'

  const bWorker = unwrapOk(
    await owner.organization.command('bindEndpoint', {
      requestId: 'e04-bind-worker',
      participantId: 'p_worker',
      endpointRef: workerEp,
      primary: true,
    }),
    'bind p_worker',
  )
  const bLead = unwrapOk(
    await owner.organization.command('bindEndpoint', {
      requestId: 'e04-bind-lead',
      participantId: 'p_lead',
      endpointRef: leadEp,
      primary: true,
    }),
    'bind p_lead',
  )
  const bDir = unwrapOk(
    await owner.organization.command('bindEndpoint', {
      requestId: 'e04-bind-dir',
      participantId: 'p_director',
      endpointRef: dirEp,
      primary: true,
    }),
    'bind p_director',
  )
  const bSec = unwrapOk(
    await owner.organization.command('bindEndpoint', {
      requestId: 'e04-bind-sec',
      participantId: 'p_human_sec',
      endpointRef: secEp,
      primary: true,
    }),
    'bind p_human_sec',
  )
  const bFin = unwrapOk(
    await owner.organization.command('bindEndpoint', {
      requestId: 'e04-bind-fin',
      participantId: 'p_human_fin',
      endpointRef: finEp,
      primary: true,
    }),
    'bind p_human_fin',
  )

  const tokenMap = new Map([
    ['tok-worker', { endpointRef: workerEp, epoch: bWorker.epoch }],
    ['tok-lead', { endpointRef: leadEp, epoch: bLead.epoch }],
    ['tok-dir', { endpointRef: dirEp, epoch: bDir.epoch }],
    ['tok-sec', { endpointRef: secEp, epoch: bSec.epoch }],
    ['tok-fin-1', { endpointRef: finEp, epoch: bFin.epoch }],
  ])
  const disposeIngress = access.register('ingress', {
    id: INGRESS_ID,
    accepts: ['endpointBinding'],
    async verify(cred) {
      if (cred.kind !== 'endpointBinding') return undefined
      return tokenMap.get(cred.token)
    },
  })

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

  const workerBound = unwrapOk(
    await access.authenticate({ kind: 'endpointBinding', ingressId: INGRESS_ID, token: 'tok-worker' }),
    'auth p_worker',
  )
  const leadBound = unwrapOk(
    await access.authenticate({ kind: 'endpointBinding', ingressId: INGRESS_ID, token: 'tok-lead' }),
    'auth p_lead',
  )
  const dirBound = unwrapOk(
    await access.authenticate({ kind: 'endpointBinding', ingressId: INGRESS_ID, token: 'tok-dir' }),
    'auth p_director',
  )
  const secBound = unwrapOk(
    await access.authenticate({ kind: 'endpointBinding', ingressId: INGRESS_ID, token: 'tok-sec' }),
    'auth p_human_sec',
  )
  const finBound1 = unwrapOk(
    await access.authenticate({ kind: 'endpointBinding', ingressId: INGRESS_ID, token: 'tok-fin-1' }),
    'auth p_human_fin epoch 1',
  )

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

  // Forward human-stage escalations to the target human's durable inbox -> real DeliveryWorker -> fake channel transport.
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

  // Real Codex decision bridge (#138) wired to a Codex session event source + counting resolveRequest spy.
  const codexListeners = new Set()
  const resolveCounts = new Map()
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
          resolveCounts.set(input.nativeRequestId, (resolveCounts.get(input.nativeRequestId) ?? 0) + 1)
          return ok({ state: 'completed' })
        },
      })
    },
    now: () => T0,
  })

  const conductor = createConductorRuntime({
    bindings: [
      {
        participantId: 'p_lead',
        client: makeConductorClient(leadCoord, leadBound, leadRef),
        providerInstanceId: DSH_PID,
        sessionId: leadRef.id,
      },
      {
        participantId: 'p_director',
        client: makeConductorClient(dirCoord, dirBound, dirRef),
        providerInstanceId: DSH_PID,
        sessionId: dirRef.id,
      },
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
    const leadInboxSec = unwrapOk(await leadBound.messaging.query('inbox', { scopeId: SCOPE }), 'lead inbox sec').items
    const wakeSecLead = parseAndAssertWake(leadInboxSec, {
      to: 'p_lead',
      decisionId: dSec.id,
      stage: 0,
      revision: 0,
      actionDigest: 'sha256:codex-sec',
    })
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

    const dirInboxSec = unwrapOk(await dirBound.messaging.query('inbox', { scopeId: SCOPE }), 'dir inbox sec').items
    const wakeSecDir = parseAndAssertWake(dirInboxSec, {
      to: 'p_director',
      decisionId: dSec.id,
      stage: 1,
      revision: 1,
      actionDigest: 'sha256:codex-sec',
    })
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

    const tgDelivery = await tg.waitForDelivery(
      (addr, out) =>
        addr.accountId === '200001' &&
        out.wake === true &&
        out.members.some((m) => m.message.content[0]?.text?.includes(`decisionId=${dSec.id}`)),
    )
    if (dc.deliveries.length !== 0) throw new Error('security domain must not wake Discord human')

    // Concurrent revision CAS: two competing responses at revision 2 -> exactly 1 winner, 1 CONFLICT.
    const [casA, casB] = await Promise.all([
      secCoord.command('respondDecision', {
        requestId: 'e04-sec-cas-a',
        decisionId: dSec.id,
        revision: 2,
        expectedActionDigest: 'sha256:codex-sec',
        decision: { action: 'approve' },
      }),
      secCoord.command('respondDecision', {
        requestId: 'e04-sec-cas-b',
        decisionId: dSec.id,
        revision: 2,
        expectedActionDigest: 'sha256:codex-sec',
        decision: { action: 'deny' },
      }),
    ])
    const winners = [casA, casB].filter((r) => r.ok)
    const losers = [casA, casB].filter((r) => !r.ok)
    if (winners.length !== 1 || losers.length !== 1 || losers[0].error.code !== 'CONFLICT') {
      throw new Error(`expected 1 winner + 1 CONFLICT under concurrent CAS, got ${JSON.stringify([casA, casB])}`)
    }
    const secApply = unwrapOk(await codexBridge.applyDecision(winners[0].value.decision), 'codex apply security')
    if (secApply.kind !== 'applied' && secApply.kind !== 'replayed') {
      throw new Error(`expected secApply=applied|replayed, got ${JSON.stringify(secApply)}`)
    }

    // 3. Billing Codex approval: p_lead -> p_director -> p_human_fin (Discord); stale digest + revocation.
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
    unwrapOk(
      await leadCoord.command('escalateDecision', {
        requestId: 'e04-fin-esc-1',
        decisionId: dFin.id,
        revision: 0,
        reason: 'escalate billing to director',
      }),
      'escalate fin -> director',
    )
    await conductor.whenIdle()
    const escFin2 = unwrapOk(
      await dirCoord.command('escalateDecision', {
        requestId: 'e04-fin-esc-2',
        decisionId: dFin.id,
        revision: 1,
        reason: 'escalate billing to finance human',
      }),
      'escalate fin -> human',
    ).decision
    if (escFin2.id !== dFin.id) throw new Error('DecisionId changed on billing escalation')

    const dcDelivery = await dc.waitForDelivery(
      (addr, out) =>
        addr.accountId === '400001' &&
        out.wake === true &&
        out.members.some((m) => m.message.content[0]?.text?.includes(`decisionId=${dFin.id}`)),
    )
    if (tg.deliveries.length !== 1) throw new Error('billing domain must not wake Telegram human')

    // Stale actionDigest refused with CONFLICT, 0 resolveRequest calls.
    const staleDigest = await finCoord1.command('respondDecision', {
      requestId: 'e04-fin-stale-digest',
      decisionId: dFin.id,
      revision: 2,
      expectedActionDigest: 'sha256:stale-wrong-digest',
      decision: { action: 'approve' },
    })
    if (staleDigest.ok || staleDigest.error.code !== 'CONFLICT') {
      throw new Error(`expected CONFLICT for stale actionDigest, got ${JSON.stringify(staleDigest)}`)
    }
    if ((resolveCounts.get('nr-codex-fin') ?? 0) !== 0) throw new Error('stale digest must not apply')

    // Revoke p_human_fin binding -> bound client invalidated (FORBIDDEN), never relayed back to Codex.
    unwrapOk(
      await owner.organization.command('revoke', {
        requestId: 'e04-revoke-fin',
        target: { kind: 'binding', bindingId: bFin.bindingId },
      }),
      'revoke p_human_fin binding',
    )
    const revokedResp = await finCoord1.command('respondDecision', {
      requestId: 'e04-fin-revoked-resp',
      decisionId: dFin.id,
      revision: 2,
      expectedActionDigest: 'sha256:codex-fin',
      decision: { action: 'approve' },
    })
    if (revokedResp.ok || revokedResp.error.code !== 'FORBIDDEN') {
      throw new Error(`expected FORBIDDEN after binding revocation, got ${JSON.stringify(revokedResp)}`)
    }
    if ((resolveCounts.get('nr-codex-fin') ?? 0) !== 0) throw new Error('revoked approver must never relay back')

    // Re-bind p_human_fin at new epoch and complete approval cleanly (exact-once apply).
    const bFin2 = unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: 'e04-rebind-fin',
        participantId: 'p_human_fin',
        endpointRef: finEp,
        primary: true,
      }),
      'rebind p_human_fin',
    )
    tokenMap.set('tok-fin-2', { endpointRef: finEp, epoch: bFin2.epoch })
    const finBound2 = unwrapOk(
      await access.authenticate({ kind: 'endpointBinding', ingressId: INGRESS_ID, token: 'tok-fin-2' }),
      'auth p_human_fin epoch 2',
    )
    approverBoundByParticipant.set('p_human_fin', finBound2)
    const finCoord2 = coordRuntime.viewProvider.open(makeBoundPrincipal('p_human_fin', finBound2, bFin2.epoch))
    const finApproved = unwrapOk(
      await finCoord2.command('respondDecision', {
        requestId: 'e04-fin-approve-epoch2',
        decisionId: dFin.id,
        revision: 2,
        expectedActionDigest: 'sha256:codex-fin',
        decision: { action: 'approve' },
      }),
      'approve fin epoch 2',
    ).decision
    const finApply = unwrapOk(await codexBridge.applyDecision(finApproved), 'codex apply billing')
    if (finApply.kind !== 'applied' && finApply.kind !== 'replayed') {
      throw new Error(`expected finApply=applied|replayed, got ${JSON.stringify(finApply)}`)
    }

    const exactOnceCounts = {
      'nr-codex-low': resolveCounts.get('nr-codex-low') ?? 0,
      'nr-codex-sec': resolveCounts.get('nr-codex-sec') ?? 0,
      'nr-codex-fin': resolveCounts.get('nr-codex-fin') ?? 0,
    }
    if (
      exactOnceCounts['nr-codex-low'] !== 1 ||
      exactOnceCounts['nr-codex-sec'] !== 1 ||
      exactOnceCounts['nr-codex-fin'] !== 1
    ) {
      throw new Error(`expected exact-once apply per native request, got ${JSON.stringify(exactOnceCounts)}`)
    }

    emit(tracePath, 'e04/pass', {
      dec01: {
        nestedConductorLevels: 2,
        lowLevelHandledByInnerConductor: true,
        serialEscalationPreservedDecisionId: true,
      },
      dec02: {
        concurrentRevisionCasSingleWinner: true,
        staleActionDigestRefused: true,
        revokedApproverBlockedAndNeverRelayed: true,
      },
      dec03: {
        codexBridgeAppliedExactlyOnce: true,
        exactOnceCounts,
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

  const run = async () => {
    try {
      await runE04(ctx.conductableAccessV1, dshHome, tracePath)
    } catch (err) {
      emit(tracePath, 'probe/error', { message: err instanceof Error ? err.message : String(err) })
      process.exitCode = 1
    }
  }
  void run()
}
