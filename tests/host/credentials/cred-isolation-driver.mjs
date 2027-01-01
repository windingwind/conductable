/**
 * Real-DSH-host Cordis driver plugin for the credential-isolation joint gate (`tests/host/credentials/`).
 *
 * Runs inside the unmodified pinned DSH 0.4.1-alpha.1 host with the real built `@conductable/session`,
 * `@conductable/organization`, `@conductable/messaging`, `@conductable/agent-tools`, and
 * `@conductable/provider-dsh` packages. Executes a full turn with a real native approval round trip
 * and a real `conductable_send` tool call, capturing every DTO, event, captured model prompt, and
 * tool schema for out-of-process canary scanning.
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const name = 'conductable-cred-isolation-driver'
export const inject = [
  'agents',
  'sessions',
  'sessionPersistence',
  'llm',
  'tools',
  'approval',
  'conductableAccessV1',
  'conductableSessionV1',
  'conductableOrganizationV1',
  'conductableMessagingV1',
]

function record(tracePath, event, data = {}) {
  appendFileSync(tracePath, `${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`)
}

function textChunks(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 8, outputTokens: text.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function toolCallChunks(callId, toolName, args) {
  const argumentsJson = JSON.stringify(args)
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: callId, name: toolName, argumentsDelta: argumentsJson },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: toolName, arguments: argumentsJson } },
    { type: 'usage', usage: { inputTokens: 8, outputTokens: 6 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

async function waitFor(predicate, timeoutMs = 15_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await predicate()
    if (val) return val
    await new Promise(r => setTimeout(r, 25))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`)
}

export function apply(ctx) {
  const tracePath = process.env.CONDUCTABLE_CRED_TRACE
  const artifactsPath = process.env.CONDUCTABLE_CRED_ARTIFACTS
  const canaryOutPath = process.env.CONDUCTABLE_CRED_CANARIES_OUT
  const ownerSecretPath = process.env.CONDUCTABLE_CRED_OWNER_SECRET_PATH
  const providerDshPath = process.env.CONDUCTABLE_PROVIDER_DSH_MODULE
  const agentToolsPath = process.env.CONDUCTABLE_AGENT_TOOLS_MODULE
  if (!tracePath || !artifactsPath || !canaryOutPath || !ownerSecretPath || !providerDshPath || !agentToolsPath) {
    return
  }

  const capturedPrompts = []
  const script = []

  const adapter = {
    providerInfo(provider) { return { id: provider, name: provider } },
    providerRetryPolicy() { return undefined },
    imageRequestPricing() { return undefined },
    imageRequestTarget(_p, _m, image) {
      return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes }
    },
    async listModels() { return [] },
    async resolveModel(provider, model) { return { provider, id: model, name: model } },
    async prepareCall(provider, model, signal) {
      return { model: await this.resolveModel(provider, model, signal), stream: opts => this.stream(opts) }
    },
    async *stream(options) {
      // Capture the exact system prompt, messages, and tool schemas handed to the model.
      capturedPrompts.push({
        system: options.system ?? null,
        messages: options.messages ?? [],
        tools: options.tools ?? [],
      })
      const next = script.shift()
      if (!next) throw new Error('cred-isolation script exhausted')
      for (const chunk of next) {
        if (options.signal?.aborted) throw new Error('aborted')
        yield chunk
      }
    },
  }
  ctx.effect(() => ctx.llm.registerAdapter(['cred-scripted'], adapter))

  const run = async () => {
    const disposers = []
    let tempAgentTools = undefined
    try {
      const providerDshMod = await import(pathToFileURL(providerDshPath).href)
      const agentToolsMod = await import(pathToFileURL(agentToolsPath).href)

      const access = ctx.get('conductableAccessV1')
      const session = ctx.get('conductableSessionV1')
      if (!access || !session) throw new Error('missing conductableAccessV1 or conductableSessionV1')

      // Authenticate using the planted owner canary stored in owner.secret (mode 0600)
      const ownerSecret = readFileSync(ownerSecretPath, 'utf8').trim()
      const ownerAuth = await access.authenticate({ kind: 'localOwner', secret: ownerSecret })
      if (!ownerAuth.ok) throw new Error(`owner authenticate failed: ${ownerAuth.error.code}`)
      const owner = ownerAuth.value

      // Capture live events across all 3 domains
      const sessionEvents = []
      const orgEvents = []
      const inboxEvents = []
      disposers.push(owner.session.subscribe({}, ev => sessionEvents.push(ev)))
      disposers.push(owner.organization.subscribe(ev => orgEvents.push(ev)))
      disposers.push(owner.messaging.subscribe({}, ev => inboxEvents.push(ev)))

      // Set up participants p_dsh (agent) and p_peer (recipient)
      const commitRes = await owner.organization.command('commit', {
        requestId: 'cred-iso-org-setup',
        changes: [
          { kind: 'createParticipant', id: 'p_dsh', participantKind: 'agent', name: 'DSH Isolated Agent' },
          { kind: 'createParticipant', id: 'p_peer', participantKind: 'agent', name: 'Peer Recipient' },
          { kind: 'grantCapability', id: 'g_dsh_all', principalId: 'p_dsh', capability: '*', scopeId: 'personal' },
          { kind: 'grantCapability', id: 'g_peer_all', principalId: 'p_peer', capability: '*', scopeId: 'personal' },
        ],
      })
      if (!commitRes.ok) throw new Error(`org commit failed: ${commitRes.error.code}`)

      // Bind p_peer to a DSH endpoint so we can read its inbox too
      const peerBindRes = await owner.organization.command('bindEndpoint', {
        requestId: 'cred-iso-bind-peer',
        participantId: 'p_peer',
        endpointRef: 'dsh:peer-cred-agent',
      })
      if (!peerBindRes.ok) throw new Error(`peer bind failed: ${peerBindRes.error.code}`)

      // Register real DshRuntimeProvider on SessionRegistryV1
      const provider = providerDshMod.createDshRuntimeProvider(providerDshMod.createCordisDshHostPort(ctx), {
        providerInstanceId: 'dsh:cred-iso',
        runtimeVersion: '0.4.1-alpha.1',
        defaultLlmProvider: 'cred-scripted',
        defaultLlmModel: 'cred-iso-scripted-1',
      })
      disposers.push(
        session.register('provider', {
          id: provider.describe().id,
          apiRange: '^1.0.0',
          capabilities: provider.describe().supportedCapabilities,
          implementation: provider,
        }),
      )

      // Gate `conductable_send` behind a real DSH native approval request
      disposers.push(
        ctx.on(
          'tools/pre-execute',
          (exec, next) => {
            if (exec.name === 'conductable_send') {
              return { kind: 'ask', reason: 'cred-iso real-host approval gate' }
            }
            return next()
          },
          { prepend: true },
        ),
      )

      // Wait for agent-tools async loopback startup so dshIngress & native tools are registered
      await waitFor(async () => {
        const probe = await access.authenticate({
          kind: 'hostCall',
          ingressId: agentToolsMod.AGENT_TOOLS_DSH_INGRESS_ID,
          context: { agent: 'peer-cred-agent' },
        })
        return probe.ok
      }, 10_000, 'agent-tools dshIngress registration')

      // Mint a real ephemeral MCP binding token through createAgentToolsRuntime to verify launch.env isolation too
      tempAgentTools = await agentToolsMod.createAgentToolsRuntime({
        getAccess: () => access,
        getAuthority: () => ({
          async resolveBinding() { return { ok: false, error: { code: 'NOT_FOUND', message: 'not bound' } } },
          isBindingActive: () => true,
          ownerParticipant: () => 'owner',
          async authorize() { return { ok: true, value: undefined } },
          onBindingInvalidated: () => () => {},
        }),
        bindExecutionEndpoint: async () => ({ ok: true, value: { bindingId: 'bind_temp', epoch: 1 } }),
      })
      const ownerPrincipal = {
        subject: { kind: 'localOwner', participantId: 'owner' },
        namespace: 'ns_local_owner',
        check: () => ({ ok: true, value: undefined }),
        authorize: async () => ({ ok: true, value: undefined }),
        onInvalidated: () => () => {},
      }
      const issuedRef = await tempAgentTools.attachments.issueAttachmentRef(ownerPrincipal, { participantId: 'p_dsh' })
      if (!issuedRef.ok) throw new Error(`issueAttachmentRef failed: ${issuedRef.error.code}`)
      const resolvedAttachment = await tempAgentTools.attachments.resolver.resolve({
        kind: 'attachmentRef',
        attachmentRef: issuedRef.value,
        requester: 'ns_local_owner',
      })
      const mintedBindingToken = resolvedAttachment.launch.env.CONDUCTABLE_BINDING_TOKEN
      const mintedBrokerUrl = resolvedAttachment.launch.env.CONDUCTABLE_BROKER_URL
      // Save minted token/url separately ONLY for the test's canary scanner (never in trace/evidence)
      writeFileSync(
        canaryOutPath,
        JSON.stringify({ bindingToken: mintedBindingToken, brokerUrl: mintedBrokerUrl }),
        'utf8',
      )

      // 1. Create managed DSH session through SessionClientV1
      const createRes = await owner.session.command('create', {
        providerInstanceId: 'dsh:cred-iso',
        requestId: 'cred-iso-create-1',
        title: 'Credential Isolation Gate Session',
      })
      if (!createRes.ok) throw new Error(`session create failed: ${createRes.error.code}: ${createRes.error.message}`)
      const sessionRef = createRes.value.created.sessionRef
      const sessionId = sessionRef.id

      // Bind p_dsh to the real DSH native agent id so `conductable_send` authenticates as `p_dsh`
      const dshBindRes = await owner.organization.command('bindEndpoint', {
        requestId: 'cred-iso-bind-dsh',
        participantId: 'p_dsh',
        endpointRef: `dsh:${sessionRef.nativeId}`,
      })
      if (!dshBindRes.ok) throw new Error(`dsh bind failed: ${dshBindRes.error.code}`)

      // 2. Script a full turn: model calls `conductable_send` -> native approval -> tool executes -> final text
      script.push(
        toolCallChunks('call_cred_1', 'conductable_send', {
          requestId: 'cred-iso-tool-send-1',
          to: 'p_peer',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'Real-host tool call after approval' }],
          delivery: 'inbox',
        }),
        textChunks('Turn completed after approved conductable_send.'),
      )

      const sendRes = await owner.session.command('send', {
        sessionId,
        requestId: 'cred-iso-send-1',
        content: 'Please send a status message to p_peer using conductable_send.',
      })
      if (!sendRes.ok) throw new Error(`session send failed: ${sendRes.error.code}: ${sendRes.error.message}`)

      // Wait for real DSH native approval request (`request.opened`)
      const openedEvent = await waitFor(
        () => sessionEvents.find(ev => ev.kind === 'request.opened' && ev.request?.sessionRef?.id === sessionId),
        15_000,
        'request.opened event',
      )
      const pendingReq = openedEvent.request
      record(tracePath, 'cred/approval-opened', {
        nativeRequestId: pendingReq.nativeRequestId,
        kind: pendingReq.kind,
        generation: pendingReq.generation,
      })

      // Approve the pending request via SessionClientV1
      const resolveRes = await owner.session.command('resolveRequest', {
        sessionId,
        requestId: 'cred-iso-approve-1',
        nativeRequestId: pendingReq.nativeRequestId,
        actionDigest: pendingReq.actionDigest,
        generation: pendingReq.generation,
        decision: { action: 'approve', decisionId: 'dec_cred_iso_1', reason: 'Verified host turn' },
      })
      if (!resolveRes.ok) throw new Error(`resolveRequest failed: ${resolveRes.error.code}: ${resolveRes.error.message}`)
      record(tracePath, 'cred/approval-resolved', { state: resolveRes.value.state })

      // Wait for the send command to settle (`command.settled`) and the agent handle to finish its turn
      await ctx.agents.get(sessionRef.nativeId).whenIdle()
      const settledTurn = await waitFor(
        () => sessionEvents.find(ev => ev.kind === 'command.settled' && ev.sessionRef?.id === sessionId && ev.outcome === 'completed'),
        15_000,
        'command.settled event',
      )
      record(tracePath, 'cred/turn-completed', { outcome: settledTurn.outcome })

      // Collect every DTO, ledger record, error response, prompt, and tool schema
      const peerAuth = await access.authenticate({
        kind: 'hostCall',
        ingressId: agentToolsMod.AGENT_TOOLS_DSH_INGRESS_ID,
        context: { agent: 'peer-cred-agent' },
      })
      if (!peerAuth.ok) throw new Error(`peer auth failed: ${peerAuth.error.code}`)
      const peerInbox = await peerAuth.value.messaging.query('inbox', { scopeId: 'personal' })

      // Collect negative auth errors (must never echo secrets)
      const errWrongOwner = await access.authenticate({ kind: 'localOwner', secret: `${ownerSecret}-wrong` })
      const errWrongToken = await access.authenticate({
        kind: 'endpointBinding',
        ingressId: agentToolsMod.AGENT_TOOLS_MCP_INGRESS_ID,
        token: `${mintedBindingToken}-wrong`,
      })

      const artifacts = {
        approved: true,
        turnOutcome: settledTurn.outcome,
        sessionId,
        peerInboxCount: peerInbox.ok ? peerInbox.value.items.length : 0,
        peerInboxFrom: peerInbox.ok ? peerInbox.value.items.map(i => i.message.from) : [],
        dtos: {
          createReceipt: createRes,
          sendReceipt: sendRes,
          resolveReceipt: resolveRes,
          sessionGet: await owner.session.query('get', { sessionId }),
          sessionList: await owner.session.query('list', {}),
          sessionHistory: await owner.session.query('history', { sessionId }),
          sessionCapabilities: await owner.session.query('capabilities', { sessionId }),
          cmdStatusCreate: await owner.session.query('commandStatus', { requestId: 'cred-iso-create-1' }),
          cmdStatusSend: await owner.session.query('commandStatus', { requestId: 'cred-iso-send-1' }),
          cmdStatusApprove: await owner.session.query('commandStatus', { requestId: 'cred-iso-approve-1' }),
          orgBindings: await owner.organization.query('bindings', {}),
          orgAudit: await owner.organization.query('audit', {}),
          peerInbox,
          serializedAttachment: JSON.parse(JSON.stringify(resolvedAttachment)),
          authErrors: [errWrongOwner, errWrongToken],
        },
        events: {
          sessionEvents,
          orgEvents,
          inboxEvents,
        },
        prompts: capturedPrompts,
        toolSchemas: agentToolsMod.AGENT_TOOL_DESCRIPTORS,
      }

      writeFileSync(artifactsPath, JSON.stringify(artifacts, null, 2), 'utf8')
      record(tracePath, 'probe/done', {
        approved: true,
        peerInboxCount: artifacts.peerInboxCount,
        promptCount: capturedPrompts.length,
        toolSchemaCount: agentToolsMod.AGENT_TOOL_DESCRIPTORS.length,
        sessionEventCount: sessionEvents.length,
      })
    } catch (err) {
      record(tracePath, 'probe/error', {
        message: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      })
    } finally {
      for (const d of disposers.toReversed()) {
        try {
          d()
        } catch {
          // ignore cleanup errors
        }
      }
      if (tempAgentTools) {
        try {
          await tempAgentTools.close()
        } catch {
          // ignore
        }
      }
    }
  }

  void run()
}
