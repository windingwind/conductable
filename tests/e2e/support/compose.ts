/**
 * Shared real-package composition fixture for M2 Integration Candidate joint gates (L7 & L8).
 *
 * Composes the real `@conductable/session` (AccessServiceV1 + SessionRegistryV1),
 * `@conductable/organization`, `@conductable/messaging`, and `@conductable/agent-tools`
 * packages with contract fake `RuntimeProviderV1`s — zero mocks of any package under test.
 * All files (SQLite DBs and `owner.secret`) are isolated under `artifacts/tmp/`.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { Context } from '@deepseek-ai/cordis'
import type { AccessPrincipalV1, BoundClientV1 } from '../../../packages/api-v1/src/access/index.js'
import {
  asRequestId,
  conductableError,
  toIsoTimestamp,
  type CommandReceiptV1,
  type ConductableErrorV1,
  type Disposer,
  type IsoTimestamp,
  type PageV1,
  type ResultV1,
} from '../../../packages/api-v1/src/common/index.js'
import type { MessagingRegistryV1 } from '../../../packages/api-v1/src/messaging/index.js'
import type { OrganizationRegistryV1 } from '../../../packages/api-v1/src/organization/index.js'
import {
  SESSION_CAPABILITIES,
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
  validateCreateSessionInput,
  validateRuntimeCommand,
  type CapabilitySet,
  type CapabilityState,
  type CreateSessionInputV1,
  type CreateSessionReceiptDataV1,
  type DiscoverQueryV1,
  type OwnedSessionV1,
  type PendingRequest,
  type PendingRequestKind,
  type ProviderDescriptorV1,
  type ProviderDispatchOptionsV1,
  type ProviderInstanceId,
  type ResolvedToolAttachmentV1,
  type RuntimeCommandKind,
  type RuntimeCommandV1,
  type RuntimeEventV1,
  type RuntimeProviderV1,
  type SessionCapability,
  type SessionObservation,
  type SessionRef,
  type WorkspaceRef,
} from '../../../packages/api-v1/src/session/index.js'
import * as agentToolsPlugin from '../../../packages/agent-tools/src/index.js'
import {
  createAgentToolsRuntime,
  type AgentToolsPluginConfig,
  type AgentToolsRuntime,
} from '../../../packages/agent-tools/src/index.js'
import * as messagingPlugin from '../../../packages/messaging/src/index.js'
import {
  MessagingRepository,
  createMessagingRuntime,
  openMessagingDb,
  type MessagingPluginConfig,
  type MessagingRuntime,
  type MessagingRuntimeOptions,
} from '../../../packages/messaging/src/index.js'
import * as organizationPlugin from '../../../packages/organization/src/index.js'
import {
  OrganizationRepository,
  createOrganizationRuntime,
  openOrganizationDb,
  type OrganizationPluginConfig,
  type OrganizationRuntime,
} from '../../../packages/organization/src/index.js'
import * as sessionPlugin from '../../../packages/session/src/index.js'
import {
  FileOwnerSecretStore,
  createAccessService,
  createSessionRegistry,
  type AccessServiceHandle,
  type SessionRegistryHandle,
} from '../../../packages/session/src/index.js'
import {
  InMemorySessionRepository,
  type SessionRepository,
} from '../../../packages/session/src/infra/repository.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')

/** Create an isolated temporary directory under `artifacts/tmp/` (never `~/.dsh`, `~/.codex`, or `~/.claude`). */
export function makeE2eTempDir(prefix: string): string {
  const dir = join(REPO_ROOT, 'artifacts', 'tmp', `e2e-${prefix}-${randomUUID().slice(0, 8)}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** Deterministic controllable clock shared across organization, messaging, session, and fake providers. */
export interface ControllableClock {
  nowMs(): number
  nowIso(): IsoTimestamp
  advance(ms: number): void
  set(ms: number): void
}

/** Create a deterministic controllable clock starting at `initialMs` (default 2027-01-01T00:00:00.000Z). */
export function createControllableClock(initialMs = Date.parse('2027-01-01T00:00:00.000Z')): ControllableClock {
  let current = initialMs
  return {
    nowMs: () => current,
    nowIso: () => toIsoTimestamp(current),
    advance(ms: number) {
      current += ms
    },
    set(ms: number) {
      current = ms
    },
  }
}

/** Unwrap a successful `ResultV1<T>`, throwing a descriptive error on failure. */
export function unwrapOk<T>(res: ResultV1<T>): T {
  if (!res.ok) {
    throw new Error(`Expected ok ResultV1, got ${res.error.code}: ${res.error.message}`)
  }
  return res.value
}

/** Unwrap a failed `ResultV1<T>`, throwing a descriptive error on success. */
export function unwrapErr<T>(res: ResultV1<T>): ConductableErrorV1 {
  if (res.ok) {
    throw new Error(`Expected failed ResultV1, got ok: ${JSON.stringify(res.value)}`)
  }
  return res.error
}

/** Recorded provider dispatch for inspecting tool attachment injection and command routing. */
export interface RecordedProviderDispatch {
  readonly op: 'create' | RuntimeCommandKind
  readonly sessionRef?: SessionRef
  readonly requestId: string
  readonly toolAttachment?: ResolvedToolAttachmentV1
}

/** Options for `createE2eFakeProvider`. */
export interface E2eFakeProviderOptions {
  readonly id?: string
  readonly harness?: string
  readonly clock?: ControllableClock
  readonly workspace?: WorkspaceRef
  readonly createEmpty?: boolean
  readonly capabilities?: readonly SessionCapability[]
}

/** Overrides when opening a pending native request on a fake provider. */
export interface TriggerPendingRequestOptions {
  readonly nativeRequestId?: string
  readonly kind?: PendingRequestKind
  readonly actionDigest?: string
  readonly summary?: string
  readonly expiresAt?: IsoTimestamp
  readonly generation?: number
  readonly detail?: Readonly<Record<string, unknown>>
}

/** Contract fake `RuntimeProviderV1` handle with inspection hooks for e2e tests. */
export interface E2eFakeProviderHandle {
  readonly provider: RuntimeProviderV1
  readonly providerId: ProviderInstanceId
  readonly dispatches: readonly RecordedProviderDispatch[]
  readonly resolveRequestCalls: number
  currentGeneration(): number
  bumpGeneration(): number
  seedObservedSession(nativeId?: string): SessionRef
  triggerPendingRequest(ref: SessionRef, options?: TriggerPendingRequestOptions): PendingRequest
  emitRaw(event: RuntimeEventV1): void
  getSession(ref: SessionRef): SessionObservation | undefined
  dispose(): void
}

interface FakeSessionEntry {
  observation: SessionObservation
  readonly pending: Map<string, PendingRequest>
}

function buildCapabilityMap(
  supported: readonly SessionCapability[],
  isObserved: boolean,
): Record<string, CapabilityState> {
  const map: Record<string, CapabilityState> = {}
  for (const cap of supported) {
    const mutating = cap !== 'session.discover' && cap !== 'session.history'
    map[cap] = { supported: true, available: true, authorized: !(isObserved && mutating) }
  }
  return map
}

/** Create a contract fake `RuntimeProviderV1` for composed e2e tests. */
export function createE2eFakeProvider(options?: E2eFakeProviderOptions): E2eFakeProviderHandle {
  const providerId = asProviderInstanceId(options?.id ?? 'fake:e2e-provider')
  const harness = options?.harness ?? 'fake'
  const clock = options?.clock ?? createControllableClock()
  const createEmpty = options?.createEmpty ?? true
  const supported: readonly SessionCapability[] =
    options?.capabilities ?? SESSION_CAPABILITIES.filter(cap => createEmpty || cap !== 'session.createEmpty')

  let generation = 1
  let sequence = 0
  let nextNativeSeq = 0
  let nextRequestSeq = 0
  let resolveRequestCalls = 0

  const sessions = new Map<string, FakeSessionEntry>()
  const listeners = new Set<(event: RuntimeEventV1) => void>()
  const dispatches: RecordedProviderDispatch[] = []

  const nextSeq = () => {
    sequence += 1
    return sequence
  }

  const emit = (event: RuntimeEventV1) => {
    for (const listener of Array.from(listeners)) {
      listener(event)
    }
  }

  const snapshotEntry = (entry: FakeSessionEntry): SessionObservation => ({
    ...entry.observation,
    pendingRequests: [...entry.pending.values()],
    observedAt: clock.nowIso(),
    source: 'snapshot',
    confidence: 'authoritative',
    generation,
  })

  const provider: RuntimeProviderV1 = {
    describe(): ProviderDescriptorV1 {
      return {
        id: providerId,
        harness,
        displayName: `E2E Fake Provider (${harness})`,
        version: '0.0.0-e2e',
        runtimeVersion: 'fake-1.0.0',
        supportedCapabilities: supported,
      }
    },

    async discover(query?: DiscoverQueryV1): Promise<PageV1<SessionObservation>> {
      let items = [...sessions.values()].map(snapshotEntry)
      if (query?.lifecycle && query.lifecycle.length > 0) {
        const allowed = new Set(query.lifecycle)
        items = items.filter(i => allowed.has(i.lifecycle))
      }
      if (query?.ownership && query.ownership.length > 0) {
        const allowed = new Set(query.ownership)
        items = items.filter(i => allowed.has(i.ownership))
      }
      if (query?.workspaceRoot) {
        items = items.filter(i => i.workspace?.rootPath === query.workspaceRoot)
      }
      if (query?.limit !== undefined) items = items.slice(0, query.limit)
      return { items, total: items.length }
    },

    async snapshot(ref: SessionRef): Promise<SessionObservation> {
      const entry = sessions.get(ref.id)
      if (!entry) throw conductableError('NOT_FOUND', `Session not found: ${ref.id}`)
      return snapshotEntry(entry)
    },

    async capabilities(ref?: SessionRef): Promise<CapabilitySet> {
      const isObserved = ref ? sessions.get(ref.id)?.observation.ownership === 'observed' : false
      const capabilities = buildCapabilityMap(supported, isObserved)
      const observedAt = clock.nowIso()
      return ref
        ? { providerInstanceId: providerId, sessionRef: ref, capabilities, observedAt }
        : { providerInstanceId: providerId, capabilities, observedAt }
    },

    async create(
      input: CreateSessionInputV1,
      dispatchOptions?: ProviderDispatchOptionsV1,
    ): Promise<CommandReceiptV1<CreateSessionReceiptDataV1>> {
      dispatches.push({
        op: 'create',
        requestId: input.requestId,
        ...(dispatchOptions?.toolAttachment ? { toolAttachment: dispatchOptions.toolAttachment } : {}),
      })
      const validated = validateCreateSessionInput(input)
      if (!validated.ok) {
        return { requestId: input.requestId, status: 'rejected', error: validated.error }
      }
      if (!createEmpty && validated.value.initialPrompt === undefined) {
        return {
          requestId: validated.value.requestId,
          status: 'rejected',
          error: conductableError('UNSUPPORTED', 'create without initialPrompt requires session.createEmpty'),
        }
      }

      nextNativeSeq += 1
      const ref = makeSessionRef(providerId, asNativeSessionId(`${harness}-sess-${nextNativeSeq}`))
      const now = clock.nowIso()
      const observation: SessionObservation = {
        ref,
        lifecycle: 'live',
        ownership: 'managed',
        activity: 'idle',
        connectivity: 'connected',
        nativeState: 'created',
        pendingRequests: [],
        observedAt: now,
        source: 'native-event',
        confidence: 'authoritative',
        generation,
        ...(validated.value.workspace ? { workspace: validated.value.workspace } : {}),
        ...(validated.value.title !== undefined ? { title: validated.value.title } : {}),
        ...(validated.value.metadata ? { metadata: validated.value.metadata } : {}),
      }
      sessions.set(ref.id, { observation, pending: new Map() })
      emit({
        kind: 'session.observed',
        providerInstanceId: providerId,
        generation,
        sequence: nextSeq(),
        occurredAt: now,
        source: 'native-event',
        confidence: 'authoritative',
        sessionRef: ref,
        observation,
      })
      return {
        requestId: validated.value.requestId,
        status: 'accepted',
        data: { sessionRef: ref, nativeState: 'created' },
      }
    },

    async execute(
      ref: SessionRef,
      cmd: RuntimeCommandV1,
      dispatchOptions?: ProviderDispatchOptionsV1,
    ): Promise<CommandReceiptV1> {
      dispatches.push({
        op: cmd.kind,
        sessionRef: ref,
        requestId: cmd.requestId,
        ...(dispatchOptions?.toolAttachment ? { toolAttachment: dispatchOptions.toolAttachment } : {}),
      })
      const validated = validateRuntimeCommand(cmd)
      if (!validated.ok) {
        return { requestId: cmd.requestId, status: 'rejected', error: validated.error }
      }
      const entry = sessions.get(ref.id)
      if (!entry) {
        return {
          requestId: validated.value.requestId,
          status: 'rejected',
          error: conductableError('NOT_FOUND', `Session not found: ${ref.id}`),
        }
      }
      if (entry.observation.ownership === 'observed' && validated.value.kind !== 'resume') {
        return {
          requestId: validated.value.requestId,
          status: 'rejected',
          error: conductableError('FORBIDDEN', 'Observed sessions are read-only'),
        }
      }

      if (validated.value.kind === 'resolveRequest') {
        resolveRequestCalls += 1
        const req = entry.pending.get(validated.value.nativeRequestId)
        if (!req || req.status !== 'pending') {
          return {
            requestId: validated.value.requestId,
            status: 'rejected',
            error: conductableError('EXPIRED', `Pending request not active: ${validated.value.nativeRequestId}`),
          }
        }
        if (req.expiresAt !== undefined && Date.parse(req.expiresAt) <= clock.nowMs()) {
          return {
            requestId: validated.value.requestId,
            status: 'rejected',
            error: conductableError('EXPIRED', 'Pending request has expired'),
          }
        }
        if (req.generation !== validated.value.generation) {
          return {
            requestId: validated.value.requestId,
            status: 'rejected',
            error: conductableError('EXPIRED', 'Request generation mismatch'),
          }
        }
        if (req.actionDigest !== validated.value.actionDigest) {
          return {
            requestId: validated.value.requestId,
            status: 'rejected',
            error: conductableError('CONFLICT', 'Request actionDigest mismatch'),
          }
        }
        entry.pending.delete(req.nativeRequestId)
        emit({
          kind: 'request.closed',
          providerInstanceId: providerId,
          generation,
          sequence: nextSeq(),
          occurredAt: clock.nowIso(),
          source: 'native-event',
          confidence: 'authoritative',
          sessionRef: ref,
          nativeRequestId: req.nativeRequestId,
          status: 'resolved',
          requestGeneration: req.generation,
        })
        emit({
          kind: 'command.settled',
          providerInstanceId: providerId,
          generation,
          sequence: nextSeq(),
          occurredAt: clock.nowIso(),
          source: 'native-event',
          confidence: 'authoritative',
          sessionRef: ref,
          requestId: validated.value.requestId,
          outcome: 'completed',
        })
        return { requestId: validated.value.requestId, status: 'accepted' }
      }

      const now = clock.nowIso()
      if (validated.value.kind === 'detach') {
        entry.observation = { ...entry.observation, lifecycle: 'cold', activity: 'idle', observedAt: now }
      } else if (validated.value.kind === 'resume') {
        entry.observation = {
          ...entry.observation,
          lifecycle: 'live',
          ownership: validated.value.adopt ? 'adopted' : entry.observation.ownership,
          observedAt: now,
        }
      }
      emit({
        kind: 'command.settled',
        providerInstanceId: providerId,
        generation,
        sequence: nextSeq(),
        occurredAt: now,
        source: 'native-event',
        confidence: 'authoritative',
        sessionRef: ref,
        requestId: validated.value.requestId,
        outcome: 'completed',
      })
      return { requestId: validated.value.requestId, status: 'accepted' }
    },

    async restoreOwnership(owned: readonly OwnedSessionV1[]): Promise<void> {
      for (const item of owned) {
        const ref = makeSessionRef(providerId, item.nativeId)
        const existing = sessions.get(ref.id)
        if (existing) {
          existing.observation = {
            ...existing.observation,
            ownership: item.ownership,
            nativeState: item.nativeState,
            generation,
            observedAt: clock.nowIso(),
          }
        }
      }
    },

    subscribe(listener: (event: RuntimeEventV1) => void): Disposer {
      listeners.add(listener)
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        listeners.delete(listener)
      }
    },
  }

  return {
    provider,
    providerId,
    dispatches,
    get resolveRequestCalls() {
      return resolveRequestCalls
    },
    currentGeneration: () => generation,
    bumpGeneration() {
      generation += 1
      for (const entry of sessions.values()) {
        // Volatile native pending requests do not survive a provider restart (AGENTS.md).
        entry.pending.clear()
        entry.observation = { ...entry.observation, generation, pendingRequests: [] }
      }
      return generation
    },
    seedObservedSession(nativeId?: string): SessionRef {
      nextNativeSeq += 1
      const ref = makeSessionRef(providerId, asNativeSessionId(nativeId ?? `${harness}-observed-${nextNativeSeq}`))
      sessions.set(ref.id, {
        observation: {
          ref,
          lifecycle: 'live',
          ownership: 'observed',
          activity: 'idle',
          connectivity: 'connected',
          nativeState: 'created',
          pendingRequests: [],
          observedAt: clock.nowIso(),
          source: 'snapshot',
          confidence: 'high',
          generation,
        },
        pending: new Map(),
      })
      return ref
    },
    triggerPendingRequest(ref: SessionRef, reqOpts?: TriggerPendingRequestOptions): PendingRequest {
      const entry = sessions.get(ref.id)
      if (!entry) throw conductableError('NOT_FOUND', `Session not found: ${ref.id}`)
      nextRequestSeq += 1
      const now = clock.nowIso()
      const req: PendingRequest = {
        nativeRequestId: reqOpts?.nativeRequestId ?? `${harness}-req-${nextRequestSeq}`,
        sessionRef: ref,
        kind: reqOpts?.kind ?? 'approval',
        status: 'pending',
        actionDigest: reqOpts?.actionDigest ?? `sha256:${harness}-action-${nextRequestSeq}`,
        summary: reqOpts?.summary ?? 'Fake approval request',
        generation: reqOpts?.generation ?? generation,
        createdAt: now,
        ...(reqOpts?.expiresAt !== undefined ? { expiresAt: reqOpts.expiresAt } : {}),
        ...(reqOpts?.detail !== undefined ? { detail: reqOpts.detail } : {}),
      }
      entry.pending.set(req.nativeRequestId, req)
      emit({
        kind: 'request.opened',
        providerInstanceId: providerId,
        generation,
        sequence: nextSeq(),
        occurredAt: now,
        source: 'native-event',
        confidence: 'authoritative',
        sessionRef: ref,
        request: req,
      })
      return req
    },
    emitRaw(event: RuntimeEventV1): void {
      emit(event)
    },
    getSession(ref: SessionRef): SessionObservation | undefined {
      return sessions.get(ref.id)?.observation
    },
    dispose(): void {
      listeners.clear()
      sessions.clear()
    },
  }
}

/** Deterministic messaging worker & delivery tuning options passed to `createMessagingRuntime`. */
export type ComposeMessagingOptions = Omit<
  MessagingRuntimeOptions,
  'repository' | 'clock' | 'lookupActiveBindings'
>

/** Options for `composeM2Stack`. */
export interface ComposeM2StackOptions {
  /** Existing isolated data directory (used for restart tests); created under `artifacts/tmp/` when omitted. */
  readonly dataDir?: string
  /** Optional prefix when auto-creating a data directory under `artifacts/tmp/`. */
  readonly dirPrefix?: string
  /** Shared controllable clock; defaults to a fresh clock at 2027-01-01T00:00:00.000Z. */
  readonly clock?: ControllableClock
  /** Existing `SessionRepository` to reuse across restarts; defaults to a fresh `InMemorySessionRepository`. */
  readonly sessionRepository?: SessionRepository
  /** Whether to compose `@conductable/organization` (default true). */
  readonly includeOrganization?: boolean
  /** Whether to compose `@conductable/agent-tools` (default true). */
  readonly includeAgentTools?: boolean
  /** Optional deterministic messaging runtime tuning (retryDelayMs, maxAttempts, reconcileTimeoutMs, probes). */
  readonly messaging?: ComposeMessagingOptions
}

/** Options for `ComposedM2Stack.restart()`. */
export interface RestartM2StackOptions {
  /** Reuse the same `SessionRepository` instance across restart (default true). */
  readonly preserveSessionRepo?: boolean
  /** Optional overrides for messaging runtime options on the restarted stack. */
  readonly messaging?: ComposeMessagingOptions
}

/** Live composed stack of real M2 packages (`session` + `organization` + `messaging` + `agent-tools`). */
export interface ComposedM2Stack {
  readonly dataDir: string
  readonly ownerSecretPath: string
  readonly orgDbPath: string
  readonly msgDbPath: string
  readonly clock: ControllableClock
  readonly access: AccessServiceHandle
  readonly session: SessionRegistryHandle
  readonly sessionRepo: SessionRepository
  readonly orgRepo?: OrganizationRepository
  readonly orgRuntime?: OrganizationRuntime
  readonly orgRegistry?: OrganizationRegistryV1
  readonly msgRepo: MessagingRepository
  readonly msgRuntime: MessagingRuntime
  readonly msgRegistry: MessagingRegistryV1
  readonly agentTools?: AgentToolsRuntime
  /** Pre-authenticated local owner client bound to this stack's `AccessServiceV1`. */
  readonly owner: BoundClientV1
  /** Returns the real `AccessPrincipalV1` minted by `AccessServiceV1` for `client`. */
  principalOf(client: BoundClientV1): AccessPrincipalV1
  /** Returns the local owner secret persisted in `ownerSecretPath` (mode 0600). */
  ownerSecret(): string
  /** Authenticates a fresh local owner client using the file-backed secret. */
  authenticateOwner(): Promise<BoundClientV1>
  /** Registers a `RuntimeProviderV1`, waits for reconciliation, and returns an independent idempotent disposer. */
  registerProvider(provider: RuntimeProviderV1, options?: { readonly namespace?: string }): Promise<Disposer>
  /** Tears down this stack (preserving `dataDir` and by default `sessionRepo`) and boots fresh handles. */
  restart(options?: RestartM2StackOptions): Promise<ComposedM2Stack>
  /** Cleanly disposes all services, loopback servers, and SQLite DBs; optionally deletes `dataDir`. */
  dispose(options?: { readonly removeDataDir?: boolean }): Promise<void>
}

/** Compose the real M2 packages into an isolated in-process host stack (no background polling timers). */
export async function composeM2Stack(options?: ComposeM2StackOptions): Promise<ComposedM2Stack> {
  const ownedDir = options?.dataDir === undefined
  const dataDir = options?.dataDir ?? makeE2eTempDir(options?.dirPrefix ?? 'm2')
  const clock = options?.clock ?? createControllableClock()
  const sessionRepo = options?.sessionRepository ?? new InMemorySessionRepository()
  const includeOrg = options?.includeOrganization ?? true
  const includeAgentTools = options?.includeAgentTools ?? true

  const ownerSecretPath = join(dataDir, 'conductable-session', 'owner.secret')
  const orgDbPath = join(dataDir, 'organization.sqlite')
  const msgDbPath = join(dataDir, 'messaging.sqlite')

  const ownerSecretStore = new FileOwnerSecretStore(ownerSecretPath)
  const access = createAccessService({ ownerSecretStore })
  const session = createSessionRegistry({ repository: sessionRepo, clock: clock.nowIso })
  const disposers = new Set<Disposer>()
  const principalsBySessionView = new WeakMap<BoundClientV1['session'], AccessPrincipalV1>()

  disposers.add(
    access.register('view', {
      kind: 'session',
      open: principal => {
        const view = session.openView(principal)
        principalsBySessionView.set(view, principal)
        return view
      },
    }),
  )

  let orgDb: ReturnType<typeof openOrganizationDb> | undefined
  let orgRepo: OrganizationRepository | undefined
  let orgRuntime: OrganizationRuntime | undefined
  if (includeOrg) {
    orgDb = openOrganizationDb(orgDbPath, 'WAL')
    orgRepo = new OrganizationRepository(orgDb, clock.nowMs)
    orgRepo.ensureDefaultPersonalOrg()
    orgRuntime = createOrganizationRuntime({ repository: orgRepo, clock: clock.nowMs })
    disposers.add(access.register('authority', orgRuntime.authority))
    disposers.add(access.register('view', orgRuntime.viewProvider))
  }

  const msgDb = openMessagingDb(msgDbPath, 'WAL')
  let notifyInbox: ((events: Parameters<MessagingRuntime['notifyInboxEvents']>[0]) => void) | undefined
  const msgRepo = new MessagingRepository(msgDb, clock.nowMs, events => notifyInbox?.(events))
  const msgRuntime = createMessagingRuntime({
    ...options?.messaging,
    repository: msgRepo,
    clock: clock.nowMs,
    ...(orgRepo
      ? {
          lookupActiveBindings: participantId =>
            orgRepo.listBindings({ participantId, status: 'active' }),
        }
      : {}),
  })
  notifyInbox = msgRuntime.notifyInboxEvents
  disposers.add(access.register('view', msgRuntime.viewProvider))

  const owner = unwrapOk(await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }))

  let bindSeq = 0
  let agentTools: AgentToolsRuntime | undefined
  if (includeAgentTools) {
    agentTools = await createAgentToolsRuntime({
      getAccess: () => access,
      getAuthority: () => orgRuntime?.authority,
      bindExecutionEndpoint: async ({ participantId, endpointRef }) => {
        bindSeq += 1
        return owner.organization.command('bindEndpoint', {
          requestId: asRequestId(`compose-bind-${bindSeq}-${participantId}-${endpointRef}`),
          participantId,
          endpointRef,
        })
      },
    })
    disposers.add(access.register('ingress', agentTools.mcpIngress))
    disposers.add(access.register('ingress', agentTools.dshIngress))
    disposers.add(session.register('toolAttachmentResolver', agentTools.attachments.resolver))
    if (orgRuntime) {
      disposers.add(orgRuntime.authority.onBindingInvalidated(bindingId => agentTools?.store.invalidateBinding(bindingId)))
    }
  }

  let disposed = false

  const dispose = async (disposeOpts?: { readonly removeDataDir?: boolean }): Promise<void> => {
    if (disposed) return
    disposed = true
    const toDispose = Array.from(disposers).toReversed()
    disposers.clear()
    for (const d of toDispose) {
      try {
        d()
      } catch {
        // Best-effort teardown (T-L7-03): continue releasing remaining disposers, brokers, and SQLite handles.
      }
    }
    if (agentTools) await agentTools.close()
    session.dispose()
    access.dispose()
    msgDb.close()
    orgDb?.close()
    if (disposeOpts?.removeDataDir ?? ownedDir) {
      rmSync(dataDir, { recursive: true, force: true })
    }
  }

  return {
    dataDir,
    ownerSecretPath,
    orgDbPath,
    msgDbPath,
    clock,
    access,
    session,
    sessionRepo,
    ...(orgRepo ? { orgRepo } : {}),
    ...(orgRuntime ? { orgRuntime, orgRegistry: orgRuntime.registry } : {}),
    msgRepo,
    msgRuntime,
    msgRegistry: msgRuntime.registry,
    ...(agentTools ? { agentTools } : {}),
    owner,
    principalOf(client: BoundClientV1): AccessPrincipalV1 {
      const principal = principalsBySessionView.get(client.session)
      if (!principal) {
        throw new Error('BoundClientV1 was not issued by this stack AccessServiceV1')
      }
      return principal
    },
    ownerSecret: () => access.getOwnerSecret(),
    authenticateOwner: async () =>
      unwrapOk(await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })),
    async registerProvider(provider: RuntimeProviderV1, regOpts?: { readonly namespace?: string }): Promise<Disposer> {
      const desc = provider.describe()
      const rawDispose = session.register('provider', {
        id: desc.id,
        apiRange: '^1.0.0',
        capabilities: desc.supportedCapabilities,
        ...(regOpts?.namespace ? { namespace: regOpts.namespace } : {}),
        implementation: provider,
      })
      let removed = false
      const independentDispose: Disposer = () => {
        if (removed) return
        removed = true
        disposers.delete(independentDispose)
        rawDispose()
      }
      disposers.add(independentDispose)
      await session.reconcileProvider(desc.id)
      return independentDispose
    },
    async restart(restartOpts?: RestartM2StackOptions): Promise<ComposedM2Stack> {
      await dispose({ removeDataDir: false })
      const nextMessaging = restartOpts?.messaging ?? options?.messaging
      return composeM2Stack({
        dataDir,
        clock,
        ...(restartOpts?.preserveSessionRepo === false ? {} : { sessionRepository: sessionRepo }),
        includeOrganization: includeOrg,
        includeAgentTools,
        ...(nextMessaging ? { messaging: nextMessaging } : {}),
      })
    },
    dispose,
  }
}

/** Supported Cordis plugin names for order-independent composition and reload tests. */
export type CordisPluginName = 'session' | 'organization' | 'messaging' | 'agent-tools'

/** Per-plugin configuration overrides for `composeCordisPlugins`. */
export interface CordisPluginConfigs {
  readonly organization?: OrganizationPluginConfig
  readonly messaging?: MessagingPluginConfig
  readonly 'agent-tools'?: AgentToolsPluginConfig
}

/** Options for `composeCordisPlugins`. */
export interface ComposeCordisPluginsOptions {
  /** Isolated data directory; created under `artifacts/tmp/` when omitted. */
  readonly dataDir?: string
  /** Optional prefix when auto-creating a data directory under `artifacts/tmp/`. */
  readonly dirPrefix?: string
  /** Exact plugin load order (defaults to `['session', 'organization', 'messaging', 'agent-tools']`). */
  readonly order?: readonly CordisPluginName[]
  /** Optional per-plugin config overrides (defaults isolate SQLite & owner.secret inside `dataDir`). */
  readonly configs?: CordisPluginConfigs
}

/** Live Cordis host composing conductable plugins in caller-specified order with per-plugin unload/reload. */
export interface ComposedCordisHost {
  readonly ctx: Context
  readonly dataDir: string
  readonly orgDbPath: string
  readonly msgDbPath: string
  readonly ownerSecretPath: string
  /** Load one plugin fork in `ctx` and wait for activation. Throws if already loaded. */
  load(name: CordisPluginName, configOverride?: unknown): Promise<void>
  /** Dispose one plugin's Cordis fork without stopping sibling plugins. */
  unload(name: CordisPluginName): Promise<void>
  /** Unload and re-load one plugin fork in place. */
  reload(name: CordisPluginName, configOverride?: unknown): Promise<void>
  /** True while `name` has an active Cordis fork. */
  isLoaded(name: CordisPluginName): boolean
  /** Dispose all active plugin forks in reverse order, stop `ctx`, and optionally delete `dataDir`. */
  dispose(options?: { readonly removeDataDir?: boolean }): Promise<void>
}

const DEFAULT_CORDIS_ORDER: readonly CordisPluginName[] = [
  'session',
  'organization',
  'messaging',
  'agent-tools',
]

/**
 * Compose real conductable Cordis plugins in any caller-given order with per-plugin fork dispose & reload.
 * Isolates `profileContext` and `dshPath` inside `artifacts/tmp/` so no plugin touches `~/.dsh`.
 */
export async function composeCordisPlugins(options?: ComposeCordisPluginsOptions): Promise<ComposedCordisHost> {
  const ownedDir = options?.dataDir === undefined
  const dataDir = options?.dataDir ?? makeE2eTempDir(options?.dirPrefix ?? 'cordis')
  const profileName = 'e2e-isolated'
  const orgDbPath = join(dataDir, 'organization.sqlite')
  const msgDbPath = join(dataDir, 'messaging.sqlite')
  const ownerSecretPath = join(dataDir, 'data', 'profiles', profileName, 'conductable-session', 'owner.secret')

  const ctx = new Context()
  ctx.provide('profileContext' as never, { name: profileName, home: dataDir } as never)
  ctx.provide(
    'dshPath' as never,
    ((category: string, ...segments: string[]) => join(dataDir, category, ...segments)) as never,
  )

  type CordisFork = ReturnType<Context['plugin']>
  const forks = new Map<CordisPluginName, CordisFork>()
  const loadOrder: CordisPluginName[] = []

  const load = async (pluginName: CordisPluginName, configOverride?: unknown): Promise<void> => {
    if (forks.has(pluginName)) {
      throw new Error(`Cordis plugin '${pluginName}' is already loaded`)
    }
    let fork: CordisFork
    switch (pluginName) {
      case 'session':
        fork = ctx.plugin(sessionPlugin)
        break
      case 'organization':
        fork = ctx.plugin(organizationPlugin, {
          dbPath: orgDbPath,
          ...options?.configs?.organization,
          ...(configOverride as OrganizationPluginConfig | undefined),
        })
        break
      case 'messaging':
        fork = ctx.plugin(messagingPlugin, {
          dbPath: msgDbPath,
          pollIntervalMs: 60_000,
          ...options?.configs?.messaging,
          ...(configOverride as MessagingPluginConfig | undefined),
        })
        break
      case 'agent-tools':
        fork = ctx.plugin(agentToolsPlugin, {
          ...options?.configs?.['agent-tools'],
          ...(configOverride as AgentToolsPluginConfig | undefined),
        })
        break
    }
    forks.set(pluginName, fork)
    loadOrder.push(pluginName)
    await fork.await()
  }

  const unload = async (pluginName: CordisPluginName): Promise<void> => {
    const fork = forks.get(pluginName)
    if (!fork) return
    forks.delete(pluginName)
    const idx = loadOrder.indexOf(pluginName)
    if (idx !== -1) loadOrder.splice(idx, 1)
    await fork.dispose()
  }

  const reload = async (pluginName: CordisPluginName, configOverride?: unknown): Promise<void> => {
    await unload(pluginName)
    await load(pluginName, configOverride)
  }

  for (const pluginName of options?.order ?? DEFAULT_CORDIS_ORDER) {
    await load(pluginName)
  }

  let disposed = false
  const dispose = async (disposeOpts?: { readonly removeDataDir?: boolean }): Promise<void> => {
    if (disposed) return
    disposed = true
    for (const pluginName of loadOrder.toReversed()) {
      await unload(pluginName)
    }
    if (disposeOpts?.removeDataDir ?? ownedDir) {
      rmSync(dataDir, { recursive: true, force: true })
    }
  }

  return {
    ctx,
    dataDir,
    orgDbPath,
    msgDbPath,
    ownerSecretPath,
    load,
    unload,
    reload,
    isLoaded: name => forks.has(name),
    dispose,
  }
}

/** Minimal stdio JSON-RPC client for exercising the real `@conductable/agent-tools` MCP bridge. */
export interface E2eMcpClient {
  request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>
  callTool<T = unknown>(name: string, args: Record<string, unknown>): Promise<ResultV1<T>>
  close(): Promise<void>
}

/** Minimal safe process env keys passed to the spawned MCP bridge child (excludes unrelated host/CI secrets). */
const MCP_BRIDGE_ENV_ALLOWLIST = ['PATH', 'HOME', 'TMPDIR', 'SystemRoot', 'NODE_ENV'] as const

/** Spawn the real `mcp-stdio` bridge from a `ResolvedToolAttachmentV1.launch` config. */
export function spawnE2eMcpClient(
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
): E2eMcpClient {
  const childEnv: Record<string, string> = {}
  for (const key of MCP_BRIDGE_ENV_ALLOWLIST) {
    const val = process.env[key]
    if (val !== undefined) childEnv[key] = val
  }
  Object.assign(childEnv, env)
  const child: ChildProcessWithoutNullStreams = spawn(command, [...args], {
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const pending = new Map<number, (msg: Record<string, unknown>) => void>()
  let nextId = 1
  const rl = createInterface({ input: child.stdout })
  rl.on('line', line => {
    if (!line.trim()) return
    const parsed = JSON.parse(line) as { id?: number }
    if (typeof parsed.id === 'number') {
      const resolvePending = pending.get(parsed.id)
      if (resolvePending) {
        pending.delete(parsed.id)
        resolvePending(parsed as Record<string, unknown>)
      }
    }
  })

  const request = (method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> =>
    new Promise((resolveReq, rejectReq) => {
      const id = nextId++
      pending.set(id, resolveReq)
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`, err => {
        if (err) {
          pending.delete(id)
          rejectReq(err)
        }
      })
    })

  return {
    request,
    async callTool<T = unknown>(name: string, toolArgs: Record<string, unknown>): Promise<ResultV1<T>> {
      const resp = await request('tools/call', { name, arguments: toolArgs })
      const result = resp['result'] as { content: Array<{ text: string }> }
      return JSON.parse(result.content[0]?.text ?? '{}') as ResultV1<T>
    },
    async close(): Promise<void> {
      rl.close()
      child.stdin.end()
      await new Promise<void>(resolveExit => {
        if (child.exitCode !== null) {
          resolveExit()
          return
        }
        child.once('exit', () => resolveExit())
        child.kill('SIGTERM')
      })
    },
  }
}

/** Recursively assert that none of `secrets` appear in the serialized representation of `value`. */
export function assertNoSecretLeak(value: unknown, secrets: readonly string[], label = 'value'): void {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value)
  if (!serialized) return
  for (const secret of secrets) {
    if (secret.length > 0 && serialized.includes(secret)) {
      throw new Error(`Secret leaked into ${label} (matched ${secret.length}-char secret)`)
    }
  }
}
