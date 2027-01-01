/**
 * Three-harness ring orchestrator over real `@conductable/session` (`createAccessService`),
 * `@conductable/organization`, `@conductable/messaging`, and `@conductable/agent-tools`
 * (`createAgentToolsRuntime`, loopback broker, real `mcp-stdio` bridge processes, and DSH native
 * tool dispatch).
 *
 * Exercises forward (`DSH -> Codex -> Claude -> DSH`) and reverse (`DSH -> Claude -> Codex -> DSH`)
 * direct sends plus a linked `conductable_reply` for every direct send, with real `accepted ->
 * delivered -> processed` ack transitions, host-bound sender verification, and zero ambient
 * credentials passed to spawned MCP bridge processes.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline'
import type {
  AccessPrincipalV1,
  BoundClientV1,
} from '../../../packages/api-v1/src/access/index.js'
import {
  asRequestId,
  ok,
  type ResultV1,
} from '../../../packages/api-v1/src/common/index.js'
import type { InboxEntryV1, SendReceiptV1 } from '../../../packages/api-v1/src/messaging/index.js'
import {
  makeSessionRef,
  type NativeSessionId,
  type ProviderInstanceId,
  type ResolvedToolAttachmentV1,
  type SessionRef,
} from '../../../packages/api-v1/src/session/index.js'
import {
  createAgentToolsRuntime,
  type AgentToolsRuntime,
} from '../../../packages/agent-tools/src/index.js'
import {
  MessagingRepository,
  createMessagingRuntime,
  openMessagingDb,
} from '../../../packages/messaging/src/index.js'
import {
  DEFAULT_PERSONAL_SCOPE_ID,
  OrganizationRepository,
  createOrganizationRuntime,
  openOrganizationDb,
} from '../../../packages/organization/src/index.js'
import {
  InMemoryOwnerSecretStore,
  createAccessService,
} from '../../../packages/session/src/index.js'
import type { RingHopRecord, RingVerificationSummary } from './ring-preflight.js'

/** One JSON-RPC stdio client connected to a real spawned `mcp-stdio-bridge` process. */
export interface SpawnedMcpBridgeClient {
  callTool<T = unknown>(name: string, args: Record<string, unknown>): Promise<ResultV1<T>>
  close(): Promise<void>
}

/** Assembled in-process ring environment (real access, SQLite org/messaging, and agent-tools). */
export interface RingEnvironment {
  readonly agentTools: AgentToolsRuntime
  readonly ownerClient: BoundClientV1
  readonly dshSessionRef: SessionRef
  readonly codexSessionRef: SessionRef
  readonly claudeSessionRef: SessionRef
  readonly codexAttachment: ResolvedToolAttachmentV1
  readonly claudeAttachment: ResolvedToolAttachmentV1
  readonly secretsToRedact: readonly { readonly value: string; readonly label: string }[]
  readonly getDeliveryState: (deliveryId: string) => string | undefined
  readonly listInboxFor: (participantId: 'p_dsh' | 'p_codex' | 'p_claude') => readonly InboxEntryV1[]
  readonly bindDshNativeId: (nativeId: string) => Promise<void>
  readonly addSecretToRedact: (value: string, label: string) => void
  readonly drainOutboxOnce: () => Promise<void>
  close(): Promise<void>
}

function unwrap<T>(res: ResultV1<T>, label: string): T {
  if (!res.ok) throw new Error(`${label} failed: ${res.error.code} ${res.error.message}`)
  return res.value
}

/**
 * Spawns a real `mcp-stdio-bridge` child process with a minimal allowlisted environment
 * (`PATH` + `attachment.launch.env` only, never ambient API keys from `process.env`).
 */
export function spawnRingMcpBridge(attachment: ResolvedToolAttachmentV1): SpawnedMcpBridgeClient {
  const child: ChildProcessWithoutNullStreams = spawn(
    attachment.launch.command,
    [...attachment.launch.args],
    {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        ...attachment.launch.env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  )
  const pending = new Map<number, (msg: Record<string, unknown>) => void>()
  let nextId = 1
  const rl = createInterface({ input: child.stdout })
  rl.on('line', (line) => {
    if (!line.trim()) return
    const parsed = JSON.parse(line) as { id?: number }
    if (typeof parsed.id === 'number') {
      const resolve = pending.get(parsed.id)
      if (resolve) {
        pending.delete(parsed.id)
        resolve(parsed as Record<string, unknown>)
      }
    }
  })

  const request = (method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, resolve)
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`,
        (err) => {
          if (err) {
            pending.delete(id)
            reject(err)
          }
        },
      )
    })

  return {
    async callTool<T = unknown>(name: string, args: Record<string, unknown>): Promise<ResultV1<T>> {
      const resp = await request('tools/call', { name, arguments: args })
      const result = resp['result'] as { content: Array<{ text: string }> }
      return JSON.parse(result.content[0]?.text ?? '{}') as ResultV1<T>
    },
    async close(): Promise<void> {
      rl.close()
      child.stdin.end()
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) { resolve(); return }
        child.once('exit', () => resolve())
        child.kill('SIGTERM')
      })
    },
  }
}

/** Creates an isolated ring environment with real `@conductable/session` AccessService + org/messaging + `agent-tools`. */
export async function createRingEnvironment(sessionIds: {
  readonly dshNativeId: string
  readonly codexNativeId: string
  readonly claudeNativeId: string
}): Promise<RingEnvironment> {
  const orgDb = openOrganizationDb(':memory:')
  const msgDb = openMessagingDb(':memory:')
  const orgRepo = new OrganizationRepository(orgDb)
  orgRepo.ensureDefaultPersonalOrg()
  const orgRuntime = createOrganizationRuntime({ repository: orgRepo })
  const msgRepo = new MessagingRepository(msgDb)
  const msgRuntime = createMessagingRuntime({ repository: msgRepo })

  const ownerSecret = randomBytes(24).toString('hex')
  const access = createAccessService({
    ownerSecretStore: new InMemoryOwnerSecretStore(ownerSecret),
  })

  let ownerPrincipal: AccessPrincipalV1 | undefined
  const disposeAuthority = access.register('authority', orgRuntime.authority)
  const disposeOrgView = access.register('view', {
    kind: 'organization',
    open(principal) {
      if (principal.subject.kind === 'localOwner') ownerPrincipal = principal
      return orgRuntime.viewProvider.open(principal)
    },
  })
  const disposeMsgView = access.register('view', msgRuntime.viewProvider)

  const ownerClient = unwrap(
    await access.authenticate({ kind: 'localOwner', secret: ownerSecret }),
    'owner auth',
  )
  if (!ownerPrincipal) throw new Error('Expected localOwner principal from createAccessService')

  const agentTools = await createAgentToolsRuntime({
    getAccess: () => access,
    getAuthority: () => orgRuntime.authority,
    bindExecutionEndpoint: async ({ participantId, endpointRef }) => {
      const res = await ownerClient.organization.command('bindEndpoint', {
        requestId: asRequestId(`ring-bind-${participantId}-${endpointRef}`),
        participantId,
        endpointRef,
        replaceActiveExecution: true,
      })
      if (!res.ok) return res
      return ok({ bindingId: res.value.bindingId, epoch: res.value.epoch })
    },
  })
  const disposeMcp = access.register('ingress', agentTools.mcpIngress)
  const disposeDsh = access.register('ingress', agentTools.dshIngress)

  unwrap(
    await ownerClient.organization.command('commit', {
      requestId: asRequestId('ring-org-setup'),
      changes: [
        { kind: 'createParticipant', id: 'p_dsh', participantKind: 'agent', name: 'DSH Agent' },
        { kind: 'createParticipant', id: 'p_codex', participantKind: 'agent', name: 'Codex Agent' },
        { kind: 'createParticipant', id: 'p_claude', participantKind: 'agent', name: 'Claude Agent' },
        { kind: 'grantCapability', principalId: 'p_dsh', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
        { kind: 'grantCapability', principalId: 'p_codex', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
        { kind: 'grantCapability', principalId: 'p_claude', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
      ],
    }),
    'org commit',
  )

  const dshSessionRef = makeSessionRef('dsh' as ProviderInstanceId, sessionIds.dshNativeId as NativeSessionId)
  const codexSessionRef = makeSessionRef('codex' as ProviderInstanceId, sessionIds.codexNativeId as NativeSessionId)
  const claudeSessionRef = makeSessionRef('claude' as ProviderInstanceId, sessionIds.claudeNativeId as NativeSessionId)

  unwrap(
    await ownerClient.organization.command('bindEndpoint', {
      requestId: asRequestId('ring-bind-dsh'),
      participantId: 'p_dsh',
      endpointRef: `dsh:${sessionIds.dshNativeId}`,
      replaceActiveExecution: true,
    }),
    'bind dsh',
  )

  const codexRef = unwrap(
    await agentTools.attachments.issueAttachmentRef(ownerPrincipal, { participantId: 'p_codex' }),
    'issue codex ref',
  )
  const codexAttachment = await agentTools.attachments.resolver.resolve({
    kind: 'attachmentRef',
    attachmentRef: codexRef,
    requester: ownerPrincipal.namespace,
  })
  if (!codexAttachment) throw new Error('expected codex ResolvedToolAttachmentV1')
  await agentTools.attachments.resolver.confirm(codexRef, codexSessionRef, ownerPrincipal.namespace)

  const claudeRef = unwrap(
    await agentTools.attachments.issueAttachmentRef(ownerPrincipal, { participantId: 'p_claude' }),
    'issue claude ref',
  )
  const claudeAttachment = await agentTools.attachments.resolver.resolve({
    kind: 'attachmentRef',
    attachmentRef: claudeRef,
    requester: ownerPrincipal.namespace,
  })
  if (!claudeAttachment) throw new Error('expected claude ResolvedToolAttachmentV1')
  await agentTools.attachments.resolver.confirm(claudeRef, claudeSessionRef, ownerPrincipal.namespace)

  const codexToken = codexAttachment.launch.env['CONDUCTABLE_BINDING_TOKEN'] ?? ''
  const claudeToken = claudeAttachment.launch.env['CONDUCTABLE_BINDING_TOKEN'] ?? ''
  if (!codexToken || !claudeToken || codexToken === claudeToken) {
    throw new Error('Expected distinct non-empty per-session bearer tokens for Codex and Claude')
  }

  const secrets: { readonly value: string; readonly label: string }[] = [
    { value: ownerSecret, label: 'OWNER_SECRET' },
    { value: codexToken, label: 'CODEX_BINDING_TOKEN' },
    { value: claudeToken, label: 'CLAUDE_BINDING_TOKEN' },
  ]

  return {
    agentTools,
    ownerClient,
    dshSessionRef,
    codexSessionRef,
    claudeSessionRef,
    codexAttachment,
    claudeAttachment,
    secretsToRedact: secrets,
    getDeliveryState: (deliveryId) => msgRepo.deliveryStatus(deliveryId)?.state,
    listInboxFor: (participantId) => msgRepo.inbox(participantId),
    bindDshNativeId: async (nativeId: string) => {
      unwrap(
        await ownerClient.organization.command('bindEndpoint', {
          requestId: asRequestId(`ring-rebind-dsh-${nativeId}`),
          participantId: 'p_dsh',
          endpointRef: `dsh:${nativeId}`,
          replaceActiveExecution: true,
        }),
        'rebind dsh',
      )
    },
    addSecretToRedact: (value: string, label: string) => {
      if (value) secrets.push({ value, label })
    },
    drainOutboxOnce: async () => { await msgRuntime.worker.processOnce() },
    async close() {
      disposeMcp()
      disposeDsh()
      disposeMsgView()
      disposeOrgView()
      disposeAuthority()
      access.dispose()
      await agentTools.close()
      msgDb.close()
      orgDb.close()
    },
  }
}

/**
 * Executes forward (`DSH -> Codex -> Claude -> DSH`) and reverse (`DSH -> Claude -> Codex -> DSH`)
 * three-harness rings deterministically over real `createAccessService` + `@conductable/agent-tools`
 * (`mcp-stdio` bridges + DSH native tool dispatch), with a linked `conductable_reply` for every
 * direct send and zero conductor turns.
 */
export async function runDeterministicThreeHarnessRing(): Promise<{
  readonly summary: RingVerificationSummary
  readonly secretsToRedact: readonly { readonly value: string; readonly label: string }[]
}> {
  const env = await createRingEnvironment({
    dshNativeId: 'dsh-ring-det-1',
    codexNativeId: 'codex-ring-det-1',
    claudeNativeId: 'claude-ring-det-1',
  })
  const codexMcp = spawnRingMcpBridge(env.codexAttachment)
  const claudeMcp = spawnRingMcpBridge(env.claudeAttachment)
  const dshCtx = { agent: { id: env.dshSessionRef.nativeId } }

  let seq = 0
  const runHop = async (
    direction: 'forward' | 'reverse',
    from: 'dsh' | 'codex' | 'claude',
    to: 'dsh' | 'codex' | 'claude',
    replyTo: string | null,
    text: string,
  ): Promise<RingHopRecord> => {
    seq += 1
    const kind: 'send' | 'reply' = replyTo ? 'reply' : 'send'
    const toolName = replyTo ? 'conductable_reply' : 'conductable_send'
    const reqId = `ring-${seq}-${direction}-${kind}-${from}-${to}`
    const args = replyTo
      ? { requestId: reqId, replyTo, content: [{ kind: 'text', text }], delivery: 'inbox' }
      : {
          requestId: reqId,
          to: `p_${to}`,
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          kind: 'direct',
          content: [{ kind: 'text', text }],
          delivery: 'inbox',
        }

    const sendRes =
      from === 'dsh'
        ? await env.agentTools.invokeDshNativeTool(dshCtx, toolName, args)
        : from === 'codex'
          ? await codexMcp.callTool<SendReceiptV1>(toolName, args)
          : await claudeMcp.callTool<SendReceiptV1>(toolName, args)
    const receipt = unwrap(sendRes as ResultV1<SendReceiptV1>, `${from}->${to} ${toolName}`)

    const states: ('accepted' | 'delivered' | 'processed')[] = []
    if (env.getDeliveryState(receipt.deliveryId) === 'accepted') states.push('accepted')

    await env.drainOutboxOnce()
    if (env.getDeliveryState(receipt.deliveryId) === 'delivered') states.push('delivered')

    const inboxRes =
      to === 'dsh'
        ? await env.agentTools.invokeDshNativeTool(dshCtx, 'conductable_inbox', { scopeId: DEFAULT_PERSONAL_SCOPE_ID })
        : to === 'codex'
          ? await codexMcp.callTool<{ items: InboxEntryV1[] }>('conductable_inbox', { scopeId: DEFAULT_PERSONAL_SCOPE_ID })
          : await claudeMcp.callTool<{ items: InboxEntryV1[] }>('conductable_inbox', { scopeId: DEFAULT_PERSONAL_SCOPE_ID })
    const inbox = unwrap(inboxRes as ResultV1<{ items: InboxEntryV1[] }>, `${to} inbox`)
    const entry = inbox.items.find((i) => i.message.id === receipt.messageId)
    if (!entry) throw new Error(`Expected message ${receipt.messageId} in ${to} inbox`)
    if (entry.message.from !== `p_${from}`) {
      throw new Error(`Expected host-bound sender p_${from}, got ${entry.message.from}`)
    }
    if (replyTo && entry.message.replyTo !== replyTo) {
      throw new Error(`Expected replyTo=${replyTo}, got ${String(entry.message.replyTo)}`)
    }

    const ackArgs = { requestId: `ack-${seq}-${direction}-${to}`, deliveryId: receipt.deliveryId }
    const ackRes =
      to === 'dsh'
        ? await env.agentTools.invokeDshNativeTool(dshCtx, 'conductable_ack', ackArgs)
        : to === 'codex'
          ? await codexMcp.callTool('conductable_ack', ackArgs)
          : await claudeMcp.callTool('conductable_ack', ackArgs)
    unwrap(ackRes, `${to} ack`)
    if (env.getDeliveryState(receipt.deliveryId) === 'processed') states.push('processed')

    return {
      direction,
      kind,
      from,
      to,
      messageId: receipt.messageId,
      deliveryId: receipt.deliveryId,
      replyTo,
      observedStates: states,
    }
  }

  try {
    // Forward ring: DSH -> Codex -> Claude -> DSH, with a linked reply for every direct send.
    const f1 = await runHop('forward', 'dsh', 'codex', null, 'ring-forward-1')
    const f2 = await runHop('forward', 'codex', 'claude', null, 'ring-forward-2')
    const f3 = await runHop('forward', 'claude', 'dsh', null, 'ring-forward-3')
    const fr1 = await runHop('forward', 'codex', 'dsh', f1.messageId, 'ring-forward-reply-1')
    const fr2 = await runHop('forward', 'claude', 'codex', f2.messageId, 'ring-forward-reply-2')
    const fr3 = await runHop('forward', 'dsh', 'claude', f3.messageId, 'ring-forward-reply-3')

    // Reverse ring: DSH -> Claude -> Codex -> DSH, with a linked reply for every direct send.
    const r1 = await runHop('reverse', 'dsh', 'claude', null, 'ring-reverse-1')
    const r2 = await runHop('reverse', 'claude', 'codex', null, 'ring-reverse-2')
    const r3 = await runHop('reverse', 'codex', 'dsh', null, 'ring-reverse-3')
    const rr1 = await runHop('reverse', 'claude', 'dsh', r1.messageId, 'ring-reverse-reply-1')
    const rr2 = await runHop('reverse', 'codex', 'claude', r2.messageId, 'ring-reverse-reply-2')
    const rr3 = await runHop('reverse', 'dsh', 'codex', r3.messageId, 'ring-reverse-reply-3')

    return {
      summary: {
        forwardSends: [f1, f2, f3],
        forwardReplies: [fr1, fr2, fr3],
        reverseSends: [r1, r2, r3],
        reverseReplies: [rr1, rr2, rr3],
        conductorTurns: 0,
        models: [
          { provider: 'dsh', modelId: 'scripted-ring', kind: 'scripted' },
          { provider: 'codex', modelId: 'scripted-ring', kind: 'scripted' },
          { provider: 'claude', modelId: 'scripted-ring', kind: 'scripted' },
        ],
        harnessStatus: { dsh: 'PASS', codex: 'PASS', claude: 'PASS' },
      },
      secretsToRedact: env.secretsToRedact,
    }
  } finally {
    await codexMcp.close()
    await claudeMcp.close()
    await env.close()
  }
}
