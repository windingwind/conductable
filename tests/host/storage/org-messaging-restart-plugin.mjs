/**
 * Real-host restart-durability driver plugin for `@conductable/organization`
 * and `@conductable/messaging`.
 *
 * Loaded alongside the built `@conductable/organization` and `@conductable/messaging`
 * plugins inside the pinned DSH CLI to prove organization entities, binding epochs,
 * grants, and durable messages survive a full host restart in profile-scoped SQLite.
 */
import { appendFileSync } from 'node:fs'

/** Cordis plugin name. */
export const name = 'conductable-org-msg-restart-driver'

/** Injects both live v1 services provided by the real plugins. */
export const inject = ['conductableOrganizationV1', 'conductableMessagingV1']

const OWNER = { participantId: 'owner', endpointRef: 'local:owner', epoch: 1 }

function emit(traceFile, record) {
  appendFileSync(traceFile, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`, 'utf8')
}

async function runSeedPhase(org, msg, traceFile) {
  await org.command('commit', {
    requestId: 'restart-org-setup',
    caller: OWNER,
    changes: [
      { kind: 'createParticipant', id: 'p_lead', participantKind: 'agent', name: 'Lead Agent' },
      { kind: 'createScope', id: 's_proj', name: 'Project', parentUnitId: 'personal' },
      { kind: 'addMember', memberId: 'p_lead', scopeId: 's_proj' },
      { kind: 'grantCapability', principalId: 'p_lead', capability: 'message', scopeId: 's_proj' },
    ],
  })
  const b1 = await org.command('bindEndpoint', {
    requestId: 'restart-bind-1',
    caller: OWNER,
    participantId: 'p_lead',
    endpointRef: 'dsh:sess-1',
  })
  const leadCaller = { participantId: 'p_lead', endpointRef: 'dsh:sess-1', epoch: b1.epoch }
  const sent = await msg.command('send', leadCaller, {
    requestId: 'restart-msg-1',
    to: 'owner',
    scopeId: 's_proj',
    kind: 'direct',
    content: [{ kind: 'text', text: 'durable across restart' }],
    delivery: 'inbox',
  })
  emit(traceFile, { phase: 'seed', status: 'PASS', bindingEpoch: b1.epoch, messageId: sent.messageId, deliveryId: sent.deliveryId })
}

async function runVerifyPhase(org, msg, traceFile) {
  const participants = await org.query('participants')
  const leadPresent = participants.some(p => p.id === 'p_lead' && p.name === 'Lead Agent')
  const bindingValid = await org.query('verifyCallerBinding', { participantId: 'p_lead', endpointRef: 'dsh:sess-1', epoch: 1 })
  const inbox = await msg.query('inbox', { reader: OWNER, participantId: 'owner', scopeId: 's_proj' })
  const msgPresent = inbox.some(item => item.message.from === 'p_lead' && (item.delivery.state === 'accepted' || item.delivery.state === 'delivered'))
  emit(traceFile, {
    phase: 'verify',
    status: leadPresent && bindingValid && msgPresent ? 'PASS' : 'FAIL',
    leadPresent,
    bindingValid,
    msgPresent,
  })
}

/** Cordis plugin entry executing `seed` or `verify` and exiting cleanly. */
export function apply(ctx) {
  const traceFile = process.env.ORG_MSG_TRACE_FILE
  const phase = process.env.ORG_MSG_PHASE ?? 'seed'
  if (!traceFile) process.exit(2)

  // Keep the Node event loop ref'd while the async phase runs under headless (no server handles).
  const keepAlive = setInterval(() => {}, 1_000)
  const finish = (code) => {
    clearInterval(keepAlive)
    process.exit(code)
  }

  try {
    const org = ctx.get('conductableOrganizationV1')
    const msg = ctx.get('conductableMessagingV1')
    if (!org || !msg) {
      emit(traceFile, { phase, status: 'FAIL', errorName: 'MissingServiceError' })
      finish(1)
      return
    }
    const run = phase === 'seed' ? runSeedPhase(org, msg, traceFile) : runVerifyPhase(org, msg, traceFile)
    run.then(
      () => finish(0),
      (err) => {
        emit(traceFile, { phase, status: 'FAIL', errorName: err instanceof Error ? err.name : 'UnknownError' })
        finish(1)
      },
    )
  } catch (err) {
    emit(traceFile, { phase, status: 'FAIL', errorName: err instanceof Error ? err.name : 'UnknownError' })
    finish(1)
  }
}
