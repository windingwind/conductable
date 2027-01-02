/**
 * Deterministic negative-control and positive-control tests for the D326 P0
 * bundle-as-shipped acceptance assertions (Codex4 PR #263 review controls).
 *
 * Ensures no inert stub, partial tool list, UNAVAILABLE-only UI, NOT_FOUND-only
 * decision verifier, or polling-only channel adapter can ever produce a false PASS.
 */
import { describe, expect, it } from 'vitest'
import {
  evaluateObserverAssertions,
  REQUIRED_CONDUCTABLE_TOOLS,
} from '../host/ui/bundle-as-shipped-observer.mjs'
import {
  CHANNEL_INBOUND_CHAT_ID,
  evaluateChannelInboundAssertion,
} from '../host/ui/bundle-as-shipped-scenario.js'

interface FakeServicesOptions {
  readonly tools?: readonly string[]
  readonly liveSessionPendingRequests?: readonly Record<string, unknown>[]
  readonly requestDecision?: (input: Record<string, unknown>) => Record<string, unknown>
  readonly conductor?: Record<string, unknown> | undefined
  readonly ui?: Record<string, unknown> | undefined
  readonly deliveryState?: string
  readonly reportDelivered?: boolean
}

function makeFakeContext(opts: FakeServicesOptions = {}) {
  const liveSessionId = 'sess_v1_live_control_session'
  const liveRef = {
    id: liveSessionId,
    providerInstanceId: 'dsh:local',
    nativeId: 'live-native-1',
  }
  const ownerClient = {
    principal: { participantId: 'part-owner' },
    session: {
      query: async (op: string) => {
        if (op === 'capabilities') return { ok: true, value: { providerInstanceId: 'dsh:local' } }
        if (op === 'get') {
          return {
            ok: true,
            value: {
              ref: liveRef,
              pendingRequests: opts.liveSessionPendingRequests ?? [],
            },
          }
        }
        return { ok: false, error: { code: 'NOT_FOUND', message: 'unknown' } }
      },
      command: async (op: string) => {
        if (op === 'create') return { ok: true, value: { sessionId: liveSessionId } }
        return { ok: false, error: { code: 'UNSUPPORTED', message: 'unsupported' } }
      },
    },
    organization: {
      command: async (op: string) => {
        if (op === 'commit') {
          return { ok: true, value: { createdIds: { scope: 'scope-1', receiver: 'part-receiver' } } }
        }
        if (op === 'bindEndpoint') return { ok: true, value: { bindingId: 'bind-1' } }
        return { ok: false, error: { code: 'UNSUPPORTED', message: 'unsupported' } }
      },
    },
    messaging: {
      command: async (op: string) => {
        if (op === 'send') return { ok: true, value: { deliveryId: 'del-1' } }
        return { ok: false, error: { code: 'UNSUPPORTED', message: 'unsupported' } }
      },
      query: async (op: string) => {
        if (op === 'delivery') {
          return { ok: true, value: { state: opts.deliveryState ?? 'accepted' } }
        }
        if (op === 'inbox') {
          return {
            ok: true,
            value: {
              items: opts.reportDelivered ? [{ content: [{ kind: 'text', text: 'P0 report payload' }] }] : [],
            },
          }
        }
        return { ok: false, error: { code: 'NOT_FOUND', message: 'unknown' } }
      },
    },
    coordination: {
      command: async (op: string, input: Record<string, unknown>) => {
        if (op === 'createTask') return { ok: true, value: { data: { id: 'task-1' } } }
        if (op === 'submitReport') return { ok: true, value: { data: { id: 'rep-1' } } }
        if (op === 'requestDecision') {
          if (opts.requestDecision) return opts.requestDecision(input)
          return { ok: false, error: { code: 'UNAVAILABLE', message: 'not configured' } }
        }
        return { ok: false, error: { code: 'UNSUPPORTED', message: 'unsupported' } }
      },
    },
  }

  const services = new Map<string, unknown>([
    [
      'conductableAccessV1',
      {
        getOwnerSecret: () => 'owner-secret-token',
        authenticate: async () => ({ ok: true, value: ownerClient }),
      },
    ],
    [
      'toolRegistry',
      {
        list: async () => (opts.tools ?? []).map((name) => ({ name })),
      },
    ],
    ['conductableConductorV1', opts.conductor],
    ['conductableUiV1', opts.ui],
  ])

  return {
    get: (key: string) => services.get(key),
  }
}

describe('D326 P0 bundle-as-shipped negative and positive controls', () => {
  it('Control 1 (Major 1): rejects NOT_FOUND-only and always-ok requestDecision stubs; passes only when real pending request succeeds and synthetic fails NOT_FOUND', async () => {
    const pendingReq = {
      nativeRequestId: 'nr-live-1',
      actionDigest: `sha256:${'b'.repeat(64)}`,
      sessionGeneration: 2,
    }

    // Negative control A: stub always returns NOT_FOUND -> MUST FAIL.
    const notFoundCtx = makeFakeContext({
      liveSessionPendingRequests: [pendingReq],
      requestDecision: () => ({ ok: false, error: { code: 'NOT_FOUND', message: 'always not found' } }),
    })
    const notFoundReport = await evaluateObserverAssertions(notFoundCtx, {
      serviceWaitMs: 50,
      conditionWaitMs: 100,
      pollMs: 10,
    })
    const notFoundAssert = notFoundReport.assertions.find((a) => a.id === 'request-decision-works')
    expect(notFoundAssert?.passed).toBe(false)

    // Negative control B: stub always returns ok:true (never rejects fabricated request) -> MUST FAIL.
    const alwaysOkCtx = makeFakeContext({
      liveSessionPendingRequests: [pendingReq],
      requestDecision: (input) => ({
        ok: true,
        value: {
          decision: {
            id: 'dec-fake',
            target: input['target'],
            nativeRequestId: input['nativeRequestId'],
            actionDigest: input['actionDigest'],
            sessionGeneration: input['sessionGeneration'],
          },
        },
      }),
    })
    const alwaysOkReport = await evaluateObserverAssertions(alwaysOkCtx, {
      serviceWaitMs: 50,
      conditionWaitMs: 100,
      pollMs: 10,
    })
    const alwaysOkAssert = alwaysOkReport.assertions.find((a) => a.id === 'request-decision-works')
    expect(alwaysOkAssert?.passed).toBe(false)

    // Positive control: real pending request creates matching Decision AND fabricated request fails NOT_FOUND -> PASS.
    const realCtx = makeFakeContext({
      liveSessionPendingRequests: [pendingReq],
      requestDecision: (input) => {
        if (input['nativeRequestId'] === pendingReq.nativeRequestId) {
          return {
            ok: true,
            value: {
              decision: {
                id: 'dec-real-1',
                target: input['target'],
                nativeRequestId: input['nativeRequestId'],
                actionDigest: input['actionDigest'],
                sessionGeneration: input['sessionGeneration'],
              },
            },
          }
        }
        return { ok: false, error: { code: 'NOT_FOUND', message: 'native request not found' } }
      },
    })
    const realReport = await evaluateObserverAssertions(realCtx, {
      serviceWaitMs: 50,
      conditionWaitMs: 100,
      pollMs: 10,
    })
    const realAssert = realReport.assertions.find((a) => a.id === 'request-decision-works')
    expect(realAssert?.passed).toBe(true)
  })

  it('Control 2 (Major 2): rejects inert conductor binding [{}] with no wake; passes only on correlated wake', async () => {
    const inertCtx = makeFakeContext({
      conductor: {
        listBindings: async () => [{}],
        listWakes: async () => [],
      },
    })
    const inertReport = await evaluateObserverAssertions(inertCtx, {
      serviceWaitMs: 50,
      conditionWaitMs: 100,
      pollMs: 10,
    })
    const inertAssert = inertReport.assertions.find((a) => a.id === 'conductor-wake')
    expect(inertAssert?.passed).toBe(false)

    const wakingCtx = makeFakeContext({
      liveSessionPendingRequests: [
        { nativeRequestId: 'nr-1', actionDigest: `sha256:${'c'.repeat(64)}`, sessionGeneration: 1 },
      ],
      requestDecision: (input) =>
        input['nativeRequestId'] === 'nr-1'
          ? {
              ok: true,
              value: {
                decision: {
                  id: 'dec-wake-1',
                  target: input['target'],
                  nativeRequestId: input['nativeRequestId'],
                  actionDigest: input['actionDigest'],
                  sessionGeneration: input['sessionGeneration'],
                },
              },
            }
          : { ok: false, error: { code: 'NOT_FOUND', message: 'not found' } },
      conductor: {
        listBindings: async () => [{ participantId: 'part-conductor' }],
        listWakes: async () => [{ id: 'wake-1', decisionId: 'dec-wake-1' }],
      },
    })
    const wakingReport = await evaluateObserverAssertions(wakingCtx, {
      serviceWaitMs: 50,
      conditionWaitMs: 100,
      pollMs: 10,
    })
    const wakingAssert = wakingReport.assertions.find((a) => a.id === 'conductor-wake')
    expect(wakingAssert?.passed).toBe(true)
  })

  it('Control 3 (Major 3): rejects UNAVAILABLE-only UI; passes only on unauthenticated refusal + authorized handshake & projection', async () => {
    const unavailCtx = makeFakeContext({
      ui: {
        handshake: async () => ({ ok: false, error: { code: 'UNAVAILABLE', message: 'down' } }),
      },
    })
    const unavailReport = await evaluateObserverAssertions(unavailCtx, {
      serviceWaitMs: 50,
      conditionWaitMs: 100,
      pollMs: 10,
    })
    expect(unavailReport.assertions.find((a) => a.id === 'ui-reachable')?.passed).toBe(false)

    const validUiCtx = makeFakeContext({
      ui: {
        handshake: async (token: string | null) =>
          token === 'owner-secret-token'
            ? { ok: true, value: { apiVersion: '1.0.0', supportedRange: '^1.0.0', principalId: 'owner', mode: 'personal' } }
            : { ok: false, error: { code: 'FORBIDDEN', message: 'forbidden' } },
        query: async (path: string, token: string | null) =>
          path === '/ui/projection' && token === 'owner-secret-token'
            ? { ok: true, value: { sessions: [], organization: {}, decisions: [] } }
            : { ok: false, error: { code: 'FORBIDDEN', message: 'forbidden' } },
      },
    })
    const validUiReport = await evaluateObserverAssertions(validUiCtx, {
      serviceWaitMs: 50,
      conditionWaitMs: 100,
      pollMs: 10,
    })
    expect(validUiReport.assertions.find((a) => a.id === 'ui-reachable')?.passed).toBe(true)
  })

  it('Control 4 (Major 4): rejects polling-only channel adapter; passes on unbound-user refusal or tagged delivery', () => {
    const pollingOnly = evaluateChannelInboundAssertion({
      getUpdatesPollCount: 2,
      edgeRequests: ['/bot/getUpdates'],
      edgeReplies: [],
      channelTaggedMessageDelivered: false,
    })
    expect(pollingOnly.passed).toBe(false)
    expect(pollingOnly.missingP0Fix).toContain('PI-01')

    const withRefusal = evaluateChannelInboundAssertion({
      getUpdatesPollCount: 1,
      edgeRequests: ['/bot/getUpdates', '/bot/sendMessage'],
      edgeReplies: [
        {
          url: '/bot/sendMessage',
          chatId: CHANNEL_INBOUND_CHAT_ID,
          text: 'Your Telegram account is unbound; please link your account.',
        },
      ],
      channelTaggedMessageDelivered: false,
    })
    expect(withRefusal.passed).toBe(true)

    const withTaggedDelivery = evaluateChannelInboundAssertion({
      getUpdatesPollCount: 1,
      edgeRequests: ['/bot/getUpdates'],
      edgeReplies: [],
      channelTaggedMessageDelivered: true,
    })
    expect(withTaggedDelivery.passed).toBe(true)
  })

  it('Control 5 (Major 5): rejects partial Conductable tool list (conductable_session_get alone); passes only when all 10 required tools are present on a live session', async () => {
    const partialCtx = makeFakeContext({
      tools: ['conductable_session_get'],
    })
    const partialReport = await evaluateObserverAssertions(partialCtx, {
      serviceWaitMs: 50,
      conditionWaitMs: 100,
      pollMs: 10,
    })
    expect(partialReport.assertions.find((a) => a.id === 'session-tools-present')?.passed).toBe(false)

    const fullCtx = makeFakeContext({
      tools: [...REQUIRED_CONDUCTABLE_TOOLS],
      deliveryState: 'delivered',
      reportDelivered: true,
    })
    const fullReport = await evaluateObserverAssertions(fullCtx, {
      serviceWaitMs: 50,
      conditionWaitMs: 100,
      pollMs: 10,
    })
    expect(fullReport.assertions.find((a) => a.id === 'session-tools-present')?.passed).toBe(true)
    expect(fullReport.assertions.find((a) => a.id === 'agent-message-delivery')?.passed).toBe(true)
    expect(fullReport.assertions.find((a) => a.id === 'task-report-delivered')?.passed).toBe(true)
  })
})
