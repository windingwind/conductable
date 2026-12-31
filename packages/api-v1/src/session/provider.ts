/**
 * RuntimeProviderV1 SPI and registration descriptors implemented by DSH, Codex, Claude, and external providers.
 * Adapters own their transport and protocol; SessionServiceV1 never branches on provider protocols (spec pp.20, 24).
 */
import type { CommandReceiptV1, Disposer, Page, PageQueryV1 } from '../common/index.js'
import type { CreateSessionInputV1, CreateSessionReceiptDataV1, HistoryEntryV1, HistoryQueryV1, RuntimeCommandV1 } from './commands.js'
import type { RuntimeEventV1 } from './events.js'
import type { ProviderInstanceId, SessionRef } from './ids.js'
import type { CapabilitySet, SessionCapability, SessionLifecycle, SessionObservation, SessionOwnership } from './observation.js'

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

/** Runtime Provider SPI implemented by every harness adapter (spec p.20). */
export interface RuntimeProviderV1 {
  /** Returns static metadata describing this provider instance. */
  describe(): ProviderDescriptorV1
  /** Lists discoverable sessions matching `query` without waking cold agents. */
  discover(query?: DiscoverQueryV1): Promise<Page<SessionObservation>>
  /** Returns an authoritative observation of `ref`; rejects with `ConductableErrorV1(NOT_FOUND)` if absent. */
  snapshot(ref: SessionRef): Promise<SessionObservation>
  /** Evaluates current supported/available/authorized capabilities globally or for `ref`. */
  capabilities(ref?: SessionRef): Promise<CapabilitySet>
  /** Creates a managed session, persisting native identity before returning `accepted`. */
  create(input: CreateSessionInputV1): Promise<CommandReceiptV1<CreateSessionReceiptDataV1>>
  /** Executes a side-effecting command against `ref` and returns an immediate receipt. */
  execute(ref: SessionRef, cmd: RuntimeCommandV1): Promise<CommandReceiptV1>
  /** Subscribes to sequenced runtime events; returns an idempotent `Disposer`. */
  subscribe(emit: (event: RuntimeEventV1) => void): Disposer
  /** Optional capability-negotiated transcript history reader (`session.history`). */
  history?(ref: SessionRef, query?: HistoryQueryV1): Promise<Page<HistoryEntryV1>>
}

/** Registration payload passed to `SessionServiceV1.register('provider', spec)` (spec p.16). */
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
