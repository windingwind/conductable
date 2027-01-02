/**
 * Live-tier E02 runner (R03): active bidirectional three-harness communication (DSH <-> Codex <->
 * Claude, 12 hops across forward and reverse rings) with zero conductor relay, deferred ADR-0006
 * attachment confirmation against each provider's real `SessionRef`, and verified recipient
 * `conductable_inbox` discovery (no pre-supplied delivery/message IDs).
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { AccessPrincipalV1 } from '../../../packages/api-v1/src/access/index.js'
import {
  asRequestId,
  ok,
} from '../../../packages/api-v1/src/common/index.js'
import type { InboxEntryV1 } from '../../../packages/api-v1/src/messaging/index.js'
import {
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
  type ResolvedToolAttachmentV1,
  type SessionRef,
} from '../../../packages/api-v1/src/session/index.js'
import { createAgentToolsRuntime } from '../../../packages/agent-tools/src/index.js'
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
import { createClaudeProvider } from '../../../packages/provider-claude/src/index.js'
import {
  CodexRuntimeProvider,
  spawnCodexAppServer,
} from '../../../packages/provider-codex/src/index.js'
import {
  InMemoryOwnerSecretStore,
  createAccessService,
} from '../../../packages/session/src/index.js'
import {
  applyIsolatedClaudeProcessEnv,
  assertNotDesignatedClaudeTestHome,
  cloneClaudeAuthToDisposableConfigDir,
} from '../../integration/claude/p0-b-support.mjs'
import { buildIsolatedCodexEnv } from '../codex/codex-env-isolation.mjs'
import { createRealDshLiveSession } from '../ring/dsh-live-session.js'
import { isAllowedRingToolRequest, type LiveHarnessSession } from '../ring/live-ring-runner.js'
import type { RingEnvironment } from '../ring/ring-orchestrator.js'
import type { RingHopRecord } from '../ring/ring-preflight.js'
import type { ModelIdentity } from '../support/evidence.js'
import {
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_EVIDENCE_ROOT,
  EXPECTED_FORWARD_EDGES,
  EXPECTED_REVERSE_EDGES,
  PROBE_COMMAND,
  createSessionTurnWaiter,
  evaluateE02RingHops,
  makeScratchDir,
  preflightThreeHomesIsolated,
  recordAttempt,
  unwrapOk,
  verifyLiveSessionBinding,
  type LiveAttemptRecord,
  type LiveScenarioRunResult,
} from './e01-e02-live-helpers.js'
import { emitScenarioProbeEvidence, evaluateReleaseGateEligibility } from './release-gate.js'

interface LiveSessionWithRef extends LiveHarnessSession {
  readonly sessionRef: SessionRef
}

async function createAllowlistedCodexE02Session(params: {
  readonly homeDir: string
  readonly workspace: string
  readonly attachment: ResolvedToolAttachmentV1
  readonly sourceEnv: NodeJS.ProcessEnv
}): Promise<LiveSessionWithRef> {
  const childEnv = buildIsolatedCodexEnv(params.homeDir, params.sourceEnv)
  let reportedModelId: string | null = null
  const provider = new CodexRuntimeProvider({
    providerInstanceId: asProviderInstanceId('codex:e02-live'),
    defaultCwd: params.workspace,
    createTransport: () => spawnCodexAppServer({ cwd: params.workspace, env: childEnv }),
    onTrace: (frame) => {
      if (frame.dir !== 'in' || !frame.frame || typeof frame.frame !== 'object') return
      const result = (frame.frame as Record<string, unknown>)['result']
      if (result && typeof result === 'object' && typeof (result as Record<string, unknown>)['model'] === 'string') {
        reportedModelId = String((result as Record<string, unknown>)['model']).trim()
      }
    },
  })
  await provider.connect()
  const created = await provider.create(
    { requestId: asRequestId('e02-codex-create'), workspace: { rootPath: params.workspace } },
    { toolAttachment: params.attachment },
  )
  const ref = created.data?.sessionRef
  if (!ref || !reportedModelId) {
    await provider.dispose()
    throw new Error(!ref ? `Codex live create failed: ${created.error?.code ?? 'UNKNOWN'}` : 'Codex missing modelId')
  }

  let approveSeq = 0
  const disposeApprover = provider.subscribe((ev) => {
    if (ev.kind !== 'request.opened') return
    const req = ev.request
    const allowed = isAllowedRingToolRequest('codex', params.attachment.launch.serverName, req.detail)
    approveSeq += 1
    void provider
      .execute(req.sessionRef, {
        kind: 'resolveRequest',
        requestId: asRequestId(`e02-codex-approve-${approveSeq}`),
        nativeRequestId: req.nativeRequestId,
        actionDigest: req.actionDigest,
        generation: req.generation,
        decision: allowed
          ? { action: 'approve', reason: 'Approved conductable messaging tool on bound MCP server' }
          : { action: 'deny', reason: 'Denied non-conductable or foreign-server tool' },
      })
      .catch(() => {})
  })

  return {
    harness: 'codex',
    nativeId: ref.nativeId,
    sessionRef: ref,
    modelId: reportedModelId,
    async runPrompt(prompt: string, requestId: string): Promise<void> {
      const reqId = asRequestId(requestId)
      const waiter = createSessionTurnWaiter((cb) => provider.subscribe(cb), {
        sessionId: ref.id,
        requestId: reqId,
        label: `codex:${requestId}`,
        waitFor: 'turn-completed',
      })
      try {
        const receipt = await provider.execute(
          ref,
          { kind: 'send', requestId: reqId, content: prompt },
          { toolAttachment: params.attachment },
        )
        if (receipt.status !== 'accepted') {
          waiter.cancel()
          throw new Error(`Codex send rejected: ${receipt.error?.code ?? 'UNKNOWN'}`)
        }
        await waiter.promise
      } finally {
        waiter.cancel()
      }
    },
    async dispose(): Promise<void> {
      disposeApprover()
      await provider.dispose()
    },
  }
}

/** Creates a live E02 Claude session pinned to a disposable mode-0700 clone of `homeDir` (never `homeDir` itself). */
export async function createClaudeE02Session(params: {
  readonly homeDir: string
  readonly workspace: string
  readonly attachment: ResolvedToolAttachmentV1
  readonly sourceEnv?: NodeJS.ProcessEnv
}): Promise<LiveSessionWithRef> {
  const disposable = cloneClaudeAuthToDisposableConfigDir(params.homeDir, undefined, params.sourceEnv)
  let restoreEnv: (() => void) | null = null
  let provider: ReturnType<typeof createClaudeProvider> | null = null
  let disposeApprover: (() => void) | null = null

  const cleanupAll = () => {
    try {
      disposeApprover?.()
    } finally {
      try {
        provider?.dispose()
      } finally {
        try {
          restoreEnv?.()
        } finally {
          disposable.dispose()
        }
      }
    }
  }

  try {
    assertNotDesignatedClaudeTestHome(disposable.configDir, params.sourceEnv)
    restoreEnv = applyIsolatedClaudeProcessEnv(disposable.configDir, params.sourceEnv)
    provider = createClaudeProvider({
      providerInstanceId: asProviderInstanceId('claude:e02-live'),
      configDir: disposable.configDir,
      defaultWorkspace: { rootPath: params.workspace },
      model: DEFAULT_CLAUDE_MODEL,
      settingSources: ['user', 'project'],
      permissionMode: 'default',
    })
    const created = await provider.create(
      { requestId: asRequestId('e02-claude-create'), workspace: { rootPath: params.workspace } },
      { toolAttachment: params.attachment },
    )
    const ref = created.data?.sessionRef
    if (!ref) {
      throw new Error(`Claude live create failed: ${created.error?.code ?? 'UNKNOWN'}`)
    }
    const activeProvider = provider
    let approveSeq = 0
    disposeApprover = activeProvider.subscribe((ev) => {
      if (ev.kind !== 'request.opened') return
      const req = ev.request
      const allowed = isAllowedRingToolRequest('claude', params.attachment.launch.serverName, req.detail)
      approveSeq += 1
      void activeProvider
        .execute(req.sessionRef, {
          kind: 'resolveRequest',
          requestId: asRequestId(`e02-claude-approve-${approveSeq}`),
          nativeRequestId: req.nativeRequestId,
          actionDigest: req.actionDigest,
          generation: req.generation,
          decision: allowed
            ? { action: 'approve', reason: 'Approved conductable messaging tool on bound MCP server' }
            : { action: 'deny', reason: 'Denied non-conductable or foreign-server tool' },
        })
        .catch(() => {})
    })
    return {
      harness: 'claude',
      nativeId: ref.nativeId,
      sessionRef: ref,
      modelId: DEFAULT_CLAUDE_MODEL,
      async runPrompt(prompt: string, requestId: string): Promise<void> {
        const reqId = asRequestId(requestId)
        const waiter = createSessionTurnWaiter((cb) => activeProvider.subscribe(cb), {
          sessionId: ref.id,
          requestId: reqId,
          label: `claude:${requestId}`,
          waitFor: 'command-settled',
        })
        try {
          const receipt = await activeProvider.execute(
            ref,
            { kind: 'send', requestId: reqId, content: prompt },
            { toolAttachment: params.attachment },
          )
          if (receipt.status !== 'accepted') {
            waiter.cancel()
            throw new Error(`Claude send rejected: ${receipt.error?.code ?? 'UNKNOWN'}`)
          }
          await waiter.promise
        } finally {
          waiter.cancel()
        }
      },
      async dispose(): Promise<void> {
        cleanupAll()
      },
    }
  } catch (err) {
    cleanupAll()
    throw err
  }
}

async function createDeferredE02Environment() {
  const orgDb = openOrganizationDb(':memory:')
  const msgDb = openMessagingDb(':memory:')
  const orgRepo = new OrganizationRepository(orgDb)
  orgRepo.ensureDefaultPersonalOrg()
  const orgRuntime = createOrganizationRuntime({ repository: orgRepo })
  const msgRepo = new MessagingRepository(msgDb)
  const msgRuntime = createMessagingRuntime({ repository: msgRepo })

  const inboxReadCounts: Record<'dsh' | 'codex' | 'claude', number> = { dsh: 0, codex: 0, claude: 0 }
  const wrappedMessagingView = {
    kind: 'messaging' as const,
    open(principal: AccessPrincipalV1) {
      const inner = msgRuntime.viewProvider.open(principal)
      return {
        ...inner,
        query: (async (name: Parameters<typeof inner.query>[0], input: Parameters<typeof inner.query>[1]) => {
          if (name === 'inbox' && principal.subject.kind === 'participant') {
            if (principal.subject.participantId === 'p_dsh') inboxReadCounts.dsh += 1
            else if (principal.subject.participantId === 'p_codex') inboxReadCounts.codex += 1
            else if (principal.subject.participantId === 'p_claude') inboxReadCounts.claude += 1
          }
          return inner.query(name as never, input as never)
        }) as typeof inner.query,
      }
    },
  }

  const ownerSecret = randomBytes(24).toString('hex')
  const access = createAccessService({ ownerSecretStore: new InMemoryOwnerSecretStore(ownerSecret) })
  let ownerPrincipal: AccessPrincipalV1 | undefined
  const disposeAuthority = access.register('authority', orgRuntime.authority)
  const disposeOrgView = access.register('view', {
    kind: 'organization',
    open(principal) {
      if (principal.subject.kind === 'localOwner') ownerPrincipal = principal
      return orgRuntime.viewProvider.open(principal)
    },
  })
  const disposeMsgView = access.register('view', wrappedMessagingView)

  const ownerClient = unwrapOk(
    await access.authenticate({ kind: 'localOwner', secret: ownerSecret }),
    'e02 owner auth',
  )
  if (!ownerPrincipal) throw new Error('Expected localOwner principal from createAccessService')
  const ownerNamespace = ownerPrincipal.namespace

  const agentTools = await createAgentToolsRuntime({
    getAccess: () => access,
    getAuthority: () => orgRuntime.authority,
    bindExecutionEndpoint: async ({ participantId, endpointRef }) => {
      const res = await ownerClient.organization.command('bindEndpoint', {
        requestId: asRequestId(`e02-bind-${participantId}-${endpointRef}`),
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

  unwrapOk(
    await ownerClient.organization.command('commit', {
      requestId: asRequestId('e02-org-setup'),
      changes: [
        { kind: 'createParticipant', id: 'p_dsh', participantKind: 'agent', name: 'DSH Agent' },
        { kind: 'createParticipant', id: 'p_codex', participantKind: 'agent', name: 'Codex Agent' },
        { kind: 'createParticipant', id: 'p_claude', participantKind: 'agent', name: 'Claude Agent' },
        { kind: 'grantCapability', principalId: 'p_dsh', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
        { kind: 'grantCapability', principalId: 'p_codex', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
        { kind: 'grantCapability', principalId: 'p_claude', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
      ],
    }),
    'e02 org commit',
  )

  // Issue & resolve attachments BEFORE create(), but DEFER confirm() until real SessionRefs exist.
  const codexRef = unwrapOk(
    await agentTools.attachments.issueAttachmentRef(ownerPrincipal, { participantId: 'p_codex' }),
    'issue codex ref',
  )
  const codexAttachment = await agentTools.attachments.resolver.resolve({
    kind: 'attachmentRef',
    attachmentRef: codexRef,
    requester: ownerPrincipal.namespace,
  })
  const claudeRef = unwrapOk(
    await agentTools.attachments.issueAttachmentRef(ownerPrincipal, { participantId: 'p_claude' }),
    'issue claude ref',
  )
  const claudeAttachment = await agentTools.attachments.resolver.resolve({
    kind: 'attachmentRef',
    attachmentRef: claudeRef,
    requester: ownerPrincipal.namespace,
  })
  if (!codexAttachment || !claudeAttachment) throw new Error('Expected resolved Codex and Claude attachments')

  const ringEnvView: RingEnvironment = {
    agentTools,
    ownerClient,
    dshSessionRef: makeSessionRef(asProviderInstanceId('dsh'), asNativeSessionId('pending')),
    codexSessionRef: makeSessionRef(asProviderInstanceId('codex'), asNativeSessionId('pending')),
    claudeSessionRef: makeSessionRef(asProviderInstanceId('claude'), asNativeSessionId('pending')),
    codexAttachment,
    claudeAttachment,
    secretsToRedact: [],
    getDeliveryState: (deliveryId) => msgRepo.deliveryStatus(deliveryId)?.state,
    listInboxFor: (participantId) => msgRepo.inbox(participantId),
    bindDshNativeId: async (nativeId: string) => {
      unwrapOk(
        await ownerClient.organization.command('bindEndpoint', {
          requestId: asRequestId(`e02-bind-dsh-${nativeId}`),
          participantId: 'p_dsh',
          endpointRef: `dsh:${nativeId}`,
          replaceActiveExecution: true,
        }),
        'bind dsh live nativeId',
      )
    },
    addSecretToRedact: () => {},
    drainOutboxOnce: async () => {
      for (let i = 0; i < 16; i += 1) {
        const outcome = await msgRuntime.worker.processOnce()
        if (outcome.kind === 'idle' || outcome.kind === 'deferred') break
      }
    },
    close: async () => {
      await agentTools.close()
      disposeMcp()
      disposeDsh()
      disposeMsgView()
      disposeOrgView()
      disposeAuthority()
      msgDb.close()
      orgDb.close()
    },
  }

  return {
    ringEnv: ringEnvView,
    inboxReadCounts,
    confirmCodex: async (actualRef: SessionRef) => {
      await agentTools.attachments.resolver.confirm(codexRef, actualRef, ownerNamespace)
      const bindings = unwrapOk(await ownerClient.organization.query('bindings', { participantId: 'p_codex' }), 'codex bindings').items
      return verifyLiveSessionBinding(bindings, actualRef)
    },
    confirmClaude: async (actualRef: SessionRef) => {
      await agentTools.attachments.resolver.confirm(claudeRef, actualRef, ownerNamespace)
      const bindings = unwrapOk(await ownerClient.organization.query('bindings', { participantId: 'p_claude' }), 'claude bindings').items
      return verifyLiveSessionBinding(bindings, actualRef)
    },
    verifyDshBinding: async (nativeId: string) => {
      const bindings = unwrapOk(await ownerClient.organization.query('bindings', { participantId: 'p_dsh' }), 'dsh bindings').items
      return verifyLiveSessionBinding(bindings, makeSessionRef(asProviderInstanceId('dsh'), asNativeSessionId(nativeId)))
    },
  }
}

function findNewInboxEntry(
  env: RingEnvironment,
  from: 'dsh' | 'codex' | 'claude',
  to: 'dsh' | 'codex' | 'claude',
  seenDeliveryIds: ReadonlySet<string>,
  expectedReplyTo: string | null,
  expectedScopeId: string,
  expectedTextTag: string,
): InboxEntryV1 | null {
  return (
    env.listInboxFor(`p_${to}`).find((entry) => {
      if (seenDeliveryIds.has(entry.delivery.id)) return false
      if (entry.message.from !== `p_${from}`) return false
      if (entry.message.scopeId !== expectedScopeId) return false
      if ((entry.message.replyTo ?? null) !== expectedReplyTo) return false
      return entry.message.content.some((p) => p.kind === 'text' && p.text.includes(expectedTextTag))
    }) ?? null
  )
}

/** Runs live bidirectional three-harness E02 over isolated test homes and emits release-gate evidence. */
export async function runLiveE02(options?: {
  readonly env?: NodeJS.ProcessEnv
  readonly evidenceRoot?: string
}): Promise<LiveScenarioRunResult> {
  const sourceEnv = options?.env ?? process.env
  const evidenceRoot = options?.evidenceRoot ?? DEFAULT_EVIDENCE_ROOT
  const preflight = preflightThreeHomesIsolated(sourceEnv)
  const attempts: LiveAttemptRecord[] = []

  const expected = {
    allThreeHarnessesActive: true,
    allLiveSessionBindingsVerified: true,
    conductorRelayCount: 0,
    distinctHarnessSenders: 3,
    forwardSends: 3,
    forwardReplies: 3,
    reverseSends: 3,
    reverseReplies: 3,
    ringMessagesExchanged: 12,
    allHopsReachedProcessed: true,
    allRecipientsReadInbox: true,
  }

  if (!preflight.ok) {
    const { written, manifest } = await emitScenarioProbeEvidence({
      requirement: 'R03',
      testId: 'E02',
      status: 'NOT_VERIFIED',
      credentialsPresent: false,
      versions: { ...preflight.versions, node: process.version },
      command: PROBE_COMMAND,
      expected,
      actual: { preflightReady: false, reasons: preflight.reasons, attempts },
      sideEffects: null,
      logs: [`[E02-live] NOT_VERIFIED: ${preflight.reasons.join('; ')}`],
      trace: [{ phase: 'preflight', ready: false, reasons: preflight.reasons }],
      notes: `NOT_VERIFIED: ${preflight.reasons.join('; ')}`,
      evidenceRoot,
      caseSlug: 'e02-live',
    })
    return { testId: 'E02', status: 'NOT_VERIFIED', releaseGateEligible: false, manifest, written, attempts }
  }

  const scratch = makeScratchDir('e02-live')
  const codexWorkspace = join(scratch, 'codex-ws')
  const claudeWorkspace = join(scratch, 'claude-ws')
  mkdirSync(codexWorkspace, { recursive: true })
  mkdirSync(claudeWorkspace, { recursive: true })

  const envHandle = await createDeferredE02Environment()
  const { ringEnv, inboxReadCounts } = envHandle
  const trace: Record<string, unknown>[] = []
  const logs: string[] = []
  const models: ModelIdentity[] = []
  const verifiedHops: RingHopRecord[] = []
  const actual: Record<string, unknown> = {}
  let status: 'PASS' | 'FAIL' = 'FAIL'

  let dshSession: LiveHarnessSession | null = null
  let codexSession: LiveSessionWithRef | null = null
  let claudeSession: LiveSessionWithRef | null = null

  try {
    dshSession = await recordAttempt(attempts, 'dsh-create', 'dsh', 'e02-dsh-create', () =>
      createRealDshLiveSession({ env: ringEnv, homeDir: preflight.dshHome }),
    )
    codexSession = await recordAttempt(attempts, 'codex-create', 'codex', 'e02-codex-create', () =>
      createAllowlistedCodexE02Session({
        homeDir: preflight.codexHome,
        workspace: codexWorkspace,
        attachment: ringEnv.codexAttachment,
        sourceEnv,
      }),
    )
    claudeSession = await recordAttempt(attempts, 'claude-create', 'claude', 'e02-claude-create', () =>
      createClaudeE02Session({
        homeDir: preflight.claudeHome,
        workspace: claudeWorkspace,
        attachment: ringEnv.claudeAttachment,
        sourceEnv,
      }),
    )

    // ADR-0006: confirm attachments ONLY against each provider's actual returned SessionRef before tool turns.
    const dshBinding = await envHandle.verifyDshBinding(dshSession.nativeId)
    const codexBinding = await envHandle.confirmCodex(codexSession.sessionRef)
    const claudeBinding = await envHandle.confirmClaude(claudeSession.sessionRef)
    const allLiveSessionBindingsVerified = dshBinding.ok && codexBinding.ok && claudeBinding.ok
    if (!allLiveSessionBindingsVerified) {
      throw new Error(`Live session binding verification failed: dsh=${dshBinding.ok} codex=${codexBinding.ok} claude=${claudeBinding.ok}`)
    }

    models.push(
      { provider: 'dsh', modelId: dshSession.modelId, kind: 'real' },
      { provider: 'codex', modelId: codexSession.modelId, kind: 'real' },
      { provider: 'claude', modelId: claudeSession.modelId, kind: 'real' },
    )

    const sessions: Readonly<Record<'dsh' | 'codex' | 'claude', LiveHarnessSession>> = {
      dsh: dshSession,
      codex: codexSession,
      claude: claudeSession,
    }
    const seenDeliveryIds = new Set<string>()
    const scope = DEFAULT_PERSONAL_SCOPE_ID

    const runDirectAndReplyPair = async (
      direction: 'forward' | 'reverse',
      from: 'dsh' | 'codex' | 'claude',
      to: 'dsh' | 'codex' | 'claude',
      pairTag: string,
    ): Promise<void> => {
      const sendTag = `E02-${pairTag}-send`
      const replyTag = `E02-${pairTag}-reply`

      // 1. Direct send: `from` -> `to`.
      await recordAttempt(attempts, `${pairTag}-send`, from, `e02-${pairTag}-send`, () =>
        sessions[from].runPrompt(
          `Call conductable_send to="p_${to}" scopeId="${scope}" kind="direct" delivery="inbox" content=[{"kind":"text","text":"${sendTag}"}].`,
          `e02-${pairTag}-send`,
        ),
      )
      const sendEntry = findNewInboxEntry(ringEnv, from, to, seenDeliveryIds, null, scope, sendTag)
      if (!sendEntry) throw new Error(`Missing send entry ${from}->${to} (${sendTag})`)
      seenDeliveryIds.add(sendEntry.delivery.id)

      const sendStates: ('accepted' | 'delivered' | 'processed')[] = []
      if (ringEnv.getDeliveryState(sendEntry.delivery.id) === 'accepted') sendStates.push('accepted')
      await ringEnv.drainOutboxOnce()
      if (ringEnv.getDeliveryState(sendEntry.delivery.id) === 'delivered') sendStates.push('delivered')

      // 2. Recipient discovers deliveryId AND messageId from conductable_inbox (NO IDs supplied in prompt!),
      //    acks the delivery via conductable_ack, and replies via conductable_reply.
      const toInboxBefore = inboxReadCounts[to]
      await recordAttempt(attempts, `${pairTag}-inbox-ack-reply`, to, `e02-${pairTag}-ack-reply`, () =>
        sessions[to].runPrompt(
          `Call conductable_inbox with scopeId="${scope}" to find the message from p_${from} containing "${sendTag}". Using the delivery id and message id returned by conductable_inbox, call conductable_ack on that delivery and call conductable_reply with replyTo set to that message id, delivery="inbox", and content=[{"kind":"text","text":"${replyTag}"}].`,
          `e02-${pairTag}-ack-reply`,
        ),
      )
      if (inboxReadCounts[to] <= toInboxBefore) {
        throw new Error(`Recipient ${to} did not call conductable_inbox before ack/reply on ${pairTag}`)
      }
      if (ringEnv.getDeliveryState(sendEntry.delivery.id) === 'processed') sendStates.push('processed')

      const sendHop: RingHopRecord = {
        direction,
        kind: 'send',
        from,
        to,
        messageId: sendEntry.message.id,
        deliveryId: sendEntry.delivery.id,
        replyTo: null,
        observedStates: sendStates,
      }
      verifiedHops.push(sendHop)
      trace.push({ step: `${pairTag}-send`, ...sendHop })

      const replyEntry = findNewInboxEntry(ringEnv, to, from, seenDeliveryIds, sendEntry.message.id, scope, replyTag)
      if (!replyEntry) throw new Error(`Missing linked reply entry ${to}->${from} (${replyTag})`)
      seenDeliveryIds.add(replyEntry.delivery.id)

      const replyStates: ('accepted' | 'delivered' | 'processed')[] = []
      if (ringEnv.getDeliveryState(replyEntry.delivery.id) === 'accepted') replyStates.push('accepted')
      await ringEnv.drainOutboxOnce()
      if (ringEnv.getDeliveryState(replyEntry.delivery.id) === 'delivered') replyStates.push('delivered')

      // 3. Original sender discovers reply deliveryId via conductable_inbox (NO deliveryId supplied!) and acks.
      const fromInboxBefore = inboxReadCounts[from]
      await recordAttempt(attempts, `${pairTag}-reply-inbox-ack`, from, `e02-${pairTag}-reply-ack`, () =>
        sessions[from].runPrompt(
          `Call conductable_inbox with scopeId="${scope}" to find the reply from p_${to} containing "${replyTag}", then call conductable_ack on its delivery id.`,
          `e02-${pairTag}-reply-ack`,
        ),
      )
      if (inboxReadCounts[from] <= fromInboxBefore) {
        throw new Error(`Recipient ${from} did not call conductable_inbox before acking reply on ${pairTag}`)
      }
      if (ringEnv.getDeliveryState(replyEntry.delivery.id) === 'processed') replyStates.push('processed')

      const replyHop: RingHopRecord = {
        direction,
        kind: 'reply',
        from: to,
        to: from,
        messageId: replyEntry.message.id,
        deliveryId: replyEntry.delivery.id,
        replyTo: replyEntry.message.replyTo ?? null,
        observedStates: replyStates,
      }
      verifiedHops.push(replyHop)
      trace.push({ step: `${pairTag}-reply`, ...replyHop })
    }

    for (const [from, to] of EXPECTED_FORWARD_EDGES) {
      await runDirectAndReplyPair('forward', from, to, `fwd-${from}-to-${to}`)
    }
    for (const [from, to] of EXPECTED_REVERSE_EDGES) {
      await runDirectAndReplyPair('reverse', from, to, `rev-${from}-to-${to}`)
    }

    const validation = evaluateE02RingHops(verifiedHops, inboxReadCounts)
    Object.assign(actual, {
      allThreeHarnessesActive: validation.distinctHarnessSenders === 3,
      allLiveSessionBindingsVerified,
      conductorRelayCount: 0,
      distinctHarnessSenders: validation.distinctHarnessSenders,
      forwardSends: validation.forwardSends,
      forwardReplies: validation.forwardReplies,
      reverseSends: validation.reverseSends,
      reverseReplies: validation.reverseReplies,
      ringMessagesExchanged: verifiedHops.length,
      allHopsReachedProcessed: validation.allHopsReachedProcessed,
      allRecipientsReadInbox: validation.allRecipientsReadInbox,
      inboxReadCounts: { ...inboxReadCounts },
      hops: verifiedHops,
      attempts,
    })

    if (validation.ok && allLiveSessionBindingsVerified) {
      status = 'PASS'
      logs.push('[E02-live] PASS: bidirectional 12-hop ring verified with real SessionRef bindings and conductable_inbox discovery')
    } else {
      actual['validationReasons'] = validation.reasons
      logs.push(`[E02-live] FAIL: ${validation.reasons.join('; ')}`)
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    actual['error'] = message
    actual['inboxReadCounts'] = { ...inboxReadCounts }
    actual['hops'] = verifiedHops
    actual['attempts'] = attempts
    logs.push(`[E02-live] FAIL: ${message}`)
    trace.push({ step: 'error', message })
  } finally {
    if (claudeSession) await claudeSession.dispose()
    if (codexSession) await codexSession.dispose()
    if (dshSession) await dshSession.dispose()
    await ringEnv.close()
    rmSync(scratch, { recursive: true, force: true })
  }

  const { written, manifest } = await emitScenarioProbeEvidence({
    requirement: 'R03',
    testId: 'E02',
    status,
    credentialsPresent: true,
    models,
    versions: { ...preflight.versions, node: process.version },
    command: PROBE_COMMAND,
    expected,
    actual,
    sideEffects: {
      conductorRelayCount: 0,
      ringMessagesExchanged: verifiedHops.length,
      liveAttempts: attempts.length,
      inboxReadCounts: { ...inboxReadCounts },
    },
    logs: logs.length > 0 ? logs : ['[E02-live] completed'],
    trace: trace.length > 0 ? trace : [{ step: 'done', status }],
    notes:
      status === 'PASS'
        ? 'Real three-harness E02 live verification across forward and reverse rings (12 hops) with deferred ADR-0006 SessionRef binding confirmation, conductable_inbox discovery, and 0 conductor relay.'
        : 'Real three-harness E02 live verification failed; inspect trace and attempts.',
    evidenceRoot,
    caseSlug: 'e02-live',
  })
  const eligibility = evaluateReleaseGateEligibility(manifest, { manifestDir: written.dir })
  return { testId: 'E02', status, releaseGateEligible: eligibility.eligible, manifest, written, attempts }
}
