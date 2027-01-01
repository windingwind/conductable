/**
 * M2 Integration Candidate joint gate for audit m1 (`tests/e2e/runtime/boundaries/`):
 * Subscription isolation across `@conductable/organization`, `@conductable/messaging`,
 * and `@conductable/session`.
 *
 * Proves that subscribers of one namespace or scope never receive another's events — including
 * across durable inbox replay, throwing-listener isolation, and immediate cutoff after binding
 * invalidation / revocation.
 */
import { describe, expect, it } from 'vitest'
import { asCursor, asRequestId } from '../../../../packages/api-v1/src/common/index.js'
import type {
  EndpointTransportV1,
  InboxEventV1,
  MemberReceiptV1,
} from '../../../../packages/api-v1/src/messaging/index.js'
import type { OrganizationChangeEventV1 } from '../../../../packages/api-v1/src/organization/index.js'
import type { RuntimeEventV1 } from '../../../../packages/api-v1/src/session/index.js'
import { AGENT_TOOLS_DSH_INGRESS_ID } from '../../../../packages/agent-tools/src/index.js'
import { DEFAULT_PERSONAL_SCOPE_ID } from '../../../../packages/organization/src/index.js'
import {
  composeM2Stack,
  createE2eFakeProvider,
  unwrapOk,
  type ComposedM2Stack,
} from '../../support/compose.js'

function deliveryIdOf(event: InboxEventV1): string {
  return event.kind === 'delivered' ? event.entry.delivery.id : event.deliveryId
}

async function flushAsync(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve()
  }
  await new Promise(resolve => setTimeout(resolve, 15))
}

async function setupTwoScopedPrincipals(stack: ComposedM2Stack) {
  const owner = await stack.authenticateOwner()
  unwrapOk(
    await owner.organization.command('commit', {
      requestId: asRequestId('m1-setup-org'),
      changes: [
        { kind: 'createScope', id: 'scope_a', name: 'Team A', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
        { kind: 'createScope', id: 'scope_b', name: 'Team B', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
        { kind: 'createParticipant', id: 'p_alice', participantKind: 'agent', name: 'Alice' },
        { kind: 'createParticipant', id: 'p_bob', participantKind: 'agent', name: 'Bob' },
        // Alice has authority ONLY in scope_a; Bob has authority ONLY in scope_b.
        { kind: 'grantCapability', principalId: 'p_alice', capability: 'organization.read', scopeId: 'scope_a' },
        { kind: 'grantCapability', principalId: 'p_alice', capability: 'messaging.read', scopeId: 'scope_a' },
        { kind: 'grantCapability', principalId: 'p_alice', capability: 'messaging.send', scopeId: 'scope_a' },
        { kind: 'grantCapability', principalId: 'p_bob', capability: 'organization.read', scopeId: 'scope_b' },
        { kind: 'grantCapability', principalId: 'p_bob', capability: 'messaging.read', scopeId: 'scope_b' },
        { kind: 'grantCapability', principalId: 'p_bob', capability: 'messaging.send', scopeId: 'scope_b' },
        // Session permissions scoped to personal so both can run independent session commands.
        { kind: 'grantCapability', principalId: 'p_alice', capability: 'session.create', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
        { kind: 'grantCapability', principalId: 'p_alice', capability: 'session.send', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
        { kind: 'grantCapability', principalId: 'p_alice', capability: 'session.get', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
        { kind: 'grantCapability', principalId: 'p_alice', capability: 'session.list', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
        { kind: 'grantCapability', principalId: 'p_bob', capability: 'session.create', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
        { kind: 'grantCapability', principalId: 'p_bob', capability: 'session.send', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
        { kind: 'grantCapability', principalId: 'p_bob', capability: 'session.get', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
        { kind: 'grantCapability', principalId: 'p_bob', capability: 'session.list', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
      ],
    }),
  )
  const aliceBinding = unwrapOk(
    await owner.organization.command('bindEndpoint', {
      requestId: asRequestId('m1-bind-alice'),
      participantId: 'p_alice',
      endpointRef: 'dsh:alice',
      primary: true,
    }),
  )
  const bobBinding = unwrapOk(
    await owner.organization.command('bindEndpoint', {
      requestId: asRequestId('m1-bind-bob'),
      participantId: 'p_bob',
      endpointRef: 'dsh:bob',
      primary: true,
    }),
  )
  const alice = unwrapOk(
    await stack.access.authenticate({
      kind: 'hostCall',
      ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
      context: { agent: 'alice' },
    }),
  )
  const bob = unwrapOk(
    await stack.access.authenticate({
      kind: 'hostCall',
      ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
      context: { agent: 'bob' },
    }),
  )
  return { owner, alice, bob, aliceBindingId: aliceBinding.bindingId, bobBindingId: bobBinding.bindingId }
}

describe('M2 runtime joint gate: audit m1 subscription isolation', () => {
  it('isolates organization throwing listeners and cuts off subscription delivery immediately on binding revocation', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'l8-m1-org-sub' })
    try {
      const { owner, alice, bob, aliceBindingId } = await setupTwoScopedPrincipals(stack)

      const aliceEvents: OrganizationChangeEventV1[] = []
      const bobEvents: OrganizationChangeEventV1[] = []
      let orgThrowCalls = 0

      const unsubThrowing = alice.organization.subscribe(() => {
        orgThrowCalls += 1
        throw new Error('throwing org listener must be isolated')
      })
      const unsubAlice = alice.organization.subscribe(ev => aliceEvents.push(ev))
      const unsubBob = bob.organization.subscribe(ev => bobEvents.push(ev))

      try {
        // Mutate organization -> both active subscribers receive event despite throwing sibling.
        unwrapOk(
          await owner.organization.command('commit', {
            requestId: asRequestId('m1-org-mut-1'),
            changes: [
              { kind: 'grantCapability', principalId: 'p_alice', capability: 'session.get', scopeId: 'scope_a' },
            ],
          }),
        )
        await flushAsync()

        expect(orgThrowCalls).toBeGreaterThanOrEqual(1)
        expect(aliceEvents.some(e => e.kind === 'committed' && e.requestId === 'm1-org-mut-1')).toBe(true)
        expect(bobEvents.some(e => e.kind === 'committed' && e.requestId === 'm1-org-mut-1')).toBe(true)

        // Revoke Alice's binding -> subsequent organization events must NOT reach Alice, while Bob continues.
        const aliceCountBeforeRevoke = aliceEvents.length
        unwrapOk(
          await owner.organization.command('revoke', {
            requestId: asRequestId('m1-revoke-alice-org'),
            target: { kind: 'binding', bindingId: aliceBindingId },
          }),
        )
        unwrapOk(
          await owner.organization.command('commit', {
            requestId: asRequestId('m1-org-mut-after-revoke'),
            changes: [
              { kind: 'grantCapability', principalId: 'p_bob', capability: 'session.get', scopeId: 'scope_b' },
            ],
          }),
        )
        await flushAsync()

        expect(aliceEvents).toHaveLength(aliceCountBeforeRevoke)
        expect(bobEvents.some(e => e.kind === 'committed' && e.requestId === 'm1-org-mut-after-revoke')).toBe(true)
      } finally {
        unsubThrowing()
        unsubAlice()
        unsubBob()
      }
    } finally {
      await stack.dispose({ removeDataDir: true })
    }
  })

  it('isolates messaging inbox subscriptions across replay, live stream, throwing listeners, and binding invalidation', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'l8-m1-msg-sub' })
    try {
      const { owner, alice, bob, aliceBindingId } = await setupTwoScopedPrincipals(stack)

      const transport: EndpointTransportV1 = {
        id: 'dsh',
        async deliver(_addr, batch): Promise<readonly MemberReceiptV1[]> {
          return batch.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' } }))
        },
      }
      const disposeTransport = stack.msgRuntime.registry.register('endpoint', transport)

      try {
        // Deliver one message to Alice (in scope_a) and one to Bob (in scope_b) BEFORE subscribing -> tests replay.
      const preAlice = unwrapOk(
        await owner.messaging.command('send', {
          requestId: asRequestId('m1-pre-alice'),
          to: 'p_alice',
          scopeId: 'scope_a',
          kind: 'direct',
          content: [{ kind: 'text', text: 'replay for alice' }],
          delivery: 'inbox',
        }),
      )
      const preBob = unwrapOk(
        await owner.messaging.command('send', {
          requestId: asRequestId('m1-pre-bob'),
          to: 'p_bob',
          scopeId: 'scope_b',
          kind: 'direct',
          content: [{ kind: 'text', text: 'replay for bob' }],
          delivery: 'inbox',
        }),
      )
      // Also send a message to Alice in scope_b (where Alice has NO messaging.read authority) -> must be filtered out.
      const preAliceUnauthorizedScope = unwrapOk(
        await owner.messaging.command('send', {
          requestId: asRequestId('m1-pre-alice-unauth-scope'),
          to: 'p_alice',
          scopeId: 'scope_b',
          kind: 'direct',
          content: [{ kind: 'text', text: 'unauthorized scope for alice' }],
          delivery: 'inbox',
        }),
      )
      while ((await stack.msgRuntime.worker.processOnce()).kind !== 'idle') {
        // Drain all pre-subscription inbox deliveries.
      }

      const aliceEvents: InboxEventV1[] = []
      const bobEvents: InboxEventV1[] = []
      let msgThrowCalls = 0

      // Throwing sibling subscriber on Alice must not disrupt Alice's healthy subscriber or Bob's.
      const unsubAliceThrowing = alice.messaging.subscribe({ after: asCursor('seq:0') }, () => {
        msgThrowCalls += 1
        throw new Error('throwing inbox listener should be isolated')
      })
      const unsubAlice = alice.messaging.subscribe({ after: asCursor('seq:0') }, ev => aliceEvents.push(ev))
      const unsubBob = bob.messaging.subscribe({ after: asCursor('seq:0') }, ev => bobEvents.push(ev))

      try {
        await flushAsync()

        // Complete replay-set isolation: Alice sees ONLY preAlice (never preBob or preAliceUnauthorizedScope),
        // and Bob sees ONLY preBob (never preAlice and never preAliceUnauthorizedScope even though it is in scope_b).
        expect(msgThrowCalls).toBeGreaterThanOrEqual(1)
        expect(aliceEvents.map(deliveryIdOf)).toEqual([preAlice.deliveryId])
        expect(bobEvents.map(deliveryIdOf)).toEqual([preBob.deliveryId])
        expect(aliceEvents.map(deliveryIdOf)).not.toContain(preAliceUnauthorizedScope.deliveryId)
        expect(bobEvents.map(deliveryIdOf)).not.toContain(preAliceUnauthorizedScope.deliveryId)

        // Live stream isolation: send to Alice in scope_a, Bob in scope_b, AND Alice in unauthorized scope_b.
        const liveAlice = unwrapOk(
          await owner.messaging.command('send', {
            requestId: asRequestId('m1-live-alice'),
            to: 'p_alice',
            scopeId: 'scope_a',
            kind: 'direct',
            content: [{ kind: 'text', text: 'live for alice' }],
            delivery: 'inbox',
          }),
        )
        const liveBob = unwrapOk(
          await owner.messaging.command('send', {
            requestId: asRequestId('m1-live-bob'),
            to: 'p_bob',
            scopeId: 'scope_b',
            kind: 'direct',
            content: [{ kind: 'text', text: 'live for bob' }],
            delivery: 'inbox',
          }),
        )
        const liveAliceUnauthorizedScope = unwrapOk(
          await owner.messaging.command('send', {
            requestId: asRequestId('m1-live-alice-unauth-scope'),
            to: 'p_alice',
            scopeId: 'scope_b',
            kind: 'direct',
            content: [{ kind: 'text', text: 'live unauthorized scope for alice' }],
            delivery: 'inbox',
          }),
        )
        while ((await stack.msgRuntime.worker.processOnce()).kind !== 'idle') {
          // Drain live deliveries.
        }
        await flushAsync()

        // Complete live+replay sets: liveAliceUnauthorizedScope reaches NEITHER Alice (no scope_b read) NOR Bob (wrong recipient).
        expect(aliceEvents.map(deliveryIdOf)).toEqual([preAlice.deliveryId, liveAlice.deliveryId])
        expect(bobEvents.map(deliveryIdOf)).toEqual([preBob.deliveryId, liveBob.deliveryId])
        expect(aliceEvents.some(e => deliveryIdOf(e) === liveAliceUnauthorizedScope.deliveryId)).toBe(false)
        expect(bobEvents.some(e => deliveryIdOf(e) === liveAliceUnauthorizedScope.deliveryId)).toBe(false)

        // Binding invalidation: revoke Alice's binding -> subsequent messages to Alice do not reach old subscriber.
        const aliceCountBeforeRevoke = aliceEvents.length
        unwrapOk(
          await owner.organization.command('revoke', {
            requestId: asRequestId('m1-revoke-alice-msg'),
            target: { kind: 'binding', bindingId: aliceBindingId },
          }),
        )
        unwrapOk(
          await owner.messaging.command('send', {
            requestId: asRequestId('m1-post-revoke-alice'),
            to: 'p_alice',
            scopeId: 'scope_a',
            kind: 'direct',
            content: [{ kind: 'text', text: 'after revoke' }],
            delivery: 'inbox',
          }),
        )
        while ((await stack.msgRuntime.worker.processOnce()).kind !== 'idle') {
          // Drain post-revoke delivery.
        }
        await flushAsync()

        expect(aliceEvents).toHaveLength(aliceCountBeforeRevoke)
      } finally {
        unsubAliceThrowing()
        unsubAlice()
        unsubBob()
      }
      } finally {
        disposeTransport()
      }
    } finally {
      await stack.dispose({ removeDataDir: true })
    }
  })

  it('isolates session command.settled subscriptions by caller namespace, isolates throwing listeners, and cuts off on revocation', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'l8-m1-sess-sub' })
    const prov = createE2eFakeProvider({ id: 'fake:m1-sess', harness: 'm1', clock: stack.clock })

    try {
      await stack.registerProvider(prov.provider)
      const { owner, alice, bob, aliceBindingId } = await setupTwoScopedPrincipals(stack)

      const s1 = unwrapOk(
        await alice.session.command('create', {
          providerInstanceId: prov.providerId,
          requestId: asRequestId('m1-create-alice'),
          title: 'Alice session',
        }),
      ).sessionId
      const s2 = unwrapOk(
        await bob.session.command('create', {
          providerInstanceId: prov.providerId,
          requestId: asRequestId('m1-create-bob'),
          title: 'Bob session',
        }),
      ).sessionId
      if (!s1 || !s2) throw new Error('expected sessionIds for Alice and Bob')

      const aliceSettled: RuntimeEventV1[] = []
      const bobSettled: RuntimeEventV1[] = []
      const aliceObserved: RuntimeEventV1[] = []
      const bobObserved: RuntimeEventV1[] = []
      let sessThrowCalls = 0

      const unsubThrowing = alice.session.subscribe({ kinds: ['command.settled'] }, () => {
        sessThrowCalls += 1
        throw new Error('throwing session listener must be isolated')
      })
      const unsubAlice = alice.session.subscribe({ kinds: ['command.settled'] }, ev => aliceSettled.push(ev))
      const unsubBob = bob.session.subscribe({ kinds: ['command.settled'] }, ev => bobSettled.push(ev))
      const unsubAliceObs = alice.session.subscribe({ kinds: ['session.observed'] }, ev => aliceObserved.push(ev))
      const unsubBobObs = bob.session.subscribe({ kinds: ['session.observed'] }, ev => bobObserved.push(ev))

      try {
        unwrapOk(await alice.session.command('send', { sessionId: s1, requestId: asRequestId('m1-send-alice'), content: 'a' }))
        unwrapOk(await bob.session.command('send', { sessionId: s2, requestId: asRequestId('m1-send-bob'), content: 'b' }))
        await flushAsync()

        // Namespace isolation: Alice sees ONLY her command.settled, Bob sees ONLY his; throwing listener ran and was isolated.
        expect(sessThrowCalls).toBe(1)
        expect(aliceSettled.map(e => (e.kind === 'command.settled' ? e.requestId : ''))).toEqual(['m1-send-alice'])
        expect(bobSettled.map(e => (e.kind === 'command.settled' ? e.requestId : ''))).toEqual(['m1-send-bob'])

        // Positive control BEFORE revocation: a session.observed event is delivered to BOTH Alice and Bob.
        const preRevokeSession = unwrapOk(
          await owner.session.command('create', {
            providerInstanceId: prov.providerId,
            requestId: asRequestId('m1-obs-before-revoke'),
            title: 'Observed before Alice revoke',
          }),
        ).sessionId
        if (!preRevokeSession) throw new Error('expected preRevokeSession')
        await flushAsync()

        expect(aliceObserved.some(e => e.kind === 'session.observed' && e.observation.ref.id === preRevokeSession)).toBe(true)
        expect(bobObserved.some(e => e.kind === 'session.observed' && e.observation.ref.id === preRevokeSession)).toBe(true)

        // Binding invalidation: revoke Alice -> Alice receives ZERO further session.observed events while Bob receives the new one.
        const aliceObsBeforeRevoke = aliceObserved.length
        unwrapOk(
          await owner.organization.command('revoke', {
            requestId: asRequestId('m1-revoke-alice-sess'),
            target: { kind: 'binding', bindingId: aliceBindingId },
          }),
        )
        const postRevokeSession = unwrapOk(
          await owner.session.command('create', {
            providerInstanceId: prov.providerId,
            requestId: asRequestId('m1-obs-after-revoke'),
            title: 'Observed after Alice revoke',
          }),
        ).sessionId
        if (!postRevokeSession) throw new Error('expected postRevokeSession')
        unwrapOk(
          await bob.session.command('send', {
            sessionId: s2,
            requestId: asRequestId('m1-send-bob-2'),
            content: 'b2',
          }),
        )
        await flushAsync()

        expect(aliceObserved).toHaveLength(aliceObsBeforeRevoke)
        expect(bobObserved.some(e => e.kind === 'session.observed' && e.observation.ref.id === postRevokeSession)).toBe(true)
        expect(aliceSettled).toHaveLength(1)
        expect(bobSettled.map(e => (e.kind === 'command.settled' ? e.requestId : ''))).toEqual([
          'm1-send-bob',
          'm1-send-bob-2',
        ])
      } finally {
        unsubThrowing()
        unsubAlice()
        unsubBob()
        unsubAliceObs()
        unsubBobObs()
      }
    } finally {
      prov.dispose()
      await stack.dispose({ removeDataDir: true })
    }
  })
})
