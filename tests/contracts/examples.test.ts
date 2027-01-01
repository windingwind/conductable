/**
 * Contract tests for Wave-2 third-party extension examples (`examples/provider`, `examples/policy`,
 * `examples/custom-client`; R06, R07, EXT-01, EXT-02, COMP-03, ADR-0009).
 */
import { describe, expect, it } from 'vitest'
import {
  asRequestId,
  conductableError,
  fail,
  ok,
  satisfiesApiRange,
  type ConductableErrorV1,
  type Disposer,
} from '../../packages/api-v1/src/common/index.js'
import type { ProviderRegistrationV1, RuntimeEventV1, SessionRegistryV1 } from '../../packages/api-v1/src/session/index.js'
import {
  apply as applyExampleProvider,
  buildExampleProviderRegistration,
  EXAMPLE_PROVIDER_API_RANGE,
  ExampleRuntimeProvider,
} from '../../examples/provider/src/index.js'
import {
  assertPolicyApiCompatibility,
  createExamplePolicyHook,
} from '../../examples/policy/src/index.js'
import {
  ExampleCustomClient,
  type RemoteSurfaceTransportV1,
} from '../../examples/custom-client/src/index.js'

/** Minimal contract-compliant `SessionRegistryV1` harness enforcing `apiRange` and duplicate checks. */
function createContractRegistry(apiVersion = '1.0.0'): {
  registry: SessionRegistryV1
  active: Map<string, ProviderRegistrationV1>
} {
  const active = new Map<string, ProviderRegistrationV1>()
  const registry: SessionRegistryV1 = {
    apiVersion,
    register(kind: 'provider' | 'toolAttachmentResolver', spec: unknown): Disposer {
      if (kind !== 'provider') return () => {}
      const reg = spec as ProviderRegistrationV1
      if (!satisfiesApiRange(apiVersion, reg.apiRange)) {
        throw conductableError('UNSUPPORTED', `provider ${reg.id} requires ${reg.apiRange}, registry serves ${apiVersion}`)
      }
      if (active.has(reg.id)) {
        throw conductableError('CONFLICT', `duplicate provider registration: ${reg.id}`)
      }
      active.set(reg.id, reg)
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        active.delete(reg.id)
      }
    },
  }
  return { registry, active }
}

describe('EXT-01 / COMP-03: @conductable/example-provider', () => {
  it('registers via SessionRegistryV1, completes session lifecycle + approval binding, and unloads cleanly', async () => {
    const { registry, active } = createContractRegistry('1.0.0')
    const disposeHandlers: Array<() => void> = []
    const fakeCtx = {
      conductableSessionV1: registry,
      effect(factory: () => () => void) {
        disposeHandlers.push(factory())
      },
    }

    applyExampleProvider(fakeCtx as never)
    expect(active.size).toBe(1)

    const reg = [...active.values()][0]!
    expect(reg.apiRange).toBe(EXAMPLE_PROVIDER_API_RANGE)
    const provider = reg.implementation as ExampleRuntimeProvider

    const events: RuntimeEventV1[] = []
    const unsub = provider.subscribe((ev) => events.push(ev))

    // Create -> send -> history -> detach -> resume -> approval round trip
    const created = await provider.create({
      requestId: asRequestId('ext01-create-1'),
      title: 'ext-provider-session',
    })
    expect(created.status).toBe('accepted')
    const ref = created.data!.sessionRef
    expect(created.data!.nativeState).toBe('reserved')

    const sent = await provider.execute(ref, {
      kind: 'send',
      requestId: asRequestId('ext01-send-1'),
      content: 'hello example provider',
    })
    expect(sent.status).toBe('accepted')

    const hist = await provider.history(ref)
    expect(hist.items).toHaveLength(2)
    expect(hist.items[1]?.content).toContain('hello example provider')

    // Detach -> send fails while cold -> resume succeeds
    await provider.execute(ref, { kind: 'detach', requestId: asRequestId('ext01-detach-1') })
    await expect(
      provider.execute(ref, { kind: 'send', requestId: asRequestId('ext01-send-cold'), content: 'nope' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    await provider.execute(ref, { kind: 'resume', requestId: asRequestId('ext01-resume-1') })

    // Pending approval enforces exact actionDigest + generation
    const pending = provider.openPendingRequest(ref, 'run demo tool', 'digest-abc')
    await expect(
      provider.execute(ref, {
        kind: 'resolveRequest',
        requestId: asRequestId('ext01-appr-bad'),
        nativeRequestId: pending.nativeRequestId,
        actionDigest: 'wrong-digest',
        generation: pending.generation,
        decision: { action: 'approve' },
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })

    const approved = await provider.execute(ref, {
      kind: 'resolveRequest',
      requestId: asRequestId('ext01-appr-ok'),
      nativeRequestId: pending.nativeRequestId,
      actionDigest: pending.actionDigest,
      generation: pending.generation,
      decision: { action: 'approve', decisionId: 'dec-1' },
    })
    expect(approved.status).toBe('accepted')
    expect(events.some((e) => e.kind === 'request.closed' && e.status === 'resolved')).toBe(true)

    unsub()
    for (const fn of disposeHandlers) fn()
    expect(active.size).toBe(0)
  })

  it('rejects incompatible apiRange with UNSUPPORTED (COMP-03 / E07)', () => {
    const { registry } = createContractRegistry('1.0.0')
    const provider = new ExampleRuntimeProvider({ id: 'example:v2-only' })
    const badSpec = buildExampleProviderRegistration(provider, { apiRange: '^2.0.0' })
    expect(() => registry.register('provider', badSpec)).toThrowError(/requires \^2\.0\.0/)
    try {
      registry.register('provider', badSpec)
    } catch (e) {
      expect((e as ConductableErrorV1).code).toBe('UNSUPPORTED')
    }
  })
})

describe('EXT-01 / COMP-03: @conductable/example-policy', () => {
  it('enforces monotonic deny/escalate and never widens grants when base authority denies', () => {
    const hook = createExamplePolicyHook({
      deniedScopes: ['scope:restricted'],
      escalateDuringUtcHours: [22, 6],
    })

    // Cannot widen when baseAuthorized === false
    const widenedAttempt = hook.evaluate({
      action: 'message.send',
      targetScope: 'scope:open',
      baseAuthorized: false,
      utcHour: 12,
    })
    expect(widenedAttempt.decision).toBe('deny')
    if (widenedAttempt.decision === 'deny') {
      expect(widenedAttempt.error.code).toBe('FORBIDDEN')
    }

    // Denies restricted scope even when baseAuthorized === true
    const denied = hook.evaluate({
      action: 'message.send',
      targetScope: 'scope:restricted',
      baseAuthorized: true,
      utcHour: 12,
    })
    expect(denied.decision).toBe('deny')

    // Escalates during quiet hours
    const escalated = hook.evaluate({
      action: 'decision.approve',
      targetScope: 'scope:open',
      baseAuthorized: true,
      utcHour: 23,
    })
    expect(escalated.decision).toBe('escalate')

    // Passes otherwise
    const passed = hook.evaluate({
      action: 'message.send',
      targetScope: 'scope:open',
      baseAuthorized: true,
      utcHour: 12,
    })
    expect(passed.decision).toBe('pass')

    // Incompatible API range throws UNSUPPORTED
    expect(() => assertPolicyApiCompatibility('2.0.0', hook)).toThrowError(/requires API range/)
  })
})

function createMockTransport(serverApiVersion = '1.0.0', validToken = 'tok-valid'): RemoteSurfaceTransportV1 {
  return {
    async handshake(token) {
      if (token !== validToken) {
        return fail(conductableError('FORBIDDEN', 'invalid token', { remoteCode: 'UNAUTHENTICATED' }))
      }
      return ok({
        apiVersion: serverApiVersion,
        supportedRange: '^1.0.0',
        principalId: 'human:alice',
        mode: 'organization',
      })
    },
    async query<T>(path: string, token: string | null) {
      if (token !== validToken) {
        return fail(conductableError('FORBIDDEN', 'invalid token', { remoteCode: 'UNAUTHENTICATED' }))
      }
      return ok({ path, sessions: 2 } as T)
    },
    async command<T>(path: string, token: string | null, payload: Readonly<Record<string, unknown>>) {
      if (token !== validToken) {
        return fail(conductableError('FORBIDDEN', 'invalid token', { remoteCode: 'UNAUTHENTICATED' }))
      }
      return ok({ path, accepted: true, payload } as T)
    },
  }
}

describe('EXT-02 / COMP-03: @conductable/example-custom-client', () => {

  it('authenticates, queries, and submits commands over the remote surface', async () => {
    const client = new ExampleCustomClient({
      transport: createMockTransport('1.0.0', 'tok-valid'),
      authToken: 'tok-valid',
    })

    // Refuses queries before connect()
    const before = await client.queryState('/sessions')
    expect(before.ok).toBe(false)

    const connected = await client.connect()
    expect(connected.ok).toBe(true)
    if (connected.ok) {
      expect(connected.value.principalId).toBe('human:alice')
    }

    const q = await client.queryState<{ path: string; sessions: number }>('/sessions')
    expect(q.ok).toBe(true)
    if (q.ok) expect(q.value.sessions).toBe(2)

    const cmd = await client.submitCommand<{ accepted: boolean }>('/decisions/dec-1/approve', { reason: 'looks good' })
    expect(cmd.ok).toBe(true)
  })

  it('fails closed on missing/invalid auth token and INCOMPATIBLE_API_VERSION (COMP-03 / E07)', async () => {
    const unauth = new ExampleCustomClient({
      transport: createMockTransport('1.0.0', 'tok-valid'),
      authToken: null,
    })
    const unauthRes = await unauth.connect()
    expect(unauthRes.ok).toBe(false)
    if (!unauthRes.ok) {
      expect(unauthRes.error.code).toBe('FORBIDDEN')
    }

    const incompatible = new ExampleCustomClient({
      transport: createMockTransport('2.0.0', 'tok-valid'),
      authToken: 'tok-valid',
      apiRange: '^1.0.0',
    })
    const badVer = await incompatible.connect()
    expect(badVer.ok).toBe(false)
    if (!badVer.ok) {
      expect(badVer.error.code).toBe('INCOMPATIBLE_API_VERSION')
    }
  })
})
