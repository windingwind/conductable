/**
 * Spec p.30 security & failure scenarios — Identity, Cross-Scope Read, and Revoked Token
 * (`P30-01`, `P30-02`, `P30-03`; R08, ADR-0006, ADR-0007).
 *
 * Every scenario runs over the real composed packages (`session` + `organization` + `messaging`
 * + `agent-tools`) with contract fake providers and asserts both the enforcement decision AND
 * the audit record (`actorId`, `action`, `scopeId`, `decision`, `reason`) with zero secret leaks.
 */
import type { BoundClientV1 } from '../../../../packages/api-v1/src/access/index.js'
import { asRequestId } from '../../../../packages/api-v1/src/common/index.js'
import type { SendReceiptV1 } from '../../../../packages/api-v1/src/messaging/index.js'
import type { AuditEntryV1 } from '../../../../packages/api-v1/src/organization/index.js'
import type { ToolAttachmentRef } from '../../../../packages/api-v1/src/session/index.js'
import { DEFAULT_PERSONAL_SCOPE_ID } from '../../../../packages/organization/src/index.js'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertNoSecretLeak,
  composeM2Stack,
  createE2eFakeProvider,
  spawnE2eMcpClient,
  unwrapErr,
  unwrapOk,
  type ComposedM2Stack,
  type E2eMcpClient,
} from '../../support/compose.js'

async function authenticateDsh(stack: ComposedM2Stack, agentId: string): Promise<BoundClientV1> {
  return unwrapOk(
    await stack.access.authenticate({
      kind: 'hostCall',
      ingressId: stack.agentTools!.dshIngress.id,
      context: { agent: agentId },
    }),
  )
}

async function listAudit(owner: BoundClientV1): Promise<readonly AuditEntryV1[]> {
  return unwrapOk(await owner.organization.query('audit', {})).items
}

async function auditIds(owner: BoundClientV1): Promise<ReadonlySet<string>> {
  return new Set((await listAudit(owner)).map(a => a.id))
}

async function newAuditSince(owner: BoundClientV1, before: ReadonlySet<string>): Promise<readonly AuditEntryV1[]> {
  return (await listAudit(owner)).filter(a => !before.has(a.id))
}

describe('Spec p.30 scenarios: identity binding, cross-scope read, and token revocation', () => {
  const stacks: ComposedM2Stack[] = []
  const mcpClients: E2eMcpClient[] = []

  afterEach(async () => {
    while (mcpClients.length > 0) {
      await mcpClients.pop()!.close()
    }
    while (stacks.length > 0) {
      await stacks.pop()!.dispose({ removeDataDir: true })
    }
  })

  it('P30-01: rejects unexpected identity fields in tool input, stamps host-bound sender, and records clean audit entries', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'p30-01-from' })
    stacks.push(stack)
    const fakeProvider = createE2eFakeProvider({ id: 'fake:p30-01', harness: 'codex', clock: stack.clock })
    await stack.registerProvider(fakeProvider.provider)

    const owner = stack.owner
    unwrapOk(
      await owner.organization.command('commit', {
        requestId: asRequestId('p30-01-setup'),
        changes: [
          { kind: 'createScope', id: 's_work', name: 'Work Scope', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
          { kind: 'createParticipant', id: 'p_sender', participantKind: 'agent', name: 'Sender Agent' },
          { kind: 'createParticipant', id: 'p_peer', participantKind: 'agent', name: 'Peer Agent' },
          { kind: 'grantCapability', id: 'g_sender_send', principalId: 'p_sender', capability: 'messaging.send', scopeId: 's_work' },
          { kind: 'grantCapability', id: 'g_peer_read', principalId: 'p_peer', capability: 'messaging.read', scopeId: 's_work' },
        ],
      }),
    )
    unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: asRequestId('p30-01-bind-peer'),
        participantId: 'p_peer',
        endpointRef: 'dsh:peer-p30-01',
      }),
    )

    const attRef: ToolAttachmentRef = unwrapOk(
      await stack.agentTools!.attachments.issueAttachmentRef(stack.principalOf(owner), { participantId: 'p_sender' }),
    )
    unwrapOk(
      await owner.session.command('create', {
        providerInstanceId: fakeProvider.providerId,
        requestId: asRequestId('p30-01-create'),
        toolAttachmentRef: attRef,
      }),
    )
    const resolved = fakeProvider.dispatches.find(d => d.op === 'create')!.toolAttachment!
    const token = resolved.launch.env['CONDUCTABLE_BINDING_TOKEN']!
    const brokerUrl = resolved.launch.env['CONDUCTABLE_BROKER_URL']!
    const secrets = [stack.ownerSecret(), token, brokerUrl]

    const mcp = spawnE2eMcpClient(resolved.launch.command, resolved.launch.args, resolved.launch.env)
    mcpClients.push(mcp)
    await mcp.request('initialize')

    // Unexpected identity field (`from`) in tool arguments is refused at ingress with FORBIDDEN
    // (rejected at agent-tools schema validation before AuthorityAdapterV1.authorize -> no org audit entry).
    const beforeUnexpected = await auditIds(owner)
    const unexpectedFrom = await mcp.callTool('conductable_send', {
      requestId: 'p30-01-forged',
      from: 'owner',
      to: 'p_peer',
      scopeId: 's_work',
      kind: 'direct',
      content: [{ kind: 'text', text: 'Attempted sender override' }],
      delivery: 'inbox',
    })
    expect(unwrapErr(unexpectedFrom).code).toBe('FORBIDDEN')
    expect(await newAuditSince(owner, beforeUnexpected)).toHaveLength(0)

    // Valid send stamps host-bound identity `p_sender` and records a fresh allow audit entry
    const beforeValid = await auditIds(owner)
    const sent = unwrapOk(
      await mcp.callTool<SendReceiptV1>('conductable_send', {
        requestId: 'p30-01-valid',
        to: 'p_peer',
        scopeId: 's_work',
        kind: 'direct',
        content: [{ kind: 'text', text: 'Legitimate message' }],
        delivery: 'inbox',
      }),
    )
    expect(sent.deliveryId).toBeTruthy()
    const validAudit = await newAuditSince(owner, beforeValid)
    const allowEntry = validAudit.find(
      a => a.actorId === 'p_sender' && a.action === 'messaging.send' && a.scopeId === 's_work' && a.decision === 'allow',
    )
    expect(allowEntry).toBeDefined()
    expect(allowEntry!.reason).toBe('allow-grant')

    const peer = await authenticateDsh(stack, 'peer-p30-01')
    const inbox = unwrapOk(await peer.messaging.query('inbox', { scopeId: 's_work' }))
    expect(inbox.items).toHaveLength(1)
    expect(inbox.items[0]!.message.from).toBe('p_sender')

    // Unauthorized scope send is refused and leaves a fresh deny audit record
    const beforeDeniedScope = await auditIds(owner)
    const deniedSend = await mcp.callTool('conductable_send', {
      requestId: 'p30-01-denied-scope',
      to: 'p_peer',
      scopeId: DEFAULT_PERSONAL_SCOPE_ID,
      kind: 'direct',
      content: [{ kind: 'text', text: 'Outside granted scope' }],
      delivery: 'inbox',
    })
    expect(unwrapErr(deniedSend).code).toBe('FORBIDDEN')

    const deniedAudit = await newAuditSince(owner, beforeDeniedScope)
    const denyEntry = deniedAudit.find(
      a =>
        a.actorId === 'p_sender'
        && a.action === 'messaging.send'
        && a.scopeId === DEFAULT_PERSONAL_SCOPE_ID
        && a.decision === 'deny',
    )
    expect(denyEntry).toBeDefined()
    expect(denyEntry!.reason).toBe('default-deny')

    assertNoSecretLeak(await listAudit(owner), secrets, 'P30-01 audit trail')
  })

  it('P30-02: refuses cross-scope inbox and delivery reads and records scope-specific deny/allow audit entries', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'p30-02-xscope' })
    stacks.push(stack)

    const owner = stack.owner
    unwrapOk(
      await owner.organization.command('commit', {
        requestId: asRequestId('p30-02-setup'),
        changes: [
          { kind: 'createScope', id: 's_alpha', name: 'Alpha Scope', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
          { kind: 'createScope', id: 's_beta', name: 'Beta Scope', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
          { kind: 'createParticipant', id: 'p_reader', participantKind: 'agent', name: 'Scoped Reader' },
          { kind: 'grantCapability', id: 'g_alpha_read', principalId: 'p_reader', capability: 'messaging.read', scopeId: 's_alpha' },
        ],
      }),
    )
    unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: asRequestId('p30-02-bind-reader'),
        participantId: 'p_reader',
        endpointRef: 'dsh:reader-p30-02',
      }),
    )

    // Owner delivers one message in s_alpha and one in s_beta to p_reader
    unwrapOk(
      await owner.messaging.command('send', {
        requestId: asRequestId('p30-02-msg-alpha'),
        to: 'p_reader',
        scopeId: 's_alpha',
        kind: 'direct',
        content: [{ kind: 'text', text: 'Alpha secret update' }],
        delivery: 'inbox',
      }),
    )
    const betaSent = unwrapOk(
      await owner.messaging.command('send', {
        requestId: asRequestId('p30-02-msg-beta'),
        to: 'p_reader',
        scopeId: 's_beta',
        kind: 'direct',
        content: [{ kind: 'text', text: 'Beta confidential update' }],
        delivery: 'inbox',
      }),
    )

    const reader = await authenticateDsh(stack, 'reader-p30-02')

    // Allowed read in s_alpha leaves a fresh allow audit entry
    const beforeAlpha = await auditIds(owner)
    const alphaInbox = unwrapOk(await reader.messaging.query('inbox', { scopeId: 's_alpha' }))
    expect(alphaInbox.items).toHaveLength(1)
    const alphaAudit = await newAuditSince(owner, beforeAlpha)
    const allowRead = alphaAudit.find(
      a => a.actorId === 'p_reader' && a.action === 'messaging.read' && a.scopeId === 's_alpha' && a.decision === 'allow',
    )
    expect(allowRead).toBeDefined()
    expect(allowRead!.reason).toBe('allow-grant')

    // Refused cross-scope inbox read in s_beta leaves a fresh deny audit entry
    const beforeBetaInbox = await auditIds(owner)
    const betaInbox = await reader.messaging.query('inbox', { scopeId: 's_beta' })
    expect(unwrapErr(betaInbox).code).toBe('FORBIDDEN')
    const betaInboxAudit = await newAuditSince(owner, beforeBetaInbox)
    const denyInbox = betaInboxAudit.find(
      a => a.actorId === 'p_reader' && a.action === 'messaging.read' && a.scopeId === 's_beta' && a.decision === 'deny',
    )
    expect(denyInbox).toBeDefined()
    expect(denyInbox!.reason).toBe('default-deny')

    // Refused cross-scope delivery status read in s_beta leaves a second distinct deny audit entry
    const beforeBetaDelivery = await auditIds(owner)
    const betaDelivery = await reader.messaging.query('delivery', { deliveryId: betaSent.deliveryId })
    expect(unwrapErr(betaDelivery).code).toBe('FORBIDDEN')
    const betaDeliveryAudit = await newAuditSince(owner, beforeBetaDelivery)
    const denyDelivery = betaDeliveryAudit.find(
      a => a.actorId === 'p_reader' && a.action === 'messaging.read' && a.scopeId === 's_beta' && a.decision === 'deny',
    )
    expect(denyDelivery).toBeDefined()
    expect(denyDelivery!.reason).toBe('default-deny')
    expect(denyDelivery!.id).not.toBe(denyInbox!.id)

    assertNoSecretLeak(await listAudit(owner), [stack.ownerSecret()], 'P30-02 audit trail')
  })

  it('P30-03: immediately refuses a revoked binding token across MCP ingress and bound clients with clean audit records', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'p30-03-revoke' })
    stacks.push(stack)
    const fakeProvider = createE2eFakeProvider({ id: 'fake:p30-03', harness: 'codex', clock: stack.clock })
    await stack.registerProvider(fakeProvider.provider)

    const owner = stack.owner
    unwrapOk(
      await owner.organization.command('commit', {
        requestId: asRequestId('p30-03-setup'),
        changes: [
          { kind: 'createParticipant', id: 'p_ephemeral', participantKind: 'agent', name: 'Ephemeral Worker' },
          { kind: 'grantCapability', id: 'g_eph_all', principalId: 'p_ephemeral', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
        ],
      }),
    )

    const attRef: ToolAttachmentRef = unwrapOk(
      await stack.agentTools!.attachments.issueAttachmentRef(stack.principalOf(owner), { participantId: 'p_ephemeral' }),
    )
    const created = unwrapOk(
      await owner.session.command('create', {
        providerInstanceId: fakeProvider.providerId,
        requestId: asRequestId('p30-03-create'),
        toolAttachmentRef: attRef,
      }),
    )
    const resolved = fakeProvider.dispatches.find(d => d.op === 'create')!.toolAttachment!
    const token = resolved.launch.env['CONDUCTABLE_BINDING_TOKEN']!
    const brokerUrl = resolved.launch.env['CONDUCTABLE_BROKER_URL']!
    const secrets = [stack.ownerSecret(), token, brokerUrl]

    const mcp = spawnE2eMcpClient(resolved.launch.command, resolved.launch.args, resolved.launch.env)
    mcpClients.push(mcp)
    await mcp.request('initialize')

    // Active token works before revocation
    unwrapOk(await mcp.callTool('conductable_inbox', {}))

    // Also authenticate a BoundClientV1 directly with the same token
    const boundClient = unwrapOk(
      await stack.access.authenticate({
        kind: 'endpointBinding',
        ingressId: stack.agentTools!.mcpIngress.id,
        token,
      }),
    )

    // Revoke the binding and assert the fresh revoke audit entry
    const beforeRevoke = await auditIds(owner)
    unwrapOk(
      await owner.organization.command('revoke', {
        requestId: asRequestId('p30-03-revoke'),
        target: { kind: 'binding', bindingId: created.toolBinding!.bindingId },
      }),
    )
    const revokeAuditEntries = await newAuditSince(owner, beforeRevoke)
    const revokeAudit = revokeAuditEntries.find(
      a => a.action === 'organization.revoke' && a.scopeId === DEFAULT_PERSONAL_SCOPE_ID && a.decision === 'allow',
    )
    expect(revokeAudit).toBeDefined()
    expect(revokeAudit!.actorId).toBe('owner')
    expect(revokeAudit!.reason).toBe('local-owner')

    // Both the live MCP bridge and the existing BoundClientV1 are immediately refused with FORBIDDEN
    // at ingress / principal.check() before AuthorityAdapterV1.authorize (no new org audit entry emitted).
    const beforePostRevoke = await auditIds(owner)
    expect(unwrapErr(await mcp.callTool('conductable_inbox', {})).code).toBe('FORBIDDEN')
    expect(unwrapErr(boundClient.check()).code).toBe('FORBIDDEN')
    expect(unwrapErr(await boundClient.messaging.query('inbox', {})).code).toBe('FORBIDDEN')
    expect(await newAuditSince(owner, beforePostRevoke)).toHaveLength(0)

    assertNoSecretLeak(await listAudit(owner), secrets, 'P30-03 audit trail')
  })
})
