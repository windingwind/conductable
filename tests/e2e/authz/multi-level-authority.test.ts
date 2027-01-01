/**
 * M2 Integration Candidate Joint Gate A.1 (directive §10, B1, B2, M8, ADR-0007):
 * Legitimate multi-level authorization (personal -> team -> child scopes, M8 managed-target
 * bindEndpoint delegation, independent reporting vs management vs grants) and refusal of
 * permission scope widening across composed `@conductable/organization`, `@conductable/session`
 * (`AccessServiceV1` + `SessionRegistryV1`), `@conductable/messaging`, and `@conductable/agent-tools`.
 */
import type { BoundClientV1 } from '../../../packages/api-v1/src/access/index.js'
import { asRequestId, toIsoTimestamp } from '../../../packages/api-v1/src/common/index.js'
import { DEFAULT_OWNER_PARTICIPANT_ID, DEFAULT_PERSONAL_SCOPE_ID } from '../../../packages/organization/src/index.js'
import { afterEach, describe, expect, it } from 'vitest'
import {
  composeM2Stack,
  createE2eFakeProvider,
  unwrapErr,
  unwrapOk,
  type ComposedM2Stack,
} from '../support/compose.js'

async function authenticateViaDshHost(stack: ComposedM2Stack, agentId: string): Promise<BoundClientV1> {
  return unwrapOk(
    await stack.access.authenticate({
      kind: 'hostCall',
      ingressId: stack.agentTools!.dshIngress.id,
      context: { agent: agentId },
    }),
  )
}

describe('E2E Authz A.1: multi-level authorization, M8 managed-target rule, and scope-widening refusal', () => {
  const stacks: ComposedM2Stack[] = []

  afterEach(async () => {
    while (stacks.length > 0) {
      await stacks.pop()!.dispose({ removeDataDir: true })
    }
  })

  it('allows legitimate multi-level delegation across personal -> team -> child scopes and M8 managed-target bindEndpoint without root owner', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'authz-multilevel' })
    stacks.push(stack)
    const fakeProvider = createE2eFakeProvider({ id: 'fake:org-authz', harness: 'codex', clock: stack.clock })
    await stack.registerProvider(fakeProvider.provider)

    const owner = await stack.authenticateOwner()

    // Build a 3-level scope tree: personal -> s_team -> s_child, plus a sibling s_other.
    unwrapOk(
      await owner.organization.command('commit', {
        requestId: asRequestId('setup-hierarchy'),
        changes: [
          { kind: 'createScope', id: 's_team', name: 'Platform Team', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
          { kind: 'createScope', id: 's_child', name: 'Auth Sub-team', parentUnitId: 's_team' },
          { kind: 'createScope', id: 's_other', name: 'Other Team', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
          { kind: 'createParticipant', id: 'p_lead', participantKind: 'agent', name: 'Team Lead' },
          { kind: 'createParticipant', id: 'p_worker', participantKind: 'agent', name: 'Sub-team Worker' },
          { kind: 'createParticipant', id: 'p_outsider', participantKind: 'agent', name: 'Other Team Member' },
          { kind: 'createParticipant', id: 'p_auditor', participantKind: 'human', name: 'Independent Auditor' },
          { kind: 'addMember', memberId: 'p_lead', scopeId: 's_team' },
          { kind: 'addMember', memberId: 'p_worker', scopeId: 's_child' },
          { kind: 'addMember', memberId: 'p_outsider', scopeId: 's_other' },
          // Lead manages Worker in s_team (propagates to child scope s_child via lineage)
          { kind: 'setManager', memberId: 'p_worker', managerId: 'p_lead', scopeId: 's_team' },
          // Independent reporting route: Worker reports to Auditor (distinct from management)
          { kind: 'addReportRoute', from: 'p_worker', to: 'p_auditor', scopeId: 's_child', eventCategory: 'security', priority: 10 },
          // Scoped grants: Lead has messaging.send & session.create in s_team (inherits into s_child);
          // Worker has messaging.send ONLY in s_child with a temporary expiry window.
          { kind: 'grantCapability', id: 'g_lead_send', principalId: 'p_lead', capability: 'messaging.send', scopeId: 's_team' },
          { kind: 'grantCapability', id: 'g_lead_read', principalId: 'p_lead', capability: 'messaging.read', scopeId: 's_team' },
          {
            kind: 'grantCapability',
            id: 'g_worker_child_send',
            principalId: 'p_worker',
            capability: 'messaging.send',
            scopeId: 's_child',
            expiresAt: toIsoTimestamp(stack.clock.nowMs() + 60_000),
          },
          { kind: 'grantCapability', id: 'g_worker_child_read', principalId: 'p_worker', capability: 'messaging.read', scopeId: 's_child' },
          { kind: 'grantCapability', id: 'g_auditor_read', principalId: 'p_auditor', capability: 'read', scopeId: 's_child' },
        ],
      }),
    )

    // Bind Lead's DSH endpoint as owner so Lead can authenticate via real hostCall ingress
    unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: asRequestId('bind-lead'),
        participantId: 'p_lead',
        endpointRef: 'dsh:lead-agent',
      }),
    )
    const lead = await authenticateViaDshHost(stack, 'lead-agent')

    // 1. Delegation across personal -> team -> child: Lead's grant in s_team authorizes actions in s_child
    const leadInChild = unwrapOk(
      await lead.organization.query('explainAuthority', { action: 'messaging.send', scopeId: 's_child' }),
    )
    expect(leadInChild.allowed).toBe(true)

    // 2. M8 managed-target rule: Lead manages p_worker in s_team -> Lead can bind p_worker's endpoint WITHOUT root owner
    const workerBind = unwrapOk(
      await lead.organization.command('bindEndpoint', {
        requestId: asRequestId('m8-lead-binds-worker'),
        participantId: 'p_worker',
        endpointRef: 'dsh:worker-agent',
      }),
    )
    expect(workerBind.epoch).toBe(1)

    // Worker authenticates through the endpoint Lead just bound and sends a message in s_child
    const worker = await authenticateViaDshHost(stack, 'worker-agent')
    const sent = unwrapOk(
      await worker.messaging.command('send', {
        requestId: asRequestId('worker-msg-child'),
        to: 'p_lead',
        scopeId: 's_child',
        kind: 'direct',
        content: [{ kind: 'text', text: 'Status report from auth sub-team' }],
        delivery: 'inbox',
      }),
    )
    expect(sent.deliveryId).toBeTruthy()

    // Lead reads its inbox in s_child and sees the host-stamped sender p_worker
    const leadInbox = unwrapOk(await lead.messaging.query('inbox', { scopeId: 's_child' }))
    expect(leadInbox.items).toHaveLength(1)
    expect(leadInbox.items[0]!.message.from).toBe('p_worker')

    // 3. Independent reporting relation resolves p_auditor (not just manager p_lead)
    const recipients = unwrapOk(
      await owner.organization.query('resolveReportRecipients', {
        subjectParticipantId: 'p_worker',
        scopeId: 's_child',
        eventCategory: 'security',
      }),
    )
    expect(recipients.recipients).toContain('p_auditor')

    // 4. Temporary grant expiry: advance clock past Worker's expiresAt -> s_child send now FORBIDDEN
    stack.clock.advance(60_001)
    const afterExpiry = await worker.messaging.command('send', {
      requestId: asRequestId('worker-msg-after-expiry'),
      to: 'p_lead',
      scopeId: 's_child',
      kind: 'direct',
      content: [{ kind: 'text', text: 'Should be rejected after expiry' }],
      delivery: 'inbox',
    })
    expect(unwrapErr(afterExpiry).code).toBe('FORBIDDEN')
  })

  it('refuses permission scope widening (child->parent, sibling scope, self-escalation, unmanaged bindEndpoint, cross-scope commit, and non-inherited session control)', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'authz-widening' })
    stacks.push(stack)
    const fakeProvider = createE2eFakeProvider({ id: 'fake:widening', harness: 'codex', clock: stack.clock })
    await stack.registerProvider(fakeProvider.provider)

    const owner = await stack.authenticateOwner()

    unwrapOk(
      await owner.organization.command('commit', {
        requestId: asRequestId('widening-setup'),
        changes: [
          { kind: 'createScope', id: 's_team', name: 'Team A', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
          { kind: 'createScope', id: 's_child', name: 'Sub-team A1', parentUnitId: 's_team' },
          { kind: 'createScope', id: 's_other', name: 'Team B', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
          { kind: 'createParticipant', id: 'p_lead', participantKind: 'agent', name: 'Lead A' },
          { kind: 'createParticipant', id: 'p_worker', participantKind: 'agent', name: 'Worker A1' },
          { kind: 'createParticipant', id: 'p_outsider', participantKind: 'agent', name: 'Outsider B' },
          { kind: 'setManager', memberId: 'p_worker', managerId: 'p_lead', scopeId: 's_team' },
          // Lead has organization.commit ONLY in s_team (NOT personal or s_other), plus messaging.send in s_team
          { kind: 'grantCapability', id: 'g_lead_commit_team', principalId: 'p_lead', capability: 'organization.commit', scopeId: 's_team' },
          { kind: 'grantCapability', id: 'g_lead_send_team', principalId: 'p_lead', capability: 'messaging.send', scopeId: 's_team' },
          // Explicit deny for Lead on messaging.send in s_child overrides parent s_team allow
          { kind: 'grantCapability', id: 'g_lead_deny_child', principalId: 'p_lead', capability: 'messaging.send', scopeId: 's_child', effect: 'deny' },
          // Worker has messaging.send ONLY in s_child
          { kind: 'grantCapability', id: 'g_worker_send_child', principalId: 'p_worker', capability: 'messaging.send', scopeId: 's_child' },
        ],
      }),
    )

    // Owner creates a managed session so we can test cross-package session authorization
    const created = unwrapOk(
      await owner.session.command('create', {
        providerInstanceId: fakeProvider.providerId,
        requestId: asRequestId('owner-create-sess'),
        initialPrompt: 'Owner session',
      }),
    )
    const sessionId = created.sessionId!

    unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: asRequestId('bind-lead-w'),
        participantId: 'p_lead',
        endpointRef: 'dsh:lead-w',
      }),
    )
    unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: asRequestId('bind-worker-w'),
        participantId: 'p_worker',
        endpointRef: 'dsh:worker-w',
      }),
    )

    const lead = await authenticateViaDshHost(stack, 'lead-w')
    const worker = await authenticateViaDshHost(stack, 'worker-w')

    // 1. Child -> Parent widening refused: Worker granted in s_child cannot send in parent s_team or personal
    expect(
      unwrapErr(
        await worker.messaging.command('send', {
          requestId: asRequestId('widen-child-to-parent'),
          to: 'p_lead',
          scopeId: 's_team',
          kind: 'direct',
          content: [{ kind: 'text', text: 'Attempt parent scope send' }],
          delivery: 'inbox',
        }),
      ).code,
    ).toBe('FORBIDDEN')

    expect(
      unwrapErr(
        await worker.messaging.command('send', {
          requestId: asRequestId('widen-child-to-personal'),
          to: 'p_lead',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          kind: 'direct',
          content: [{ kind: 'text', text: 'Attempt personal scope send' }],
          delivery: 'inbox',
        }),
      ).code,
    ).toBe('FORBIDDEN')

    // 2. Sibling scope widening refused: Lead granted in s_team cannot send in s_other
    expect(
      unwrapErr(
        await lead.messaging.command('send', {
          requestId: asRequestId('widen-sibling'),
          to: 'p_outsider',
          scopeId: 's_other',
          kind: 'direct',
          content: [{ kind: 'text', text: 'Attempt sibling scope send' }],
          delivery: 'inbox',
        }),
      ).code,
    ).toBe('FORBIDDEN')

    // 3. Explicit deny in child overrides parent allow: Lead cannot send in s_child despite s_team allow
    expect(
      unwrapErr(
        await lead.messaging.command('send', {
          requestId: asRequestId('explicit-deny-child'),
          to: 'p_worker',
          scopeId: 's_child',
          kind: 'direct',
          content: [{ kind: 'text', text: 'Blocked by explicit child deny' }],
          delivery: 'inbox',
        }),
      ).code,
    ).toBe('FORBIDDEN')

    // 4. Grant self-escalation refused: non-owner cannot grant '*' or widen its own capabilities
    expect(
      unwrapErr(
        await lead.organization.command('commit', {
          requestId: asRequestId('widen-self-grant'),
          changes: [{ kind: 'grantCapability', principalId: 'p_lead', capability: '*', scopeId: 's_team' }],
        }),
      ).code,
    ).toBe('FORBIDDEN')

    // 5. Cross-scope ChangeSet refused: Lead with commit only in s_team cannot touch s_other or personal
    expect(
      unwrapErr(
        await lead.organization.command('commit', {
          requestId: asRequestId('widen-cross-scope-commit'),
          changes: [{ kind: 'addMember', memberId: 'p_worker', scopeId: 's_other' }],
        }),
      ).code,
    ).toBe('FORBIDDEN')

    // 6. B1 / M8 negative: Lead cannot bind owner or unmanaged outsider in s_other
    expect(
      unwrapErr(
        await lead.organization.command('bindEndpoint', {
          requestId: asRequestId('widen-bind-owner'),
          participantId: DEFAULT_OWNER_PARTICIPANT_ID,
          endpointRef: 'dsh:hijack-owner',
        }),
      ).code,
    ).toBe('FORBIDDEN')

    expect(
      unwrapErr(
        await lead.organization.command('bindEndpoint', {
          requestId: asRequestId('widen-bind-outsider'),
          participantId: 'p_outsider',
          endpointRef: 'dsh:hijack-outsider',
        }),
      ).code,
    ).toBe('FORBIDDEN')

    // 7. Management does NOT inherit privileged session control (interrupt / send / create / resolveRequest)
    expect(
      unwrapErr(
        await lead.session.command('interrupt', {
          sessionId,
          requestId: asRequestId('widen-session-interrupt'),
          reason: 'Unauthorized interrupt',
        }),
      ).code,
    ).toBe('FORBIDDEN')

    expect(
      unwrapErr(
        await lead.session.command('send', {
          sessionId,
          requestId: asRequestId('widen-session-send'),
          content: 'Unauthorized send',
        }),
      ).code,
    ).toBe('FORBIDDEN')

    // 8. Binding revocation immediately invalidates BoundClientV1 across org, messaging, and session views + subscriptions
    const leadBindings = unwrapOk(await owner.organization.query('bindings', { participantId: 'p_lead', status: 'active' }))
    expect(leadBindings.items).toHaveLength(1)
    let invalidatedCalled = false
    lead.onInvalidated(() => {
      invalidatedCalled = true
    })

    unwrapOk(
      await owner.organization.command('revoke', {
        requestId: asRequestId('revoke-lead-binding'),
        target: { kind: 'binding', bindingId: leadBindings.items[0]!.id },
      }),
    )

    expect(invalidatedCalled).toBe(true)
    expect(unwrapErr(lead.check()).code).toBe('FORBIDDEN')
    expect(unwrapErr(await lead.organization.query('participants', {})).code).toBe('FORBIDDEN')
    expect(unwrapErr(await lead.messaging.query('inbox', {})).code).toBe('FORBIDDEN')
    expect(unwrapErr(await lead.session.query('list', {})).code).toBe('FORBIDDEN')
  })
})
