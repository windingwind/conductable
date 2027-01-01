/**
 * Real-host restart-durability driver plugin for `@conductable/organization`
 * and `@conductable/messaging` over the ADR-0007 bound-client access baseline.
 *
 * Loaded alongside the built `@conductable/session`, `@conductable/organization`,
 * and `@conductable/messaging` plugins inside the pinned DSH CLI to prove
 * organization entities, binding epochs, grants, and durable messages survive a
 * full host restart in profile-scoped SQLite.
 */
import { appendFileSync } from 'node:fs'

/** Cordis plugin name. */
export const name = 'conductable-org-msg-restart-driver'

/** Injects access, organization, and messaging services provided by the real plugins. */
export const inject = ['conductableAccessV1', 'conductableOrganizationV1', 'conductableMessagingV1']

const TEST_INGRESS_ID = 'restart-probe:ingress'

function emit(traceFile, record) {
  appendFileSync(traceFile, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`, 'utf8')
}

function unwrapOk(res, label) {
  if (!res || !res.ok) {
    throw new Error(`${label} failed: ${res?.error?.code ?? 'UNKNOWN'} ${res?.error?.message ?? ''}`)
  }
  return res.value
}

function readLocalOwnerSecret(access) {
  return access.getOwnerSecret()
}

async function runSeedPhase(access, traceFile) {
  const ownerSecret = readLocalOwnerSecret(access)
  const ownerClient = unwrapOk(
    await access.authenticate({ kind: 'localOwner', secret: ownerSecret }),
    'authenticate localOwner',
  )
  unwrapOk(
    await ownerClient.organization.command('commit', {
      requestId: 'restart-org-setup',
      changes: [
        { kind: 'createParticipant', id: 'p_lead', participantKind: 'agent', name: 'Lead Agent' },
        { kind: 'createScope', id: 's_proj', name: 'Project', parentUnitId: 'personal' },
        { kind: 'addMember', memberId: 'p_lead', scopeId: 's_proj' },
        { kind: 'grantCapability', principalId: 'p_lead', capability: 'messaging.send', scopeId: 's_proj' },
      ],
    }),
    'commit setup',
  )
  const b1 = unwrapOk(
    await ownerClient.organization.command('bindEndpoint', {
      requestId: 'restart-bind-1',
      participantId: 'p_lead',
      endpointRef: 'dsh:sess-1',
    }),
    'bindEndpoint p_lead',
  )
  const disposeIngress = access.register('ingress', {
    id: TEST_INGRESS_ID,
    accepts: ['endpointBinding'],
    async verify(cred) {
      if (cred.kind === 'endpointBinding' && cred.token === 'tok-lead-restart') {
        return { endpointRef: 'dsh:sess-1', epoch: b1.epoch }
      }
      return undefined
    },
  })
  try {
    const leadClient = unwrapOk(
      await access.authenticate({ kind: 'endpointBinding', ingressId: TEST_INGRESS_ID, token: 'tok-lead-restart' }),
      'authenticate p_lead',
    )
    const sent = unwrapOk(
      await leadClient.messaging.command('send', {
        requestId: 'restart-msg-1',
        to: 'owner',
        scopeId: 's_proj',
        kind: 'direct',
        content: [{ kind: 'text', text: 'durable across restart' }],
        delivery: 'inbox',
      }),
      'send durable msg',
    )
    emit(traceFile, { phase: 'seed', status: 'PASS', bindingEpoch: b1.epoch, messageId: sent.messageId, deliveryId: sent.deliveryId })
  } finally {
    disposeIngress()
  }
}

async function runVerifyPhase(access, traceFile) {
  const ownerSecret = readLocalOwnerSecret(access)
  const ownerClient = unwrapOk(
    await access.authenticate({ kind: 'localOwner', secret: ownerSecret }),
    'authenticate localOwner verify',
  )
  const participantsPage = unwrapOk(await ownerClient.organization.query('participants', {}), 'query participants')
  const leadPresent = participantsPage.items.some(p => p.id === 'p_lead' && p.name === 'Lead Agent')

  const disposeIngress = access.register('ingress', {
    id: TEST_INGRESS_ID,
    accepts: ['endpointBinding'],
    async verify(cred) {
      if (cred.kind === 'endpointBinding' && cred.token === 'tok-lead-restart') {
        return { endpointRef: 'dsh:sess-1', epoch: 1 }
      }
      return undefined
    },
  })
  let bindingValid = false
  try {
    const leadAuth = await access.authenticate({ kind: 'endpointBinding', ingressId: TEST_INGRESS_ID, token: 'tok-lead-restart' })
    bindingValid = leadAuth.ok
  } finally {
    disposeIngress()
  }

  const inboxPage = unwrapOk(await ownerClient.messaging.query('inbox', { scopeId: 's_proj' }), 'query inbox')
  const msgPresent = inboxPage.items.some(
    item => item.message.from === 'p_lead' && (item.delivery.state === 'accepted' || item.delivery.state === 'delivered'),
  )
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
    const access = ctx.get('conductableAccessV1')
    if (!access) {
      emit(traceFile, { phase, status: 'FAIL', errorName: 'MissingServiceError' })
      finish(1)
      return
    }
    const run = phase === 'seed' ? runSeedPhase(access, traceFile) : runVerifyPhase(access, traceFile)
    run.then(
      () => finish(0),
      (err) => {
        emit(traceFile, {
          phase,
          status: 'FAIL',
          errorName: err instanceof Error ? err.name : 'UnknownError',
          errorMessage: err instanceof Error ? err.message : String(err),
        })
        finish(1)
      },
    )
  } catch (err) {
    emit(traceFile, {
      phase,
      status: 'FAIL',
      errorName: err instanceof Error ? err.name : 'UnknownError',
      errorMessage: err instanceof Error ? err.message : String(err),
    })
    finish(1)
  }
}
