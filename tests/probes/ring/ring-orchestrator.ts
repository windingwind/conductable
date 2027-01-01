/**
 * Three-harness ring orchestrator over real `@conductable/organization`, `@conductable/messaging`,
 * and `@conductable/agent-tools` (`createAgentToolsRuntime`, loopback broker, real `mcp-stdio`
 * bridge processes, and DSH native tool dispatch).
 *
 * Used by both deterministic ring verification (proving the full broker + MCP stdio bridge +
 * SQLite org/messaging + `replyTo` + `accepted -> delivered -> processed` ack chain with zero
 * conductor turns) and live real-model runs (DSH <-> Claude when Codex is `NOT_VERIFIED`, and
 * full DSH <-> Codex <-> Claude once `CONDUCTABLE_TEST_CODEX_HOME` is logged in).
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline'
import type {
  AccessPrincipalV1,
  AccessServiceV1,
  AuthorityAdapterV1,
  BoundClientV1,
  IngressVerifierV1,
} from '../../../packages/api-v1/src/access/index.js'
import {
  asRequestId,
  conductableError,
  fail,
  ok,
  type IdentityNamespace,
  type ResultV1,
} from '../../../packages/api-v1/src/common/index.js'
import type { InboxEntryV1, SendReceiptV1 } from '../../../packages/api-v1/src/messaging/index.js'
import {
  makeSessionRef,
  type NativeSessionId,
  type ProviderInstanceId,
  type ResolvedToolAttachmentV1,
  type SessionClientV1,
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
import type { RingHopRecord, RingVerificationSummary } from './ring-preflight.js'

/** One JSON-RPC stdio client connected to a real spawned `mcp-stdio-bridge` process. */
export interface SpawnedMcpBridgeClient {
  callTool<T = unknown>(name: string, args: Record<string, unknown>): Promise<ResultV1<T>>
  close(): Promise<void>
}

/** Assembled in-process ring environment (real SQLite org/messaging + real agent-tools broker). */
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
  readonly drainOutboxOnce: () => Promise<void>
  close(): Promise<void>
}

function unwrap<T>(res: ResultV1<T>, label: string): T {
  if (!res.ok) throw new Error(`${label} failed: ${res.error.code} ${res.error.message}`)
  return res.value
}

function createRingAccessService(
  ownerSecret: string,
  authority: AuthorityAdapterV1,
  bindOrg: (p: AccessPrincipalV1) => BoundClientV1['organization'],
  bindMsg: (p: AccessPrincipalV1) => BoundClientV1['messaging'],
): { readonly service: AccessServiceV1; readonly ownerPrincipal: AccessPrincipalV1 } {
  const ingresses = new Map<string, IngressVerifierV1>()
  const dummySession = {} as unknown as SessionClientV1

  const makePrincipal = (
    subject: AccessPrincipalV1['subject'],
    namespace: IdentityNamespace,
  ): AccessPrincipalV1 => {
    const check = (): ResultV1<void> => {
      if (subject.kind === 'participant') {
        if (!authority.isBindingActive(subject.bindingId, subject.epoch)) {
          return fail(conductableError('FORBIDDEN', 'endpoint binding is no longer active'))
        }
      }
      return ok(undefined)
    }
    return {
      subject,
      namespace,
      check,
      async authorize(request) {
        const chk = check()
        if (!chk.ok) return chk
        return authority.authorize(subject, request)
      },
      onInvalidated: (cb) =>
        subject.kind === 'participant'
          ? authority.onBindingInvalidated((id) => { if (id === subject.bindingId) cb() })
          : () => {},
    }
  }

  const ownerPrincipal = makePrincipal(
    { kind: 'localOwner', participantId: 'owner' },
    'owner:local' as IdentityNamespace,
  )

  const makeBoundClient = (principal: AccessPrincipalV1): BoundClientV1 => ({
    organization: bindOrg(principal),
    messaging: bindMsg(principal),
    session: dummySession,
    check: () => principal.check(),
    onInvalidated: (cb) => principal.onInvalidated(cb),
  })

  const service: AccessServiceV1 = {
    apiVersion: '1.0.0',
    async authenticate(credential) {
      if (credential.kind === 'localOwner') {
        if (credential.secret !== ownerSecret) {
          return fail(conductableError('FORBIDDEN', 'invalid owner secret'))
        }
        return ok(makeBoundClient(ownerPrincipal))
      }
      const verifier = ingresses.get(credential.ingressId)
      if (!verifier) return fail(conductableError('FORBIDDEN', 'unknown ingress'))
      const verified = await verifier.verify(credential)
      if (!verified) return fail(conductableError('FORBIDDEN', 'credential rejected'))
      const resolved = await authority.resolveBinding({
        endpointRef: verified.endpointRef,
        ...(verified.epoch !== undefined ? { expectedEpoch: verified.epoch } : {}),
      })
      if (!resolved.ok) return resolved
      const b = resolved.value
      const principal = makePrincipal(
        {
          kind: 'participant',
          participantId: b.participantId,
          endpointRef: verified.endpointRef,
          bindingId: b.bindingId,
          epoch: b.epoch,
          ingressId: credential.ingressId,
        },
        `participant:${b.participantId}:${verified.endpointRef}` as IdentityNamespace,
      )
      return ok(makeBoundClient(principal))
    },
    register(kind, item) {
      if (kind !== 'ingress') return () => {}
      const verifier = item as IngressVerifierV1
      ingresses.set(verifier.id, verifier)
      return () => { ingresses.delete(verifier.id) }
    },
  }

  return { service, ownerPrincipal }
}

/** Spawns a real `mcp-stdio-bridge` child process using `ResolvedToolAttachmentV1` launch config. */
export function spawnRingMcpBridge(attachment: ResolvedToolAttachmentV1): SpawnedMcpBridgeClient {
  const child: ChildProcessWithoutNullStreams = spawn(
    attachment.launch.command,
    [...attachment.launch.args],
    {
      env: { ...process.env, ...attachment.launch.env },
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

/** Creates an isolated ring environment with real org/messaging SQLite DBs and `agent-tools`. */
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
  const msgRuntime = createMessagingRuntime({
    repository: msgRepo,
  })

  const ownerSecret = randomBytes(24).toString('hex')
  const { service: access, ownerPrincipal } = createRingAccessService(
    ownerSecret,
    orgRuntime.authority,
    (p) => orgRuntime.viewProvider.open(p),
    (p) => msgRuntime.viewProvider.open(p),
  )
  const ownerClient = unwrap(
    await access.authenticate({ kind: 'localOwner', secret: ownerSecret }),
    'owner auth',
  )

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
  const d1 = access.register('ingress', agentTools.mcpIngress)
  const d2 = access.register('ingress', agentTools.dshIngress)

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

  return {
    agentTools,
    ownerClient,
    dshSessionRef,
    codexSessionRef,
    claudeSessionRef,
    codexAttachment,
    claudeAttachment,
    secretsToRedact: [
      { value: ownerSecret, label: 'OWNER_SECRET' },
      { value: codexToken, label: 'CODEX_BINDING_TOKEN' },
      { value: claudeToken, label: 'CLAUDE_BINDING_TOKEN' },
    ],
    getDeliveryState: (deliveryId) => msgRepo.deliveryStatus(deliveryId)?.state,
    drainOutboxOnce: async () => { await msgRuntime.worker.processOnce() },
    async close() {
      d1()
      d2()
      await agentTools.close()
      msgDb.close()
      orgDb.close()
    },
  }
}

/**
 * Executes the full forward (`DSH -> Codex -> Claude -> DSH`) and reverse
 * (`DSH -> Claude -> Codex -> DSH`) three-harness ring deterministically over real
 * `@conductable/agent-tools` (`mcp-stdio` bridges + DSH native tool dispatch) with zero conductor turns.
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

  const forwardHops: RingHopRecord[] = []
  const reverseHops: RingHopRecord[] = []

  const runHop = async (
    direction: 'forward' | 'reverse',
    from: 'dsh' | 'codex' | 'claude',
    to: 'dsh' | 'codex' | 'claude',
    replyTo: string | null,
    text: string,
  ): Promise<RingHopRecord> => {
    const toolName = replyTo ? 'conductable_reply' : 'conductable_send'
    const args = replyTo
      ? {
          requestId: `ring-${direction}-${from}-${to}`,
          replyTo,
          content: [{ kind: 'text', text }],
          delivery: 'inbox',
        }
      : {
          requestId: `ring-${direction}-${from}-${to}`,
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

    const ackArgs = { requestId: `ack-${direction}-${from}-${to}`, deliveryId: receipt.deliveryId }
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
      from,
      to,
      messageId: receipt.messageId,
      deliveryId: receipt.deliveryId,
      replyTo,
      observedStates: states,
    }
  }

  try {
    // Forward ring: DSH -> Codex -> Claude -> DSH (direct sends + verified replyTo replies)
    const f1 = await runHop('forward', 'dsh', 'codex', null, 'ring-forward-1')
    const f2 = await runHop('forward', 'codex', 'claude', null, 'ring-forward-2')
    const f3 = await runHop('forward', 'claude', 'dsh', null, 'ring-forward-3')
    const fReply = await runHop('forward', 'codex', 'dsh', f1.messageId, 'ring-forward-reply')
    forwardHops.push(f1, f2, f3, fReply)

    // Reverse ring: DSH -> Claude -> Codex -> DSH (direct sends + verified replyTo replies)
    const r1 = await runHop('reverse', 'dsh', 'claude', null, 'ring-reverse-1')
    const r2 = await runHop('reverse', 'claude', 'codex', null, 'ring-reverse-2')
    const r3 = await runHop('reverse', 'codex', 'dsh', null, 'ring-reverse-3')
    const rReply = await runHop('reverse', 'claude', 'dsh', r1.messageId, 'ring-reverse-reply')
    reverseHops.push(r1, r2, r3, rReply)

    return {
      summary: {
        forwardHops,
        reverseHops,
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
