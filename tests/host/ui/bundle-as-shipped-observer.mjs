/**
 * Read-only scenario observer for the D326 P0 "bundle-as-shipped" acceptance test.
 *
 * Rules (D326):
 * - NEVER modifies any conductable plugin config.
 * - NEVER injects JavaScript callbacks or test plugin shims into conductable plugins.
 * - NEVER registers mock providers, mock transports, or mock policies into conductable services.
 * - Authenticates strictly via `conductableAccessV1` (`localOwner`) and observes what the
 *   shipped `@conductable/bundle` actually provides with serializable YAML config only.
 */
import { writeFileSync } from 'node:fs'

export const name = 'conductable-bundle-as-shipped-observer'
export const inject = []

const EXPECTED_CONDUCTABLE_TOOLS = [
  'conductable_send_message',
  'conductable_decision_request',
  'conductable_session_get',
]

function writeReport(reportPath, payload) {
  writeFileSync(reportPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

async function waitForService(ctx, key, timeoutMs = 6_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const svc = ctx.get(key)
    if (svc !== undefined) return svc
    await new Promise((r) => setTimeout(r, 100))
  }
  return undefined
}

async function runScenario(ctx, reportPath) {
  const startedAt = new Date().toISOString()
  const assertions = []

  const access = await waitForService(ctx, 'conductableAccessV1', 10_000)
  const mountedServices = [
    'conductableAccessV1',
    'conductableSessionV1',
    'conductableOrganizationV1',
    'conductableMessagingV1',
    'conductableCoordinationV1',
    'conductableUiV1',
  ].filter((k) => ctx.get(k) !== undefined)

  let owner = null
  let authError = null
  if (access) {
    try {
      const auth = await access.authenticate({
        kind: 'localOwner',
        secret: access.getOwnerSecret(),
      })
      if (auth.ok) owner = auth.value
      else authError = `${auth.error.code}: ${auth.error.message}`
    } catch (err) {
      authError = err instanceof Error ? err.message : String(err)
    }
  } else {
    authError = 'conductableAccessV1 not mounted'
  }

  // ---------------------------------------------------------------------------
  // 1. session tools present (PI-01: agent-tools default wiring via ctx.inject)
  // ---------------------------------------------------------------------------
  try {
    const toolReg = ctx.get('toolRegistry') ?? ctx.get('tools')
    let registeredToolNames = []
    if (toolReg && typeof toolReg.list === 'function') {
      const listed = await toolReg.list()
      if (Array.isArray(listed)) {
        registeredToolNames = listed
          .map((t) => (typeof t === 'string' ? t : t?.name))
          .filter((n) => typeof n === 'string')
      }
    } else if (toolReg && typeof toolReg.getNames === 'function') {
      registeredToolNames = toolReg.getNames()
    }
    const foundConductableTools = registeredToolNames.filter((n) => n.startsWith('conductable_'))
    const hasExpectedTool = EXPECTED_CONDUCTABLE_TOOLS.some((t) => foundConductableTools.includes(t))
    assertions.push({
      id: 'session-tools-present',
      name: 'session tools present',
      passed: hasExpectedTool,
      missingP0Fix: hasExpectedTool
        ? null
        : 'PI-01 (L2 agent-tools): agent-tools has no default getAuthority / bindExecutionEndpoint / getSessionClient via ctx.inject, so sessions get no Conductable tools',
      observed: {
        mountedServices,
        foundConductableTools,
        toolRegistryPresent: Boolean(toolReg),
      },
    })
  } catch (err) {
    assertions.push({
      id: 'session-tools-present',
      name: 'session tools present',
      passed: false,
      missingP0Fix:
        'PI-01 (L2 agent-tools): failed while probing Conductable session tools on the shipped bundle',
      observed: { error: err instanceof Error ? err.message : String(err) },
    })
  }

  // Set up a shared scope and agent participant via valid api-v1 organization commands
  // so assertions 2, 3, and 4 exercise real service paths (never argument-validation errors).
  let sharedScopeId = null
  let receiverParticipantId = null
  let ownerParticipantId = owner?.principal?.participantId ?? null
  let orgSetupError = null
  if (owner?.organization) {
    try {
      const setup = await owner.organization.command('commit', {
        requestId: 'p0-org-setup',
        changes: [
          { kind: 'createScope', ref: 'scope', name: 'P0 Bundle-as-Shipped Scope' },
          { kind: 'createParticipant', ref: 'receiver', participantKind: 'agent', name: 'P0 Receiver Agent' },
        ],
      })
      if (setup.ok) {
        sharedScopeId = setup.value.createdIds.scope ?? null
        receiverParticipantId = setup.value.createdIds.receiver ?? null
        if (sharedScopeId && receiverParticipantId) {
          const members = [{ kind: 'addMember', memberId: receiverParticipantId, scopeId: sharedScopeId }]
          if (ownerParticipantId) {
            members.push({ kind: 'addMember', memberId: ownerParticipantId, scopeId: sharedScopeId })
          }
          await owner.organization.command('commit', {
            requestId: 'p0-org-members',
            changes: members,
          })
        }
      } else {
        orgSetupError = `${setup.error.code}: ${setup.error.message}`
      }
    } catch (err) {
      orgSetupError = err instanceof Error ? err.message : String(err)
    }
  }

  // ---------------------------------------------------------------------------
  // 2. agent message delivery (PI-01: agent-tools / messaging default transport)
  // ---------------------------------------------------------------------------
  try {
    if (!owner?.organization || !owner?.messaging) {
      throw new Error(`organization or messaging view unavailable (${authError ?? 'no view'})`)
    }
    if (!sharedScopeId || !receiverParticipantId) {
      throw new Error(`organization setup failed (${orgSetupError ?? 'missing ids'})`)
    }
    let deliveryState = 'not-attempted'
    let sendError = null
    const bind2 = await owner.organization.command('bindEndpoint', {
      requestId: 'p0-msg-bind2',
      participantId: receiverParticipantId,
      endpointRef: 'dsh:local:p0-receiver-session',
      primary: true,
    })
    if (bind2.ok) {
      const sent = await owner.messaging.command('send', {
        requestId: 'p0-msg-send-1',
        to: receiverParticipantId,
        scopeId: sharedScopeId,
        kind: 'direct',
        content: [{ kind: 'text', text: 'hello from bundle-as-shipped P0 test' }],
        delivery: 'wake',
      })
      if (sent.ok) {
        await new Promise((r) => setTimeout(r, 400))
        const status = await owner.messaging.query('delivery', {
          deliveryId: sent.value.deliveryId,
        })
        deliveryState = status.ok ? String(status.value?.state ?? 'unknown') : `query-error:${status.error.code}`
      } else {
        sendError = `${sent.error.code}: ${sent.error.message}`
      }
    } else {
      sendError = `bindEndpoint:${bind2.error.code}: ${bind2.error.message}`
    }
    const delivered = deliveryState === 'delivered'
    assertions.push({
      id: 'agent-message-delivery',
      name: 'agent message delivery',
      passed: delivered,
      missingP0Fix: delivered
        ? null
        : 'PI-01 (L2 agent-tools / L5 messaging): no default agent execution endpoint transport wired in the shipped bundle',
      observed: { deliveryState, sendError },
    })
  } catch (err) {
    assertions.push({
      id: 'agent-message-delivery',
      name: 'agent message delivery',
      passed: false,
      missingP0Fix:
        'PI-01 (L2 agent-tools / L5 messaging): no default agent execution endpoint transport wired in the shipped bundle',
      observed: { error: err instanceof Error ? err.message : String(err) },
    })
  }

  // ---------------------------------------------------------------------------
  // 3. task report delivered (PI-01: coordination deliverTaskReport via ctx.inject)
  // ---------------------------------------------------------------------------
  try {
    if (!owner?.coordination || !owner?.organization || !owner?.messaging) {
      throw new Error(`coordination/organization/messaging view unavailable (${authError ?? 'no view'})`)
    }
    if (!sharedScopeId) {
      throw new Error(`organization setup failed (${orgSetupError ?? 'missing scope'})`)
    }
    const recipientId = ownerParticipantId ?? receiverParticipantId
    let reportDeliveredToInbox = false
    let detail = 'not-attempted'
    const taskRes = await owner.coordination.command('createTask', {
      requestId: 'p0-task-create',
      scopeId: sharedScopeId,
      title: 'P0 bundle-as-shipped task',
      goal: 'Verify task report delivery without injected callbacks',
      mode: 'exclusive',
      completionCriteria: { summary: 'report received', requiresReviewer: false },
      ...(recipientId ? { reportRoutes: [recipientId] } : {}),
    })
    if (taskRes.ok) {
      const taskId = taskRes.value.data?.id ?? taskRes.value.task?.id ?? taskRes.value.id
      const repRes = await owner.coordination.command('submitReport', {
        requestId: 'p0-task-report',
        taskId,
        ...(recipientId ? { recipients: [recipientId] } : {}),
        summary: 'P0 report payload',
      })
      if (repRes.ok) {
        await new Promise((r) => setTimeout(r, 300))
        const inbox = await owner.messaging.query('inbox', { scopeId: sharedScopeId })
        const items = inbox.ok && Array.isArray(inbox.value?.items) ? inbox.value.items : []
        reportDeliveredToInbox = items.some((m) => JSON.stringify(m).includes('P0 report payload'))
        detail = `submitReport=ok, ownerInboxCount=${items.length}`
      } else {
        detail = `submitReport=${repRes.error.code}: ${repRes.error.message}`
      }
    } else {
      detail = `createTask=${taskRes.error.code}: ${taskRes.error.message}`
    }
    assertions.push({
      id: 'task-report-delivered',
      name: 'task report delivered',
      passed: reportDeliveredToInbox,
      missingP0Fix: reportDeliveredToInbox
        ? null
        : 'PI-01 (L3 coordination): deliverTaskReport and issueTaskGrant have no native ctx.inject default in coordination and silently drop reports/grants',
      observed: { reportDeliveredToInbox, detail },
    })
  } catch (err) {
    assertions.push({
      id: 'task-report-delivered',
      name: 'task report delivered',
      passed: false,
      missingP0Fix:
        'PI-01 (L3 coordination): deliverTaskReport and issueTaskGrant have no native ctx.inject default in coordination and silently drop reports/grants',
      observed: { error: err instanceof Error ? err.message : String(err) },
    })
  }

  // ---------------------------------------------------------------------------
  // 4. requestDecision works (PI-01: coordination verifyNativeRequest via ctx.inject)
  // ---------------------------------------------------------------------------
  try {
    if (!owner?.coordination) {
      throw new Error(`coordination view unavailable (${authError ?? 'no view'})`)
    }
    const providerInstanceId = 'dsh:local'
    const nativeId = 'p0-session-1'
    const canonicalSessionId = `sess_v1_${Buffer.from(`${providerInstanceId.length}:${providerInstanceId}:${nativeId}`, 'utf8').toString('base64url')}`
    const decRes = await owner.coordination.command('requestDecision', {
      requestId: 'p0-dec-req-1',
      target: {
        id: canonicalSessionId,
        providerInstanceId,
        nativeId,
      },
      nativeRequestId: 'native-req-p0-1',
      sessionGeneration: 1,
      actionDigest: `sha256:${'a'.repeat(64)}`,
      scopeId: sharedScopeId ?? 'scope:default',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })
    // In current bundle-as-shipped, verifyNativeRequest is missing -> returns UNAVAILABLE.
    // Once wired via ctx.inject, valid input reaches the real verifier and returns ok:true
    // (or NOT_FOUND for a synthetic nativeRequestId), never UNAVAILABLE or INVALID.
    const unavailable = !decRes.ok && decRes.error.code === 'UNAVAILABLE'
    const worked = decRes.ok === true || (!decRes.ok && decRes.error.code === 'NOT_FOUND')
    assertions.push({
      id: 'request-decision-works',
      name: 'requestDecision works',
      passed: worked,
      missingP0Fix: worked
        ? null
        : 'PI-01 (L3 coordination): verifyNativeRequest has no native ctx.inject default in coordination, so requestDecision always returns UNAVAILABLE',
      observed: {
        ok: decRes.ok,
        errorCode: decRes.ok ? null : decRes.error.code,
        errorMessage: decRes.ok ? null : decRes.error.message,
        unavailable,
      },
    })
  } catch (err) {
    assertions.push({
      id: 'request-decision-works',
      name: 'requestDecision works',
      passed: false,
      missingP0Fix:
        'PI-01 (L3 coordination): verifyNativeRequest has no native ctx.inject default in coordination, so requestDecision always returns UNAVAILABLE',
      observed: { error: err instanceof Error ? err.message : String(err) },
    })
  }

  // ---------------------------------------------------------------------------
  // 5. conductor wake (PI-01: conductor serializable bindings via AccessServiceV1)
  // ---------------------------------------------------------------------------
  try {
    const conductorSvc = ctx.get('conductableConductorV1')
    const bindingCount =
      conductorSvc && typeof conductorSvc.listBindings === 'function'
        ? (await conductorSvc.listBindings()).length
        : 0
    const conductorReady = Boolean(conductorSvc) && bindingCount > 0
    assertions.push({
      id: 'conductor-wake',
      name: 'conductor wake',
      passed: conductorReady,
      missingP0Fix: conductorReady
        ? null
        : 'PI-01 (L1 conductor): conductor accepts only live JS BoundClient bindings in config, so a serializable bundle install has zero bindings and never wakes',
      observed: {
        conductorServiceMounted: Boolean(conductorSvc),
        bindingCount,
      },
    })
  } catch (err) {
    assertions.push({
      id: 'conductor-wake',
      name: 'conductor wake',
      passed: false,
      missingP0Fix:
        'PI-01 (L1 conductor): conductor accepts only live JS BoundClient bindings in config, so a serializable bundle install has zero bindings and never wakes',
      observed: { error: err instanceof Error ? err.message : String(err) },
    })
  }

  // ---------------------------------------------------------------------------
  // 7. UI reachable (PI-01 / PI-02: ui mounted via AccessServiceV1, no JS callbacks)
  // ---------------------------------------------------------------------------
  try {
    const uiSvc = ctx.get('conductableUiV1')
    let reachable = false
    let uiDetail = 'conductableUiV1 not mounted'
    if (uiSvc && typeof uiSvc.handshake === 'function') {
      const hs = await uiSvc.handshake(null)
      // Mounted UI surface responds with structured ResultV1 (FORBIDDEN/UNAUTHENTICATED for null token, not undefined/no-op)
      reachable = hs !== null && typeof hs === 'object' && typeof hs.ok === 'boolean'
      uiDetail = `handshake responded ok=${String(hs?.ok)} code=${String(hs?.ok ? 'OK' : hs?.error?.code)}`
    }
    assertions.push({
      id: 'ui-reachable',
      name: 'UI reachable',
      passed: reachable,
      missingP0Fix: reachable
        ? null
        : 'PI-01 / PI-02 (L8/L4 ui): @conductable/ui is a no-op without injected JS remoteSurface config and is not wired to AccessServiceV1/BoundClient',
      observed: {
        uiServiceMounted: Boolean(uiSvc),
        uiDetail,
      },
    })
  } catch (err) {
    assertions.push({
      id: 'ui-reachable',
      name: 'UI reachable',
      passed: false,
      missingP0Fix:
        'PI-01 / PI-02 (L8/L4 ui): @conductable/ui is a no-op without injected JS remoteSurface config and is not wired to AccessServiceV1/BoundClient',
      observed: { error: err instanceof Error ? err.message : String(err) },
    })
  }

  writeReport(reportPath, {
    startedAt,
    completedAt: new Date().toISOString(),
    mountedServices,
    ownerAuthenticated: Boolean(owner),
    authError,
    assertions,
  })
}

export function apply(ctx) {
  const reportPath = process.env.CONDUCTABLE_BUNDLE_REPORT_PATH
  if (!reportPath) return
  void runScenario(ctx, reportPath).catch((err) => {
    writeReport(reportPath, {
      fatalError: err instanceof Error ? err.message : String(err),
      assertions: [],
    })
  })
}
