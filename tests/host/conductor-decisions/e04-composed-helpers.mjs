/**
 * Shared fixtures, wake/channel payload parsers, fake channel transports, and org/ingress setup
 * for the composed real-DSH-host E04 scenario (`e04-composed-driver.mjs`, R05 DEC-01..03, E04).
 */
import { randomBytes } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { conductableError, fail, ok } from '../../../packages/api-v1/lib/common/index.js'
import { COORDINATION_ACTIONS } from '../../../packages/api-v1/lib/coordination/index.js'
import { makeSessionRef } from '../../../packages/api-v1/lib/session/index.js'
import {
  FakeFeishuApiClient,
  encryptFeishuPayloadForTest,
  signFeishuWebhookForTest,
} from '../../../packages/channel-feishu/lib/index.js'

export const INGRESS_ID = 'e04-composed:ingress'
export const DSH_PID = 'provider-dsh:local'
export const DSH_WORKER_PID = 'dsh:e04'
export const DSH_WORKER_SESSION = makeSessionRef(DSH_WORKER_PID, 'sess-dsh-e04')
export const CLAUDE_WORKER_PID = 'claude:e04'
export const CLAUDE_WORKER_SESSION = makeSessionRef(CLAUDE_WORKER_PID, 'sess-claude-e04')
export const CODEX_PID = 'codex:e04'
export const CODEX_SESSION = makeSessionRef(CODEX_PID, 'sess-codex-e04')
export const SCOPE = 's_e04'
export const T0 = '2027-01-01T12:00:00.000Z'
export const EXP = '2028-01-01T00:00:00.000Z'
export const SEC_EP = 'telegram:100001:200001'
export const FIN_EP = 'discord:300001:400001'
export const FEISHU_APP_ID = 'cli_e04app01'
export const FEISHU_OPEN_ID = 'ou_e04ops0001'
export const OPS_EP = `feishu:${FEISHU_APP_ID}:${FEISHU_OPEN_ID}`

/** Generates ephemeral per-run test webhook credentials at runtime (zero static literals in repo). */
export function createEphemeralFeishuTestConfig() {
  return {
    encryptKey: randomBytes(16).toString('hex'),
    verificationToken: randomBytes(16).toString('hex'),
  }
}

/** Appends one structured JSONL trace record to `tracePath`. */
export function emit(tracePath, event, data = {}) {
  appendFileSync(tracePath, `${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`, 'utf8')
}

/** Unwraps an `ok` ResultV1 or throws a labeled Error. */
export function unwrapOk(res, label) {
  if (!res || !res.ok) {
    throw new Error(`${label} failed: ${res?.error?.code ?? 'UNKNOWN'} ${res?.error?.message ?? ''}`)
  }
  return res.value
}

/** Asserts that a recorded `resolveRequest` call matches every expected field. */
export function assertApplyCallMatches(call, expected) {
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

function parseDecisionFields(text) {
  const field = (key) => {
    const m = new RegExp(`(?:^|\\s)${key}=([^\\s]+)`).exec(text)
    return m?.[1]
  }
  return {
    decisionId: field('decisionId'),
    revision: Number(field('revision')),
    stage: Number(field('stage')),
    actionDigest: field('actionDigest'),
  }
}

/** Parses and asserts an exact conductor wake message from a participant's durable inbox. */
export function parseAndAssertWake(inboxItems, expected) {
  for (const item of inboxItems) {
    const part = item?.message?.content?.[0]
    if (!part || part.kind !== 'text' || typeof part.text !== 'string') continue
    const parsed = { to: item.message.to, ...parseDecisionFields(part.text) }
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

/** Parses and asserts an exact human channel delivery (address + recipient + full decision tuple). */
export function parseDeliveredDecisionTuple(delivery, expected) {
  if (delivery.address.accountId !== expected.accountId || delivery.outbound.wake !== true) {
    throw new Error(`unexpected channel delivery address/wake: ${JSON.stringify(delivery.address)}`)
  }
  for (const member of delivery.outbound.members) {
    const part = member?.message?.content?.[0]
    if (!part || part.kind !== 'text' || typeof part.text !== 'string') continue
    const parsed = { to: member.message.to, ...parseDecisionFields(part.text) }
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
  throw new Error(`channel delivery missing expected decision tuple ${JSON.stringify(expected)}`)
}

/** Deterministic E04 escalation policy: low-risk -> inner conductor; security/billing/ops -> 2 conductors -> domain human. */
export function makeEscalationPolicy() {
  return {
    id: 'pol-e04-composed',
    evaluate: (input) => {
      if (input.domain === 'low-risk') {
        return {
          route: [{ stageIndex: 0, approverId: 'p_lead', kind: 'conductor', domain: 'low-risk' }],
          reason: 'low-risk handled by inner conductor',
        }
      }
      const human =
        input.domain === 'billing'
          ? 'p_human_fin'
          : input.domain === 'ops'
            ? 'p_human_ops'
            : 'p_human_sec'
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

/** Builds an `AccessPrincipalV1` backed by a real authenticated `BoundClientV1` check/invalidation lifecycle. */
export function makeBoundPrincipal(participantId, boundClient, epoch = 1) {
  return {
    namespace: `ns:${participantId}:${epoch}`,
    subject: { kind: 'participant', participantId, epoch },
    check: () => boundClient.check(),
    authorize: async () => boundClient.check(),
    onInvalidated: (fn) => boundClient.onInvalidated(fn),
  }
}

/** Adapts a real authenticated `BoundClientV1` with a scripted session view for conductor wake tests. */
export function makeConductorClient(coordClient, boundClient, sessionRef) {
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

/** Creates an event-driven fake `EndpointTransportV1` with zero fixed sleeps. */
export function createFakeChannelTransport(id) {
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

/** Seeds E04 org entities, grants, primary bindings, and ingress authentication on real mounted services. */
export async function setupE04OrgAndBindings(access) {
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
  const participants = ['p_worker', 'p_lead', 'p_director', 'p_human_sec', 'p_human_fin', 'p_human_ops']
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

  const bind = (reqId, participantId, endpointRef) =>
    owner.organization.command('bindEndpoint', { requestId: reqId, participantId, endpointRef, primary: true })

  const bWorker = unwrapOk(await bind('e04-bind-worker', 'p_worker', workerEp), 'bind p_worker')
  const bLead = unwrapOk(await bind('e04-bind-lead', 'p_lead', leadEp), 'bind p_lead')
  const bDir = unwrapOk(await bind('e04-bind-dir', 'p_director', dirEp), 'bind p_director')
  const bSec = unwrapOk(await bind('e04-bind-sec', 'p_human_sec', SEC_EP), 'bind p_human_sec')
  const bFin = unwrapOk(await bind('e04-bind-fin', 'p_human_fin', FIN_EP), 'bind p_human_fin')
  const bOps = unwrapOk(await bind('e04-bind-ops', 'p_human_ops', OPS_EP), 'bind p_human_ops')

  const tokenMap = new Map([
    ['tok-worker', { endpointRef: workerEp, epoch: bWorker.epoch }],
    ['tok-lead', { endpointRef: leadEp, epoch: bLead.epoch }],
    ['tok-dir', { endpointRef: dirEp, epoch: bDir.epoch }],
    ['tok-sec', { endpointRef: SEC_EP, epoch: bSec.epoch }],
    ['tok-fin-1', { endpointRef: FIN_EP, epoch: bFin.epoch }],
    ['tok-ops', { endpointRef: OPS_EP, epoch: bOps.epoch }],
  ])
  const disposeIngress = access.register('ingress', {
    id: INGRESS_ID,
    accepts: ['endpointBinding'],
    async verify(cred) {
      if (cred.kind !== 'endpointBinding') return undefined
      return tokenMap.get(cred.token)
    },
  })

  const auth = async (token, label) =>
    unwrapOk(await access.authenticate({ kind: 'endpointBinding', ingressId: INGRESS_ID, token }), label)

  return {
    owner,
    leadRef,
    dirRef,
    bWorker,
    bLead,
    bDir,
    bSec,
    bFin,
    bOps,
    tokenMap,
    disposeIngress,
    workerBound: await auth('tok-worker', 'auth p_worker'),
    leadBound: await auth('tok-lead', 'auth p_lead'),
    dirBound: await auth('tok-dir', 'auth p_director'),
    secBound: await auth('tok-sec', 'auth p_human_sec'),
    finBound1: await auth('tok-fin-1', 'auth p_human_fin epoch 1'),
    opsBound: await auth('tok-ops', 'auth p_human_ops'),
  }
}
