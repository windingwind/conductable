/**
 * Focused Feishu leg (`E04-feishu`, D315) for the composed real-DSH-host E04 driver.
 *
 * Exercises:
 * - Outbound interactive card delivery through `@conductable/channel-feishu`'s `EndpointTransportV1`
 *   and deterministic `FakeFeishuApiClient` (exact-once, zero fixed sleeps).
 * - Exact parsing of the outgoing card button action value (used to build every inbound webhook).
 * - Fail-closed rejection of:
 *   1. Tampered-signature HTTP webhook (`FORBIDDEN`, zero mutation/apply)
 *   2. Validly signed webhook with mismatched `actionDigest` (`CONFLICT`, zero mutation/apply)
 *   3. Validly signed webhook from a different bound Feishu operator (`p_human_sec`, `FORBIDDEN`, zero mutation/apply)
 * - Positive approval from the designated bound Feishu operator (`p_human_ops`), deriving the real
 *   authenticated `participantId` and `epoch` directly from `BoundClientV1` (never hardcoded).
 */
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import {
  FakeFeishuApiClient,
  createFeishuChannelRuntime,
  encryptFeishuPayloadForTest,
  signFeishuWebhookForTest,
} from '../../../packages/channel-feishu/lib/index.js'
import {
  CODEX_SESSION,
  EXP,
  makeBoundPrincipal,
  parseAndAssertWake,
  SCOPE,
  T0,
  unwrapOk,
} from './e04-composed-helpers.mjs'

export const FEISHU_APP_ID = 'cli_e04app01'
export const FEISHU_OPEN_ID = 'ou_e04ops0001'
export const FEISHU_OTHER_OPEN_ID = 'ou_e04sec0002'
export const OPS_EP = `feishu:${FEISHU_APP_ID}:${FEISHU_OPEN_ID}`
export const OTHER_FEISHU_EP = `feishu:${FEISHU_APP_ID}:${FEISHU_OTHER_OPEN_ID}`

/** Generates ephemeral per-run test webhook credentials at runtime (zero static literals in repo). */
export function createEphemeralFeishuTestConfig() {
  return {
    encryptKey: randomBytes(16).toString('hex'),
    verificationToken: randomBytes(16).toString('hex'),
  }
}

/** Creates an event-driven wrapper around `FakeFeishuApiClient` so tests await deliveries with zero fixed sleeps. */
export function createObservableFeishuApiClient() {
  const client = new FakeFeishuApiClient()
  const waiters = []
  const origSend = client.sendMessage.bind(client)
  client.sendMessage = async (req) => {
    const res = await origSend(req)
    const sentMsg = client.sent[client.sent.length - 1]
    if (sentMsg) {
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i]
        if (w.predicate(sentMsg)) {
          waiters.splice(i, 1)
          w.resolve(sentMsg)
        }
      }
    }
    return res
  }
  const waitForSent = (predicate, timeoutMs = 15_000) => {
    const existing = client.sent.find((m) => predicate(m))
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for Feishu outbound message')), timeoutMs)
      waiters.push({
        predicate,
        resolve: (val) => {
          clearTimeout(timer)
          resolve(val)
        },
      })
    })
  }
  return { client, waitForSent }
}

/** Builds a signed encrypted Feishu HTTP webhook envelope (optionally tampering the signature). */
export function buildSignedFeishuWebhook({ payload, encryptKey, timestampSec, nonce, tamperSignature = false }) {
  const encrypted = encryptFeishuPayloadForTest(JSON.stringify(payload), encryptKey)
  const rawBody = JSON.stringify({ encrypt: encrypted })
  const timestamp = String(timestampSec)
  const validSig = signFeishuWebhookForTest(timestamp, nonce, encryptKey, rawBody)
  const signatureHex = tamperSignature
    ? `${validSig.slice(0, -1)}${validSig.endsWith('0') ? '1' : '0'}`
    : validSig
  return { timestamp, nonce, signatureHex, rawBody }
}

/** Builds the JSON interactive card wake content recognized by `@conductable/channel-feishu`'s transport. */
export function buildFeishuInteractiveWakeContent(decision) {
  return [
    {
      kind: 'json',
      value: {
        feishuMsgType: 'interactive',
        card: {
          header: { title: { tag: 'plain_text', content: `Approval ${decision.id}` } },
          elements: [
            {
              tag: 'action',
              actions: [
                {
                  tag: 'button',
                  text: { tag: 'plain_text', content: 'Approve' },
                  value: {
                    decisionId: decision.id,
                    revision: decision.revision,
                    actionDigest: decision.actionDigest,
                    action: 'approve',
                    reason: 'approved via Feishu card',
                  },
                },
              ],
            },
          ],
        },
      },
    },
  ]
}

/** Parses and validates the exact button action value from an outgoing Feishu `interactive` card message. */
export function parseFeishuCardActionValue(sentMsg) {
  if (sentMsg?.request?.msgType !== 'interactive') {
    throw new Error(`expected Feishu msgType=interactive, got ${JSON.stringify(sentMsg?.request)}`)
  }
  const card = JSON.parse(sentMsg.request.content)
  const value = card?.elements?.[0]?.actions?.[0]?.value
  if (
    !value ||
    typeof value.decisionId !== 'string' ||
    typeof value.revision !== 'number' ||
    typeof value.actionDigest !== 'string' ||
    typeof value.action !== 'string'
  ) {
    throw new Error(`Feishu interactive card missing structured action value: ${sentMsg.request.content}`)
  }
  return value
}

/**
 * Mounts real `@conductable/channel-feishu` runtime in `http` mode.
 *
 * `onDecisionCallback` derives the real authenticated `participantId` and `fromBindingEpoch`
 * directly from the `BoundClientV1` passed by `channel-feishu` via a real authenticated
 * `client.messaging.command('send', ...)` probe on mounted `conductableMessagingV1` (never hardcoded).
 */
export function mountFeishuE04Runtime({ access, dshHome, coordRuntime, msgRuntime, workerBound }) {
  const feishuApiObs = createObservableFeishuApiClient()
  const feishuCfg = createEphemeralFeishuTestConfig()
  const callbackPrincipals = []
  const feishuRuntime = createFeishuChannelRuntime({
    appId: FEISHU_APP_ID,
    dbPath: join(dshHome, 'e04-feishu.sqlite'),
    apiClient: feishuApiObs.client,
    access,
    mode: 'http',
    encryptKey: feishuCfg.encryptKey,
    verificationToken: feishuCfg.verificationToken,
    onDecisionCallback: async (client, input) => {
      const idProbe = await client.messaging.command('send', {
        requestId: `e04-feishu-id-${input.requestId}`,
        to: 'p_worker',
        scopeId: SCOPE,
        kind: 'direct',
        delivery: 'inbox',
        content: [{ kind: 'text', text: 'feishu-identity-probe' }],
      })
      if (!idProbe.ok) return idProbe
      const inboxRes = await workerBound.messaging.query('inbox', { scopeId: SCOPE, limit: 50 })
      if (!inboxRes.ok) return inboxRes
      const matched = inboxRes.value.items.find((item) => item.delivery.id === idProbe.value.deliveryId)
      if (!matched) {
        throw new Error(`Feishu identity probe delivery ${idProbe.value.deliveryId} not found in p_worker inbox`)
      }
      const realParticipantId = matched.message.from
      const realEpoch = matched.message.fromBindingEpoch
      callbackPrincipals.push({ participantId: realParticipantId, epoch: realEpoch, requestId: input.requestId })
      const callerCoord = coordRuntime.viewProvider.open(makeBoundPrincipal(realParticipantId, client, realEpoch))
      return callerCoord.command('respondDecision', {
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
  return {
    feishuApiObs,
    feishuCfg,
    feishuRuntime,
    callbackPrincipals,
    dispose() {
      disposeFeishuTransport()
      disposeFeishuIngress()
      feishuRuntime.dispose()
    },
  }
}

/** Runs Flow 6 (Feishu ops approval + interactive card parsing + 3 negative security controls + exact-once apply). */
export async function runFeishuE04Flow({
  codexBridge,
  conductor,
  leadBound,
  dirBound,
  leadCoord,
  dirCoord,
  workerCoord,
  feishu,
  resolveCalls,
}) {
  const { feishuApiObs, feishuCfg, feishuRuntime, callbackPrincipals } = feishu
  const callsBefore = resolveCalls.length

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
    (msg) => msg.request.receiveId === FEISHU_OPEN_ID && msg.request.content.includes(dOps.id),
  )
  if (feishuSent.request.receiveIdType !== 'open_id' || feishuApiObs.client.sent.length !== 1) {
    throw new Error(`expected exact-once Feishu open_id delivery, got ${JSON.stringify(feishuApiObs.client.sent)}`)
  }
  // Parse the actual outgoing interactive card action value and assert exact tuple equality.
  const deliveredAction = parseFeishuCardActionValue(feishuSent)
  if (
    deliveredAction.decisionId !== dOps.id ||
    deliveredAction.revision !== 2 ||
    deliveredAction.actionDigest !== 'sha256:codex-ops' ||
    deliveredAction.action !== 'approve'
  ) {
    throw new Error(`unexpected delivered Feishu card action value: ${JSON.stringify(deliveredAction)}`)
  }

  const nowSec = Math.floor(Date.now() / 1000)
  const makeWebhookPayload = ({ eventId, operatorOpenId, actionValue }) => ({
    schema: '2.0',
    header: {
      event_id: eventId,
      event_type: 'card.action.trigger',
      token: feishuCfg.verificationToken,
      app_id: FEISHU_APP_ID,
    },
    event: {
      operator: { open_id: operatorOpenId },
      context: { open_chat_id: 'oc_e04ops0001' },
      action: { value: actionValue },
    },
  })

  const assertStillPendingUnchanged = async (label) => {
    const cur = unwrapOk(await workerCoord.query('getDecision', { decisionId: dOps.id }), `get ops after ${label}`)
    if (cur.status !== 'pending' || cur.revision !== 2 || resolveCalls.length !== callsBefore) {
      throw new Error(`${label} mutated state: ${JSON.stringify({ cur, calls: resolveCalls.length, callsBefore })}`)
    }
  }

  // Control 1: Signature-mismatch HTTP webhook MUST be rejected with FORBIDDEN and zero side effects.
  const badSigRes = await feishuRuntime.handleHttpWebhook(
    buildSignedFeishuWebhook({
      payload: makeWebhookPayload({
        eventId: 'evt_e04_feishu_bad_sig',
        operatorOpenId: FEISHU_OPEN_ID,
        actionValue: deliveredAction,
      }),
      encryptKey: feishuCfg.encryptKey,
      timestampSec: nowSec,
      nonce: 'n_e04_bad_sig_1',
      tamperSignature: true,
    }),
  )
  if (badSigRes.kind !== 'rejected' || badSigRes.code !== 'FORBIDDEN') {
    throw new Error(`expected signature-mismatch webhook rejection (FORBIDDEN), got ${JSON.stringify(badSigRes)}`)
  }
  await assertStillPendingUnchanged('signature-mismatch')

  // Control 2: Validly signed webhook with mismatched actionDigest MUST be rejected with CONFLICT.
  const badDigestRes = await feishuRuntime.handleHttpWebhook(
    buildSignedFeishuWebhook({
      payload: makeWebhookPayload({
        eventId: 'evt_e04_feishu_bad_digest',
        operatorOpenId: FEISHU_OPEN_ID,
        actionValue: { ...deliveredAction, actionDigest: 'sha256:codex-ops-tampered' },
      }),
      encryptKey: feishuCfg.encryptKey,
      timestampSec: nowSec,
      nonce: 'n_e04_bad_digest_1',
    }),
  )
  if (badDigestRes.kind !== 'rejected' || badDigestRes.code !== 'CONFLICT') {
    throw new Error(`expected mismatched-digest Feishu webhook rejection (CONFLICT), got ${JSON.stringify(badDigestRes)}`)
  }
  await assertStillPendingUnchanged('mismatched-digest')

  // Control 3: Validly signed webhook from another bound Feishu operator (p_human_sec) MUST be refused (FORBIDDEN).
  const wrongOpRes = await feishuRuntime.handleHttpWebhook(
    buildSignedFeishuWebhook({
      payload: makeWebhookPayload({
        eventId: 'evt_e04_feishu_wrong_op',
        operatorOpenId: FEISHU_OTHER_OPEN_ID,
        actionValue: deliveredAction,
      }),
      encryptKey: feishuCfg.encryptKey,
      timestampSec: nowSec,
      nonce: 'n_e04_wrong_op_1',
    }),
  )
  if (wrongOpRes.kind !== 'rejected' || wrongOpRes.code !== 'FORBIDDEN') {
    throw new Error(`expected wrong-operator Feishu webhook rejection (FORBIDDEN), got ${JSON.stringify(wrongOpRes)}`)
  }
  if (callbackPrincipals[callbackPrincipals.length - 1]?.participantId !== 'p_human_sec') {
    throw new Error(`expected wrong-operator callback principal p_human_sec, got ${JSON.stringify(callbackPrincipals)}`)
  }
  await assertStillPendingUnchanged('wrong-operator')

  // Positive approval: validly signed webhook from designated operator (p_human_ops) using exact delivered action value.
  const validRes = await feishuRuntime.handleHttpWebhook(
    buildSignedFeishuWebhook({
      payload: makeWebhookPayload({
        eventId: 'evt_e04_feishu_ok',
        operatorOpenId: FEISHU_OPEN_ID,
        actionValue: deliveredAction,
      }),
      encryptKey: feishuCfg.encryptKey,
      timestampSec: nowSec,
      nonce: 'n_e04_valid_1',
    }),
  )
  if (validRes.kind !== 'dispatched') {
    throw new Error(`expected valid Feishu webhook dispatched, got ${JSON.stringify(validRes)}`)
  }
  if (callbackPrincipals[callbackPrincipals.length - 1]?.participantId !== 'p_human_ops') {
    throw new Error(`expected designated callback principal p_human_ops, got ${JSON.stringify(callbackPrincipals)}`)
  }
  const opsApproved = unwrapOk(await workerCoord.query('getDecision', { decisionId: dOps.id }), 'get ops after valid webhook')
  if (opsApproved.status !== 'approved' || opsApproved.decidedBy !== 'p_human_ops') {
    throw new Error(`expected ops decision approved by p_human_ops, got ${JSON.stringify(opsApproved)}`)
  }
  const opsApply = unwrapOk(await codexBridge.applyDecision(opsApproved), 'codex apply ops')
  if (opsApply.kind !== 'applied' && opsApply.kind !== 'replayed') {
    throw new Error(`expected opsApply=applied|replayed, got ${JSON.stringify(opsApply)}`)
  }

  return {
    dOps,
    opsApproved,
    e04Feishu: {
      feishuEndpointRef: OPS_EP,
      feishuDeliveries: feishuApiObs.client.sent.length,
      exactOnceDelivery: feishuApiObs.client.sent.length === 1,
      interactiveCardActionParsed: true,
      signatureMismatchRejected: true,
      signatureMismatchCode: badSigRes.code,
      mismatchedActionDigestRejected: true,
      wrongOperatorRejected: true,
      distinctHumanRoutingVerified: true,
      cardCallbackVerified: true,
      feishuAppliedExactlyOnce: true,
    },
  }
}
