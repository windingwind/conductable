/**
 * RuntimeProviderV1 SPI and registration descriptors implemented by DSH, Codex, Claude, and external providers.
 * Adapters own their transport and protocol; the session service never branches on provider protocols (spec pp.20, 24).
 * The session service is the only business command ledger (ADR-0007 §7): providers keep protocol
 * correlation, upstream idempotency keys and transient de-duplication only, never a business ledger.
 * The `requestId` a provider receives is a correlation id unique per ledger entry, derived
 * deterministically by the session service from identity namespace + caller requestId; it is never
 * the raw caller key, so two identities reusing one requestId never collide at a provider.
 * SPI methods reject with a `ConductableErrorV1`; the session service maps rejections into results.
 */
import type { CommandReceiptV1, Disposer, PageV1, PageQueryV1 } from '../common/index.js'
import type { CreateSessionInputV1, CreateSessionOutcomeV1, HistoryEntryV1, HistoryQueryV1, RuntimeCommandV1 } from './commands.js'
import type { RuntimeEventV1 } from './events.js'
import type { NativeSessionId, ProviderInstanceId, SessionRef } from './ids.js'
import type { CapabilitySet, SessionCapability, SessionLifecycle, SessionObservation, SessionOwnership } from './observation.js'
import type { ResolvedToolAttachmentV1 } from './tool-attachment.js'

/** Static descriptor describing a registered runtime provider instance. */
export interface ProviderDescriptorV1 {
  /** Stable, persisted identifier for this provider runtime instance. */
  readonly id: ProviderInstanceId
  /** Harness family identifier (e.g. `'dsh'`, `'codex'`, `'claude'`). */
  readonly harness: string
  /** Human-readable provider display name. */
  readonly displayName: string
  /** Semantic version of the provider adapter package. */
  readonly version: string
  /** Optional version of the underlying harness CLI or SDK. */
  readonly runtimeVersion?: string
  /** Static list of capabilities supported by this adapter. */
  readonly supportedCapabilities: readonly SessionCapability[]
}

/** Filter parameters for discovering sessions from a provider. */
export interface DiscoverQueryV1 extends PageQueryV1 {
  /** Optional lifecycle filter. */
  readonly lifecycle?: readonly SessionLifecycle[]
  /** Optional ownership filter. */
  readonly ownership?: readonly SessionOwnership[]
  /** Optional workspace root path filter. */
  readonly workspaceRoot?: string
}

/**
 * Non-persisted, non-serializable options for one provider dispatch (ADR-0006 §3).
 * Never copied into commands, receipts, ledgers or events.
 */
export interface ProviderDispatchOptionsV1 {
  /** Tool attachment to inject for this dispatch; present only for providers advertising `session.toolAttachment`. */
  readonly toolAttachment?: ResolvedToolAttachmentV1
}

/** Persisted ownership of one native session, restored to the provider after re-registration (M15). */
export interface OwnedSessionV1 {
  /** Native session identifier owned by the provider instance. */
  readonly nativeId: NativeSessionId
  /** Persisted ownership; `observed` sessions are not restored. */
  readonly ownership: Exclude<SessionOwnership, 'observed'>
}

/** Runtime Provider SPI implemented by every harness adapter (spec p.20). */
export interface RuntimeProviderV1 {
  /** Returns static metadata describing this provider instance. */
  describe(): ProviderDescriptorV1
  /** Lists discoverable sessions matching `query` without waking cold agents. */
  discover(query?: DiscoverQueryV1): Promise<PageV1<SessionObservation>>
  /** Returns an authoritative observation of `ref`; rejects with `ConductableErrorV1(NOT_FOUND)` if absent. */
  snapshot(ref: SessionRef): Promise<SessionObservation>
  /** Evaluates current supported/available/authorized capabilities globally or for `ref`. */
  capabilities(ref?: SessionRef): Promise<CapabilitySet>
  /**
   * Creates a managed session and returns `accepted` only once a native id exists (native outcome) or a
   * reservation is persisted (`PendingSessionCreateV1`, resolved later by `session.reservationResolved`).
   * With a tool attachment the session service omits `initialPrompt` and sends it after
   * `ToolAttachmentResolverV1.confirm` (ADR-0006 §2).
   */
  create(input: CreateSessionInputV1, options?: ProviderDispatchOptionsV1): Promise<CommandReceiptV1<CreateSessionOutcomeV1>>
  /** Executes a side-effecting command against `ref`; `cmd.requestId` is a correlation key, not a business ledger key. */
  execute(ref: SessionRef, cmd: RuntimeCommandV1, options?: ProviderDispatchOptionsV1): Promise<CommandReceiptV1>
  /**
   * Restores ownership persisted by the session service, called after registration and before
   * reconciliation (directive §4: re-register → reconcile → resume delivery), so restarted managed and
   * adopted sessions are not downgraded to `observed`. Optional only until the provider lanes migrate.
   */
  restoreOwnership?(owned: readonly OwnedSessionV1[]): Promise<void>
  /** Subscribes to sequenced runtime events; returns an idempotent `Disposer`. */
  subscribe(emit: (event: RuntimeEventV1) => void): Disposer
  /** Optional capability-negotiated transcript history reader (`session.history`). */
  history?(ref: SessionRef, query?: HistoryQueryV1): Promise<PageV1<HistoryEntryV1>>
}

/** Registration payload passed to `SessionRegistryV1.register('provider', spec)` (spec p.16). */
export interface ProviderRegistrationV1 {
  /** Unique provider instance ID; duplicate active registrations are rejected. */
  readonly id: ProviderInstanceId
  /** Semver range of the session v1 contract required by this provider (e.g. `'^1.0.0'`). */
  readonly apiRange: string
  /** Declared capabilities advertised at registration time. */
  readonly capabilities: readonly SessionCapability[]
  /** Optional owner/plugin namespace for diagnostics and policy. */
  readonly namespace?: string
  /** Local provider implementation; never serialized across JSON boundaries. */
  readonly implementation: RuntimeProviderV1
}
