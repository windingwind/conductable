/**
 * M2 Integration Candidate Joint Gate A.3 (directive §3, §5, §10, m6, ADR-0006, ADR-0007):
 * Credential isolation across composed `@conductable/organization`, `@conductable/session`
 * (`AccessServiceV1` + `SessionRegistryV1`), `@conductable/messaging`, and `@conductable/agent-tools`.
 *
 * Verifies:
 * 1. Owner secret (file-backed, mode 0600 under `artifacts/tmp/`), binding tokens
 *    (`CONDUCTABLE_BINDING_TOKEN`), and harness launch env (`CONDUCTABLE_BROKER_URL`) NEVER
 *    appear in DTOs, events, session command ledgers, SQLite tables, tool schemas, serialized
 *    attachments, or error messages.
 * 2. A revoked binding stays refused (`FORBIDDEN`) both live AND across a full stack restart
 *    from persisted SQLite DBs + `owner.secret`, while a non-revoked attached session cleanly
 *    remints a fresh ephemeral bearer token after restart.
 */
import { statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type { BoundClientV1 } from '../../../packages/api-v1/src/access/index.js'
import { asRequestId } from '../../../packages/api-v1/src/common/index.js'
import type { InboxEventV1, SendReceiptV1 } from '../../../packages/api-v1/src/messaging/index.js'
import type { OrganizationChangeEventV1 } from '../../../packages/api-v1/src/organization/index.js'
import type { RuntimeEventV1, SessionCommandReceiptV1, ToolAttachmentRef } from '../../../packages/api-v1/src/session/index.js'
import { DEFAULT_PERSONAL_SCOPE_ID } from '../../../packages/organization/src/index.js'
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
} from '../support/compose.js'

function dumpSqliteTables(dbPath: string): string {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>
    const dump: Record<string, unknown[]> = {}
    for (const { name } of tables) {
      dump[name] = db.prepare(`SELECT * FROM "${name}"`).all()
    }
    return JSON.stringify(dump)
  } finally {
    db.close()
  }
}

describe('E2E Authz A.3: credential isolation and revoked-binding persistence across restart', () => {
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

  it('never leaks owner secret, binding tokens, or launch env into DTOs, events, ledgers, SQLite, schemas, or errors', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'authz-cred-iso' })
    stacks.push(stack)
    const fakeProvider = createE2eFakeProvider({ id: 'fake:cred-iso', harness: 'codex', clock: stack.clock })
    await stack.registerProvider(fakeProvider.provider)

    const ownerSecret = stack.ownerSecret()
    // File-backed owner secret must be mode 0600 on disk
    const mode = statSync(stack.ownerSecretPath).mode & 0o777
    expect(mode).toBe(0o600)

    const owner = await stack.authenticateOwner()

    // Subscribe to session and org streams on owner; subscribe to inbox as recipient p_peer below
    const sessionEvents: RuntimeEventV1[] = []
    const orgEvents: OrganizationChangeEventV1[] = []
    const inboxEvents: InboxEventV1[] = []
    owner.session.subscribe({}, e => sessionEvents.push(e))
    owner.organization.subscribe(e => orgEvents.push(e))

    unwrapOk(
      await owner.organization.command('commit', {
        requestId: asRequestId('cred-setup'),
        changes: [
          { kind: 'createParticipant', id: 'p_codex', participantKind: 'agent', name: 'Codex Worker' },
          { kind: 'createParticipant', id: 'p_peer', participantKind: 'agent', name: 'Peer Agent' },
          { kind: 'grantCapability', principalId: 'p_codex', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
          { kind: 'grantCapability', principalId: 'p_peer', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
        ],
      }),
    )
    unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: asRequestId('cred-bind-peer'),
        participantId: 'p_peer',
        endpointRef: 'dsh:peer-cred-iso',
      }),
    )
    const peer: BoundClientV1 = unwrapOk(
      await stack.access.authenticate({
        kind: 'hostCall',
        ingressId: stack.agentTools!.dshIngress.id,
        context: { agent: 'peer-cred-iso' },
      }),
    )
    stack.msgRegistry.register('endpoint', {
      id: 'dsh',
      async deliver(_address, outbound) {
        return outbound.members.map(m => ({
          deliveryId: m.deliveryId,
          receipt: { kind: 'delivered' as const },
        }))
      },
    })
    peer.messaging.subscribe({}, e => inboxEvents.push(e))

    // Issue a real ToolAttachmentRef and create a session through SessionServiceV1
    const attachmentRef: ToolAttachmentRef = unwrapOk(
      await stack.agentTools!.attachments.issueAttachmentRef(stack.principalOf(owner), {
        participantId: 'p_codex',
      }),
    )
    const createReceipt = unwrapOk(
      await owner.session.command('create', {
        providerInstanceId: fakeProvider.providerId,
        requestId: asRequestId('cred-create-sess'),
        initialPrompt: 'Hello with attached tools',
        toolAttachmentRef: attachmentRef,
      }),
    )
    const sessionId = createReceipt.sessionId!

    // The provider received the ResolvedToolAttachmentV1 in-memory via ProviderDispatchOptionsV1
    const createDispatch = fakeProvider.dispatches.find(d => d.op === 'create')
    expect(createDispatch?.toolAttachment).toBeDefined()
    const resolved = createDispatch!.toolAttachment!
    const bindingToken = resolved.launch.env['CONDUCTABLE_BINDING_TOKEN']!
    const brokerUrl = resolved.launch.env['CONDUCTABLE_BROKER_URL']!
    expect(bindingToken.length).toBeGreaterThanOrEqual(32)
    expect(brokerUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+/)

    // Exercise the real stdio MCP bridge with the active binding token to generate messaging & audit records
    const mcp = spawnE2eMcpClient(resolved.launch.command, resolved.launch.args, resolved.launch.env)
    mcpClients.push(mcp)
    await mcp.request('initialize')
    const sendRes = unwrapOk(
      await mcp.callTool<SendReceiptV1>('conductable_send', {
        requestId: 'mcp-send-1',
        to: 'p_peer',
        scopeId: DEFAULT_PERSONAL_SCOPE_ID,
        kind: 'direct',
        content: [{ kind: 'text', text: 'Message from isolated MCP session' }],
        delivery: 'inbox',
      }),
    )
    expect(sendRes.deliveryId).toBeTruthy()
    // Drain outbox deterministically so the delivery settles and emits a live InboxEventV1 to p_peer
    await stack.msgRuntime.worker.processOnce()

    // Wait for recipient p_peer's inbox subscription to receive the matching event
    const hasReceivedEvent = () =>
      inboxEvents.some(e => e.kind === 'delivered' && e.entry.message.id === sendRes.messageId)
    for (let i = 0; i < 40 && !hasReceivedEvent(); i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(sessionEvents.length).toBeGreaterThan(0)
    expect(orgEvents.length).toBeGreaterThan(0)
    expect(hasReceivedEvent()).toBe(true)

    const peerInbox = unwrapOk(await peer.messaging.query('inbox', {}))
    expect(peerInbox.items.some(i => i.message.id === sendRes.messageId)).toBe(true)
    const peerDelivery = unwrapOk(await peer.messaging.query('delivery', { deliveryId: sendRes.deliveryId }))
    expect(peerDelivery.messageId).toBe(sendRes.messageId)

    // Collect errors from invalid authentication attempts (must NEVER echo secret material)
    const badOwnerSecret = 'wrong-owner-secret-value-never-echo-me-12345'
    const badToken = 'wrong-binding-token-value-never-echo-me-67890'
    const errBadOwner = unwrapErr(await stack.access.authenticate({ kind: 'localOwner', secret: badOwnerSecret }))
    const errBadToken = unwrapErr(
      await stack.access.authenticate({
        kind: 'endpointBinding',
        ingressId: stack.agentTools!.mcpIngress.id,
        token: badToken,
      }),
    )
    const errMalformed = unwrapErr(
      await stack.access.authenticate({ kind: 'localOwner', secret: ownerSecret, extra: 'nope' } as never),
    )

    const allSecrets = [ownerSecret, bindingToken, brokerUrl, badOwnerSecret, badToken]

    // 1. Serialized attachment & tool schemas
    assertNoSecretLeak(resolved, [ownerSecret, bindingToken, brokerUrl], 'JSON.stringify(ResolvedToolAttachmentV1)')
    assertNoSecretLeak(stack.agentTools!.toolDescriptors, allSecrets, 'agent-tools descriptors')

    // 2. Session DTOs & command ledger
    assertNoSecretLeak(createReceipt, allSecrets, 'CreateSessionReceipt')
    assertNoSecretLeak(unwrapOk(await owner.session.query('get', { sessionId })), allSecrets, 'SessionObservation(get)')
    assertNoSecretLeak(unwrapOk(await owner.session.query('list', {})), allSecrets, 'SessionObservation(list)')
    assertNoSecretLeak(
      unwrapOk(await owner.session.query('commandStatus', { requestId: asRequestId('cred-create-sess') })),
      allSecrets,
      'SessionCommandRecord(commandStatus)',
    )

    // 3. Organization & Messaging DTOs (non-empty recipient inbox + delivery)
    assertNoSecretLeak(unwrapOk(await owner.organization.query('bindings', {})), allSecrets, 'Organization bindings')
    assertNoSecretLeak(unwrapOk(await owner.organization.query('audit', {})), allSecrets, 'Organization audit')
    assertNoSecretLeak(peerInbox, allSecrets, 'Recipient Messaging inbox')
    assertNoSecretLeak(peerDelivery, allSecrets, 'Recipient Messaging delivery')
    assertNoSecretLeak(sendRes, allSecrets, 'Messaging SendReceipt')

    // 4. All captured events across all three domains
    assertNoSecretLeak(sessionEvents, allSecrets, 'RuntimeEventV1 stream')
    assertNoSecretLeak(orgEvents, allSecrets, 'OrganizationChangeEventV1 stream')
    assertNoSecretLeak(inboxEvents, allSecrets, 'InboxEventV1 stream')

    // 5. All authentication error responses
    assertNoSecretLeak([errBadOwner, errBadToken, errMalformed], allSecrets, 'Auth error responses')

    // 6. Persisted SQLite databases on disk
    assertNoSecretLeak(dumpSqliteTables(stack.orgDbPath), allSecrets, 'organization.sqlite')
    assertNoSecretLeak(dumpSqliteTables(stack.msgDbPath), allSecrets, 'messaging.sqlite')
  })

  it('keeps a revoked binding refused across a full stack restart while non-revoked sessions remint fresh tokens', async () => {
    let stack = await composeM2Stack({ dirPrefix: 'authz-revoke-restart' })
    stacks.push(stack)
    const provider1 = createE2eFakeProvider({ id: 'fake:restart-iso', harness: 'codex', clock: stack.clock })
    await stack.registerProvider(provider1.provider)

    const initialOwnerSecret = stack.ownerSecret()
    const owner1 = await stack.authenticateOwner()

    unwrapOk(
      await owner1.organization.command('commit', {
        requestId: asRequestId('restart-setup'),
        changes: [
          { kind: 'createParticipant', id: 'p_revoked', participantKind: 'agent', name: 'Revoked Agent' },
          { kind: 'createParticipant', id: 'p_active', participantKind: 'agent', name: 'Active Agent' },
          { kind: 'createParticipant', id: 'p_dsh_rev', participantKind: 'agent', name: 'Revoked DSH Agent' },
          { kind: 'grantCapability', principalId: 'p_revoked', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
          { kind: 'grantCapability', principalId: 'p_active', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
          { kind: 'grantCapability', principalId: 'p_dsh_rev', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
        ],
      }),
    )

    // Bind a DSH endpoint we will revoke too
    const dshBind = unwrapOk(
      await owner1.organization.command('bindEndpoint', {
        requestId: asRequestId('bind-dsh-rev'),
        participantId: 'p_dsh_rev',
        endpointRef: 'dsh:dsh-rev-1',
      }),
    )

    // Create two attached sessions: one to revoke, one to remain active
    const ownerPrincipal = stack.principalOf(owner1)
    const refRevoked: ToolAttachmentRef = unwrapOk(
      await stack.agentTools!.attachments.issueAttachmentRef(ownerPrincipal, { participantId: 'p_revoked' }),
    )
    const refActive: ToolAttachmentRef = unwrapOk(
      await stack.agentTools!.attachments.issueAttachmentRef(ownerPrincipal, { participantId: 'p_active' }),
    )

    const createdRevoked = unwrapOk(
      await owner1.session.command('create', {
        providerInstanceId: provider1.providerId,
        requestId: asRequestId('create-revoked-sess'),
        toolAttachmentRef: refRevoked,
      }),
    )
    const createdActive = unwrapOk(
      await owner1.session.command('create', {
        providerInstanceId: provider1.providerId,
        requestId: asRequestId('create-active-sess'),
        toolAttachmentRef: refActive,
      }),
    )
    const revokedSessRef = createdRevoked.created!.sessionRef
    const activeSessRef = createdActive.created!.sessionRef

    const revokedDispatch1 = provider1.dispatches.find(
      d => d.op === 'create' && d.toolAttachment?.binding.participantId === 'p_revoked',
    )!
    const activeDispatch1 = provider1.dispatches.find(
      d => d.op === 'create' && d.toolAttachment?.binding.participantId === 'p_active',
    )!
    const preRestartRevokedToken = revokedDispatch1.toolAttachment!.launch.env['CONDUCTABLE_BINDING_TOKEN']!
    const preRestartActiveToken = activeDispatch1.toolAttachment!.launch.env['CONDUCTABLE_BINDING_TOKEN']!

    // Before revocation, the MCP bridge works
    const mcpRevoked = spawnE2eMcpClient(
      revokedDispatch1.toolAttachment!.launch.command,
      revokedDispatch1.toolAttachment!.launch.args,
      revokedDispatch1.toolAttachment!.launch.env,
    )
    mcpClients.push(mcpRevoked)
    await mcpRevoked.request('initialize')
    unwrapOk(
      await mcpRevoked.callTool('conductable_send', {
        requestId: 'before-revoke-send',
        to: 'p_active',
        scopeId: DEFAULT_PERSONAL_SCOPE_ID,
        kind: 'direct',
        content: [{ kind: 'text', text: 'Works before revoke' }],
        delivery: 'inbox',
      }),
    )

    // Revoke both p_revoked's MCP session binding and p_dsh_rev's DSH binding
    const revokedBindingId = createdRevoked.toolBinding!.bindingId
    unwrapOk(
      await owner1.organization.command('revoke', {
        requestId: asRequestId('revoke-mcp-binding'),
        target: { kind: 'binding', bindingId: revokedBindingId },
      }),
    )
    unwrapOk(
      await owner1.organization.command('revoke', {
        requestId: asRequestId('revoke-dsh-binding'),
        target: { kind: 'binding', bindingId: dshBind.bindingId },
      }),
    )

    // Live checks immediately after revocation: MCP tool call & session.send both fail closed with FORBIDDEN
    const dispatchesBeforeRevokeSend = provider1.dispatches.length
    const liveMcpAfterRevoke = await mcpRevoked.callTool('conductable_inbox', {})
    expect(unwrapErr(liveMcpAfterRevoke).code).toBe('FORBIDDEN')
    const liveSendAfterRevoke = unwrapOk(
      await owner1.session.command('send', {
        sessionId: revokedSessRef.id,
        requestId: asRequestId('send-after-revoke-live'),
        content: 'Should fail closed because binding is revoked',
      }),
    )
    expect(liveSendAfterRevoke.state).toBe('failed')
    expect(liveSendAfterRevoke.error?.code).toBe('FORBIDDEN')
    expect(provider1.dispatches.length).toBe(dispatchesBeforeRevokeSend)

    await mcpRevoked.close()
    mcpClients.pop()

    // FULL RESTART: tear down all in-memory services and reopen from the same on-disk SQLite DBs & owner.secret
    stack = await stack.restart()
    stacks[stacks.length - 1] = stack

    // Same persisted owner.secret still authenticates
    expect(stack.ownerSecret()).toBe(initialOwnerSecret)
    const owner2 = await stack.authenticateOwner()

    // Re-register the provider (simulating persisted native sessions discovered after host restart)
    provider1.bumpGeneration()
    await stack.registerProvider(provider1.provider)

    // 1. Revoked MCP binding stays refused after restart on resolver.resolve({ kind: 'sessionRef' })
    await expect(
      stack.agentTools!.attachments.resolver.resolve({ kind: 'sessionRef', sessionRef: revokedSessRef }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })

    // 2. Revoked MCP binding stays refused on session.send after restart (never reaches provider)
    const dispatchesBeforeRestartSend = provider1.dispatches.length
    const postRestartSendRevoked = unwrapOk(
      await owner2.session.command('send', {
        sessionId: revokedSessRef.id,
        requestId: asRequestId('send-after-restart-revoked'),
        content: 'Must stay refused across restart',
      }),
    )
    expect(postRestartSendRevoked.state).toBe('failed')
    expect(postRestartSendRevoked.error?.code).toBe('FORBIDDEN')
    expect(provider1.dispatches.length).toBe(dispatchesBeforeRestartSend)

    // 3. Old pre-restart bearer tokens (both revoked and active) are refused after restart (ephemeral memory-only)
    expect(
      unwrapErr(
        await stack.access.authenticate({
          kind: 'endpointBinding',
          ingressId: stack.agentTools!.mcpIngress.id,
          token: preRestartRevokedToken,
        }),
      ).code,
    ).toBe('FORBIDDEN')
    expect(
      unwrapErr(
        await stack.access.authenticate({
          kind: 'endpointBinding',
          ingressId: stack.agentTools!.mcpIngress.id,
          token: preRestartActiveToken,
        }),
      ).code,
    ).toBe('FORBIDDEN')

    // 4. Revoked DSH hostCall endpoint stays refused across restart
    const postRestartDsh = await stack.agentTools!.invokeDshNativeTool(
      { agent: 'dsh-rev-1' },
      'conductable_inbox',
      {},
    )
    expect(unwrapErr(postRestartDsh).code).toBe('FORBIDDEN')

    // 5. Non-revoked active session cleanly remints a fresh ephemeral token on post-restart send and works end-to-end
    const postRestartSendActive = unwrapOk(
      await owner2.session.command('send', {
        sessionId: activeSessRef.id,
        requestId: asRequestId('send-after-restart-active'),
        content: 'Active session survives restart with fresh token',
      }),
    )
    expect(['accepted', 'completed']).toContain(postRestartSendActive.state)

    const remintedDispatch = provider1.dispatches
      .toReversed()
      .find(d => d.op === 'send' && d.sessionRef?.id === activeSessRef.id)
    expect(remintedDispatch?.toolAttachment).toBeDefined()
    const remintedToken = remintedDispatch!.toolAttachment!.launch.env['CONDUCTABLE_BINDING_TOKEN']!
    expect(remintedToken).not.toBe(preRestartActiveToken)

    const mcpActive2 = spawnE2eMcpClient(
      remintedDispatch!.toolAttachment!.launch.command,
      remintedDispatch!.toolAttachment!.launch.args,
      remintedDispatch!.toolAttachment!.launch.env,
    )
    mcpClients.push(mcpActive2)
    await mcpActive2.request('initialize')
    const inboxAfterRestart = unwrapOk(await mcpActive2.callTool<{ items: unknown[] }>('conductable_inbox', {}))
    expect(inboxAfterRestart.items.length).toBeGreaterThanOrEqual(1)
  })

  it('enforces session.attachTools scope authorization and requester-namespace binding on toolAttachmentRef through real entry points', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'authz-attach-tools' })
    stacks.push(stack)
    const fakeProvider = createE2eFakeProvider({ id: 'fake:attach-authz', harness: 'codex', clock: stack.clock })
    await stack.registerProvider(fakeProvider.provider)

    const owner = stack.owner

    unwrapOk(
      await owner.organization.command('commit', {
        requestId: asRequestId('attach-authz-setup'),
        changes: [
          { kind: 'createScope', id: 's_team', name: 'Team Scope', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
          { kind: 'createScope', id: 's_child', name: 'Child Scope', parentUnitId: 's_team' },
          { kind: 'createScope', id: 's_other', name: 'Other Scope', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
          { kind: 'createParticipant', id: 'p_attacher', participantKind: 'agent', name: 'Authorized Attacher' },
          { kind: 'createParticipant', id: 'p_unauth', participantKind: 'agent', name: 'Unprivileged Caller' },
          { kind: 'createParticipant', id: 'p_thief', participantKind: 'agent', name: 'Cross-Requester Thief' },
          { kind: 'createParticipant', id: 'p_target', participantKind: 'agent', name: 'Attached Target' },
          // p_attacher has session.attachTools ONLY in s_child, plus session.create on fakeProvider
          { kind: 'grantCapability', id: 'g_att_tools', principalId: 'p_attacher', capability: 'session.attachTools', scopeId: 's_child' },
          { kind: 'grantCapability', id: 'g_att_create', principalId: 'p_attacher', capability: 'session.create', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
          // p_thief has session.create (can create sessions) but must NEVER redeem p_attacher's toolAttachmentRef
          { kind: 'grantCapability', id: 'g_thief_create', principalId: 'p_thief', capability: 'session.create', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
        ],
      }),
    )

    for (const [id, ep] of [
      ['p_attacher', 'dsh:attacher-1'],
      ['p_unauth', 'dsh:unauth-att-1'],
      ['p_thief', 'dsh:thief-1'],
    ] as const) {
      unwrapOk(
        await owner.organization.command('bindEndpoint', {
          requestId: asRequestId(`bind-${id}`),
          participantId: id,
          endpointRef: ep,
        }),
      )
    }

    const attacher: BoundClientV1 = unwrapOk(
      await stack.access.authenticate({
        kind: 'hostCall',
        ingressId: stack.agentTools!.dshIngress.id,
        context: { agent: 'attacher-1' },
      }),
    )
    const unauth: BoundClientV1 = unwrapOk(
      await stack.access.authenticate({
        kind: 'hostCall',
        ingressId: stack.agentTools!.dshIngress.id,
        context: { agent: 'unauth-att-1' },
      }),
    )
    const thief: BoundClientV1 = unwrapOk(
      await stack.access.authenticate({
        kind: 'hostCall',
        ingressId: stack.agentTools!.dshIngress.id,
        context: { agent: 'thief-1' },
      }),
    )

    // 1. Unauthorized caller cannot issue a toolAttachmentRef -> FORBIDDEN
    const unauthIssue = await stack.agentTools!.attachments.issueAttachmentRef(stack.principalOf(unauth), {
      participantId: 'p_target',
      scopeId: 's_child',
    })
    expect(unwrapErr(unauthIssue).code).toBe('FORBIDDEN')

    // 2. Scope widening on session.attachTools refused (s_child grant does not authorize parent s_team or sibling s_other)
    expect(
      unwrapErr(
        await stack.agentTools!.attachments.issueAttachmentRef(stack.principalOf(attacher), {
          participantId: 'p_target',
          scopeId: 's_team',
        }),
      ).code,
    ).toBe('FORBIDDEN')
    expect(
      unwrapErr(
        await stack.agentTools!.attachments.issueAttachmentRef(stack.principalOf(attacher), {
          participantId: 'p_target',
          scopeId: 's_other',
        }),
      ).code,
    ).toBe('FORBIDDEN')

    // 3. Authorized caller issues a toolAttachmentRef in s_child
    const stolenCandidateRef: ToolAttachmentRef = unwrapOk(
      await stack.agentTools!.attachments.issueAttachmentRef(stack.principalOf(attacher), {
        participantId: 'p_target',
        scopeId: 's_child',
      }),
    )

    // 4. Cross-requester hijack via real session.command('create') -> fails with FORBIDDEN before provider dispatch
    const dispatchesBeforeHijack = fakeProvider.dispatches.length
    const thiefReceipt: SessionCommandReceiptV1 = unwrapOk(
      await thief.session.command('create', {
        providerInstanceId: fakeProvider.providerId,
        requestId: asRequestId('thief-hijack-create'),
        toolAttachmentRef: stolenCandidateRef,
      }),
    )
    expect(thiefReceipt.state).toBe('failed')
    expect(thiefReceipt.error?.code).toBe('FORBIDDEN')
    expect(fakeProvider.dispatches.length).toBe(dispatchesBeforeHijack)

    // Failed create also releases the compromised ref so even the original requester cannot reuse it
    const afterReleaseReceipt: SessionCommandReceiptV1 = unwrapOk(
      await attacher.session.command('create', {
        providerInstanceId: fakeProvider.providerId,
        requestId: asRequestId('attacher-after-release'),
        toolAttachmentRef: stolenCandidateRef,
      }),
    )
    expect(afterReleaseReceipt.state).toBe('failed')
    expect(afterReleaseReceipt.error?.code).toBe('FORBIDDEN')

    // 5. Legitimate requester issues a fresh ref and redeems it via real session.command('create') -> succeeds
    const validRef: ToolAttachmentRef = unwrapOk(
      await stack.agentTools!.attachments.issueAttachmentRef(stack.principalOf(attacher), {
        participantId: 'p_target',
        scopeId: 's_child',
      }),
    )
    const okCreate: SessionCommandReceiptV1 = unwrapOk(
      await attacher.session.command('create', {
        providerInstanceId: fakeProvider.providerId,
        requestId: asRequestId('attacher-valid-create'),
        toolAttachmentRef: validRef,
      }),
    )
    expect(['dispatched', 'accepted', 'completed']).toContain(okCreate.state)
    expect(okCreate.toolBinding?.participantId).toBe('p_target')

    // 6. Replaying an already-confirmed ref on a second create -> FORBIDDEN before provider dispatch
    const dispatchesBeforeReplay = fakeProvider.dispatches.length
    const replayRefReceipt: SessionCommandReceiptV1 = unwrapOk(
      await attacher.session.command('create', {
        providerInstanceId: fakeProvider.providerId,
        requestId: asRequestId('attacher-replay-ref'),
        toolAttachmentRef: validRef,
      }),
    )
    expect(replayRefReceipt.state).toBe('failed')
    expect(replayRefReceipt.error?.code).toBe('FORBIDDEN')
    expect(fakeProvider.dispatches.length).toBe(dispatchesBeforeReplay)
  })
})
