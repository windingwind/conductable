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

/**
 * Exact Conductable tool names declared in `packages/agent-tools/src/domain/tool-schemas.ts`.
 * Every required tool must be present on a live session (partial subsets fail).
 */
export const REQUIRED_CONDUCTABLE_TOOLS = [
  'conductable_send',
  'conductable_reply',
  'conductable_ack',
  'conductable_inbox',
  'conductable_decision_get',
  'conductable_decision_explain_route',
  'conductable_decision_respond',
  'conductable_decision_escalate',
  'conductable_session_get',
  'conductable_session_history',
]

export const CHANNEL_INBOUND_TAG = 'p0-edge-inbound-tag-1'

function writeReport(reportPath, payload) {
  writeFileSync(reportPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

/** Bounded condition wait (replaces fixed sleeps). */
export async function waitUntil(predicate, timeoutMs = 4_000, pollMs = 50) {
  const deadline = Date.now() + timeoutMs
  let lastValue = undefined
  while (Date.now() < deadline) {
    lastValue = await predicate()
    if (lastValue) return lastValue
    await new Promise((r) => setTimeout(r, pollMs))
  }
  return lastValue
}

async function waitForService(ctx, key, timeoutMs = 6_000) {
  return await waitUntil(() => ctx.get(key), timeoutMs, 100)
}

function makeCanonicalSessionId(providerInstanceId, nativeId) {
  return `sess_v1_${Buffer.from(`${providerInstanceId.length}:${providerInstanceId}:${nativeId}`, 'utf8').toString('base64url')}`
}

async function collectToolNames(ctx, liveSessionId) {
  const found = new Set()
  const toolReg = ctx.get('toolRegistry') ?? ctx.get('tools')
  if (toolReg) {
    if (typeof toolReg.list === 'function') {
      const listed = await toolReg.list(liveSessionId ? { sessionId: liveSessionId } : undefined)
      if (Array.isArray(listed)) {
        for (const t of listed) {
          const toolName = typeof t === 'string' ? t : t?.name
          if (typeof toolName === 'string') found.add(toolName)
        }
      }
    } else if (typeof toolReg.getNames === 'function') {
      for (const n of toolReg.getNames()) {
        if (typeof n === 'string') found.add(n)
      }
    }
  }
  return { toolRegistryPresent: Boolean(toolReg), registeredToolNames: [...found] }
}

/**
 * Evaluates all in-host bundle-as-shipped assertions against `ctx`.
 * Exported so deterministic negative-control unit tests execute the exact same logic.
 */
export async function evaluateObserverAssertions(ctx, options = {}) {
  const startedAt = new Date().toISOString()
  const serviceWaitMs = options.serviceWaitMs ?? 10_000
  const conditionWaitMs = options.conditionWaitMs ?? 2_000
  const pollMs = options.pollMs ?? 50
  const assertions = []

  const access = await waitForService(ctx, 'conductableAccessV1', serviceWaitMs)
  const mountedServices = [
    'conductableAccessV1',
    'conductableSessionV1',
    'conductableOrganizationV1',
    'conductableMessagingV1',
    'conductableCoordinationV1',
    'conductableConductorV1',
    'conductableUiV1',
  ].filter((k) => ctx.get(k) !== undefined)

  let owner = null
  let ownerSecret = null
  let authError = null
  if (access) {
    try {
      ownerSecret = access.getOwnerSecret()
      const auth = await access.authenticate({
        kind: 'localOwner',
        secret: ownerSecret,
      })
      if (auth.ok) owner = auth.value
      else authError = `${auth.error.code}: ${auth.error.message}`
    } catch (err) {
      authError = err instanceof Error ? err.message : String(err)
    }
  } else {
    authError = 'conductableAccessV1 not mounted'
  }

  // Create a real live DSH session so assertions 1, 2, and 4 operate on a genuine session.
  let liveSessionRef = null
  let liveSessionError = null
  if (owner?.session) {
    try {
      const capsReady = await waitUntil(async () => {
        const res = await owner.session.query('capabilities', { providerInstanceId: 'dsh:local' })
        return res.ok ? res.value : null
      }, Math.min(serviceWaitMs, 6_000), pollMs)
      if (capsReady) {
        const created = await owner.session.command('create', {
          providerInstanceId: 'dsh:local',
          requestId: 'p0-live-session-create',
        })
        if (created.ok) {
          const got = await owner.session.query('get', { sessionId: created.value.sessionId })
          if (got.ok && got.value?.ref) {
            liveSessionRef = got.value.ref
          } else {
            liveSessionRef = {
              id: created.value.sessionId,
              providerInstanceId: 'dsh:local',
              nativeId: created.value.sessionId,
            }
          }
        } else {
          liveSessionError = `session.create=${created.error.code}: ${created.error.message}`
        }
      } else {
        liveSessionError = 'dsh:local provider capabilities unavailable'
      }
    } catch (err) {
      liveSessionError = err instanceof Error ? err.message : String(err)
    }
  }

  // ---------------------------------------------------------------------------
  // 1. session tools present (PI-01: agent-tools default wiring via ctx.inject)
  // ---------------------------------------------------------------------------
  try {
    const { toolRegistryPresent, registeredToolNames } = await collectToolNames(
      ctx,
      liveSessionRef?.id ?? null,
    )
    const foundConductableTools = registeredToolNames.filter((n) => n.startsWith('conductable_'))
    const missingRequiredTools = REQUIRED_CONDUCTABLE_TOOLS.filter(
      (toolName) => !foundConductableTools.includes(toolName),
    )
    const allRequiredToolsPresent =
      Boolean(liveSessionRef) && missingRequiredTools.length === 0
    assertions.push({
      id: 'session-tools-present',
      name: 'session tools present',
      passed: allRequiredToolsPresent,
      missingP0Fix: allRequiredToolsPresent
        ? null
        : 'PI-01 (L2 agent-tools): agent-tools has no default getAuthority / bindExecutionEndpoint / getSessionClient via ctx.inject, so live sessions lack the required Conductable tool set',
      observed: {
        mountedServices,
        liveSessionCreated: Boolean(liveSessionRef),
        liveSessionError,
        foundConductableTools,
        missingRequiredTools,
        toolRegistryPresent,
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

  // Set up a shared scope and agent participant via valid api-v1 organization commands.
  let sharedScopeId = null
  let receiverParticipantId = null
  const ownerParticipantId = owner?.principal?.participantId ?? null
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
    if (!liveSessionRef) {
      throw new Error(`live receiver session unavailable (${liveSessionError ?? 'not created'})`)
    }
    let deliveryState = 'not-attempted'
    let sendError = null
    // Bind the REAL live session endpoint (never a fabricated session ref).
    const receiverEndpointRef = `${liveSessionRef.providerInstanceId}:${liveSessionRef.nativeId}`
    const bind2 = await owner.organization.command('bindEndpoint', {
      requestId: 'p0-msg-bind2',
      participantId: receiverParticipantId,
      endpointRef: receiverEndpointRef,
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
        const finalState = await waitUntil(async () => {
          const status = await owner.messaging.query('delivery', {
            deliveryId: sent.value.deliveryId,
          })
          if (!status.ok) return null
          deliveryState = String(status.value?.state ?? 'unknown')
          return deliveryState === 'delivered' || deliveryState === 'processed' ? deliveryState : null
        }, conditionWaitMs, pollMs)
        if (finalState) deliveryState = finalState
      } else {
        sendError = `${sent.error.code}: ${sent.error.message}`
      }
    } else {
      sendError = `bindEndpoint:${bind2.error.code}: ${bind2.error.message}`
    }
    const delivered = deliveryState === 'delivered' || deliveryState === 'processed'
    assertions.push({
      id: 'agent-message-delivery',
      name: 'agent message delivery',
      passed: delivered,
      missingP0Fix: delivered
        ? null
        : 'PI-01 (L2 agent-tools / L5 messaging): no default agent execution endpoint transport wired in the shipped bundle',
      observed: { receiverEndpointRef, deliveryState, sendError },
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
        let lastInboxCount = 0
        const found = await waitUntil(async () => {
          const inbox = await owner.messaging.query('inbox', { scopeId: sharedScopeId })
          const items = inbox.ok && Array.isArray(inbox.value?.items) ? inbox.value.items : []
          lastInboxCount = items.length
          return items.some((m) => JSON.stringify(m).includes('P0 report payload'))
        }, conditionWaitMs, pollMs)
        reportDeliveredToInbox = found === true
        detail = `submitReport=ok, ownerInboxCount=${lastInboxCount}`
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
  let createdDecisionId = null
  try {
    if (!owner?.coordination) {
      throw new Error(`coordination view unavailable (${authError ?? 'no view'})`)
    }
    // Check for a real pending native request on the live session.
    let pendingNativeReq = null
    if (owner?.session && liveSessionRef) {
      const obs = await owner.session.query('get', { sessionId: liveSessionRef.id })
      if (obs.ok && Array.isArray(obs.value?.pendingRequests) && obs.value.pendingRequests.length > 0) {
        pendingNativeReq = obs.value.pendingRequests[0]
      }
    }

    // (a) Real pending request MUST succeed with matching target, nativeRequestId, actionDigest, generation.
    let realDecisionCreated = false
    let realDecisionMatched = false
    let realDecisionErrorCode = null
    let realDecisionErrorMessage = null
    if (pendingNativeReq && liveSessionRef) {
      const reqDigest = pendingNativeReq.actionDigest ?? `sha256:${'b'.repeat(64)}`
      const reqGen = pendingNativeReq.sessionGeneration ?? 1
      const realRes = await owner.coordination.command('requestDecision', {
        requestId: 'p0-dec-req-real',
        target: liveSessionRef,
        nativeRequestId: pendingNativeReq.nativeRequestId,
        sessionGeneration: reqGen,
        actionDigest: reqDigest,
        scopeId: sharedScopeId ?? 'scope:default',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      })
      if (realRes.ok && realRes.value?.decision) {
        realDecisionCreated = true
        const d = realRes.value.decision
        createdDecisionId = d.id ?? null
        realDecisionMatched =
          d.target?.id === liveSessionRef.id &&
          d.nativeRequestId === pendingNativeReq.nativeRequestId &&
          d.actionDigest === reqDigest &&
          d.sessionGeneration === reqGen
      } else if (!realRes.ok) {
        realDecisionErrorCode = realRes.error.code
        realDecisionErrorMessage = realRes.error.message
      }
    }

    // (b) Separate synthetic-request rejection control: fabricated request MUST be rejected with NOT_FOUND
    // (never ok: true, never UNAVAILABLE).
    const synthPid = 'dsh:local'
    const synthNid = 'p0-fabricated-nonexistent-session'
    const synthRes = await owner.coordination.command('requestDecision', {
      requestId: 'p0-dec-req-synthetic-control',
      target: {
        id: makeCanonicalSessionId(synthPid, synthNid),
        providerInstanceId: synthPid,
        nativeId: synthNid,
      },
      nativeRequestId: 'native-req-p0-fabricated',
      sessionGeneration: 1,
      actionDigest: `sha256:${'a'.repeat(64)}`,
      scopeId: sharedScopeId ?? 'scope:default',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })
    const syntheticRejectedAsNotFound = !synthRes.ok && synthRes.error.code === 'NOT_FOUND'
    const verifierUnavailable = !synthRes.ok && synthRes.error.code === 'UNAVAILABLE'

    // MUST pass BOTH: real pending request created with exact identity/digest/generation AND synthetic rejected.
    const worked = realDecisionCreated && realDecisionMatched && syntheticRejectedAsNotFound
    assertions.push({
      id: 'request-decision-works',
      name: 'requestDecision works',
      passed: worked,
      missingP0Fix: worked
        ? null
        : verifierUnavailable
          ? 'PI-01 (L3 coordination): verifyNativeRequest has no native ctx.inject default in coordination, so requestDecision always returns UNAVAILABLE'
          : 'PI-01 (L3 coordination): requestDecision did not create a verified Decision from a real pending native request with matching identity/digest/generation while rejecting a fabricated request',
      observed: {
        pendingNativeRequestObserved: Boolean(pendingNativeReq),
        realDecisionCreated,
        realDecisionMatched,
        realDecisionErrorCode,
        realDecisionErrorMessage,
        syntheticControlCode: synthRes.ok ? 'OK' : synthRes.error.code,
        syntheticControlMessage: synthRes.ok ? null : synthRes.error.message,
        syntheticRejectedAsNotFound,
        verifierUnavailable,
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
  // 5. conductor wake (PI-01: conductor serializable bindings + correlated wake)
  // ---------------------------------------------------------------------------
  try {
    const conductorSvc = ctx.get('conductableConductorV1')
    const bindings =
      conductorSvc && typeof conductorSvc.listBindings === 'function'
        ? await conductorSvc.listBindings()
        : []
    const bindingCount = Array.isArray(bindings) ? bindings.length : 0

    // Never count bindings alone as a wake: require an observed wake correlated to a routed Decision
    // or delivery within a bounded deadline.
    let correlatedWakeObserved = false
    let correlatedWakeId = null
    if (conductorSvc && bindingCount > 0 && typeof conductorSvc.listWakes === 'function') {
      const targetCorrelation = createdDecisionId ?? 'p0-dec-req-real'
      const wake = await waitUntil(async () => {
        const wakes = await conductorSvc.listWakes()
        if (!Array.isArray(wakes)) return null
        return (
          wakes.find(
            (w) =>
              w &&
              ((createdDecisionId && w.decisionId === createdDecisionId) ||
                w.correlationId === targetCorrelation),
          ) ?? null
        )
      }, conditionWaitMs, pollMs)
      if (wake) {
        correlatedWakeObserved = true
        correlatedWakeId = wake.id ?? wake.decisionId ?? wake.correlationId ?? 'observed'
      }
    }

    const conductorWoke = Boolean(conductorSvc) && bindingCount > 0 && correlatedWakeObserved
    assertions.push({
      id: 'conductor-wake',
      name: 'conductor wake',
      passed: conductorWoke,
      missingP0Fix: conductorWoke
        ? null
        : 'PI-01 (L1 conductor): conductor accepts only live JS BoundClient bindings in config (or produced no correlated wake for a routed Decision), so a serializable bundle install never wakes',
      observed: {
        conductorServiceMounted: Boolean(conductorSvc),
        bindingCount,
        correlatedWakeObserved,
        correlatedWakeId,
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
  // 7. UI reachable (PI-01 / PI-02: ui mounted via AccessServiceV1, unauth refusal + auth query)
  // ---------------------------------------------------------------------------
  try {
    const uiSvc = ctx.get('conductableUiV1')
    let unauthRefusedCorrectly = false
    let authHandshakeSucceeded = false
    let authProjectionSucceeded = false
    let unauthCode = null
    let authHandshakeCode = null
    let authProjectionCode = null

    if (uiSvc && typeof uiSvc.handshake === 'function') {
      // (a) Unauthenticated request MUST be refused with FORBIDDEN or UNAUTHENTICATED (never ok, never UNAVAILABLE).
      const unauthHs = await uiSvc.handshake(null)
      unauthCode = unauthHs?.ok ? 'OK' : String(unauthHs?.error?.code ?? 'UNKNOWN')
      unauthRefusedCorrectly =
        unauthHs !== null &&
        typeof unauthHs === 'object' &&
        unauthHs.ok === false &&
        (unauthHs.error?.code === 'FORBIDDEN' || unauthHs.error?.code === 'UNAUTHENTICATED')

      // (b) Authorized handshake + read-only projection query MUST succeed with structured data.
      if (ownerSecret) {
        const authHs = await uiSvc.handshake(ownerSecret)
        authHandshakeCode = authHs?.ok ? 'OK' : String(authHs?.error?.code ?? 'UNKNOWN')
        authHandshakeSucceeded =
          authHs !== null &&
          typeof authHs === 'object' &&
          authHs.ok === true &&
          typeof authHs.value?.apiVersion === 'string' &&
          typeof authHs.value?.principalId === 'string'

        if (typeof uiSvc.query === 'function') {
          const proj = await uiSvc.query('/ui/projection', ownerSecret)
          authProjectionCode = proj?.ok ? 'OK' : String(proj?.error?.code ?? 'UNKNOWN')
          authProjectionSucceeded =
            proj !== null &&
            typeof proj === 'object' &&
            proj.ok === true &&
            Array.isArray(proj.value?.sessions)
        }
      }
    }

    const reachable = unauthRefusedCorrectly && authHandshakeSucceeded && authProjectionSucceeded
    assertions.push({
      id: 'ui-reachable',
      name: 'UI reachable',
      passed: reachable,
      missingP0Fix: reachable
        ? null
        : 'PI-01 / PI-02 (L8/L4 ui): @conductable/ui is a no-op without injected JS remoteSurface config and is not wired to AccessServiceV1/BoundClient',
      observed: {
        uiServiceMounted: Boolean(uiSvc),
        unauthRefusedCorrectly,
        unauthCode,
        authHandshakeSucceeded,
        authHandshakeCode,
        authProjectionSucceeded,
        authProjectionCode,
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

  // Also observe whether the tagged channel-inbound update reached Conductable's owner inbox.
  let channelTaggedMessageDelivered = false
  if (owner?.messaging) {
    try {
      const inbox = await owner.messaging.query('inbox', {})
      const items = inbox.ok && Array.isArray(inbox.value?.items) ? inbox.value.items : []
      channelTaggedMessageDelivered = items.some((m) => JSON.stringify(m).includes(CHANNEL_INBOUND_TAG))
    } catch {
      // Non-fatal: channel-inbound assertion checks both inbox delivery and edge refusal.
    }
  }

  return {
    startedAt,
    completedAt: new Date().toISOString(),
    mountedServices,
    ownerAuthenticated: Boolean(owner),
    authError,
    channelTaggedMessageDelivered,
    assertions,
  }
}

export function apply(ctx) {
  const reportPath = process.env.CONDUCTABLE_BUNDLE_REPORT_PATH
  if (!reportPath) return
  void evaluateObserverAssertions(ctx)
    .then((report) => writeReport(reportPath, report))
    .catch((err) => {
      writeReport(reportPath, {
        fatalError: err instanceof Error ? err.message : String(err),
        assertions: [],
      })
    })
}
