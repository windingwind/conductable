/**
 * `@conductable/api-v1/conductor` — serializable conductor configuration, lifecycle status,
 * command DTOs, and event contracts (R05, R06, R07, D327, PI-04).
 *
 * Browser-safe: zero Node built-ins, zero live handles, zero secret fields.
 * `ConductorBindingDescriptorV1` is the single shared contract for serializable conductor level
 * bindings (aligned with `@conductable/conductor` PI-01).
 */
import type { Cursor, IsoTimestamp, RequestId, Revision } from '../common/index.js'
import type { EndpointRef, ParticipantId, ScopeId } from '../organization/types.js'
import type { ProviderInstanceId, SessionId, WorkspaceRef } from '../session/ids.js'
import type { ToolAttachmentRef } from '../session/tool-attachment.js'

/** Observable lifecycle state of `@conductable/conductor`. */
export const CONDUCTOR_PLUGIN_STATES = [
  'disabled',
  'waiting-recovery-gate',
  'starting',
  'active',
  'unavailable',
  'failed',
] as const

/** Lifecycle state of `@conductable/conductor`. */
export type ConductorPluginStateV1 = (typeof CONDUCTOR_PLUGIN_STATES)[number]

/**
 * Serializable configuration descriptor for one conductor level binding (ordinary DSH session
 * acting as a nested conductor). Carries zero secrets and zero live client handles.
 *
 * Runtime invariants enforced by `@conductable/conductor` (PI-01 / #258):
 * - `participantId` must reference an `agent` participant (`kind === 'agent'`).
 * - `scopeId` is required and binds the Decision subscription scope for this conductor level.
 * - `endpointRef`, when supplied, must match the participant's sole active primary non-channel endpoint.
 */
export interface ConductorBindingDescriptorV1 {
  /** Stable organization participant (`kind === 'agent'`) representing this conductor level. */
  readonly participantId: ParticipantId
  /** Target provider instance (typically `'dsh:local'`). */
  readonly providerInstanceId: ProviderInstanceId
  /** Required organization scope restricting which Decision events this conductor subscribes to. */
  readonly scopeId: ScopeId
  /** Optional expected active primary non-channel endpoint ref for this conductor participant. */
  readonly endpointRef?: EndpointRef
  /** Optional existing session ID to resume/adopt instead of creating a new session. */
  readonly sessionId?: SessionId
  /** When `true` with `sessionId`, passes `adopt: true` on `session.command('resume', ...)`. */
  readonly adopt?: boolean
  /** Optional ADR-0006 tool attachment ref granting scoped decision/session tools. */
  readonly toolAttachmentRef?: ToolAttachmentRef
  /** Optional workspace reference for newly created conductor sessions. */
  readonly workspace?: WorkspaceRef
  /** Optional human-readable session title. */
  readonly title?: string
}

/** Read-only snapshot of `@conductable/conductor` configuration and live status. */
export interface ConductorConfigSnapshotV1 {
  /** Whether conductor automation is enabled in configuration. */
  readonly enabled: boolean
  /** Current plugin lifecycle state (`'unavailable'` when required dependencies or bindings are absent). */
  readonly state: ConductorPluginStateV1
  /** Optional short machine-readable reason when inactive, unavailable, or failed. */
  readonly reason?: string
  /** Current durable configuration revision for optimistic concurrency (CAS). */
  readonly revision: Revision
  /** Serializable conductor level bindings (no secrets, no live handles). */
  readonly bindings: readonly ConductorBindingDescriptorV1[]
  /** Number of configured bindings currently wired and active. */
  readonly activeBindingCount: number
  /** RFC 3339 timestamp of the last configuration or status update. */
  readonly updatedAt: IsoTimestamp
}

/** Identity-free command input for enabling or disabling conductor automation. */
export interface SetConductorEnabledInputV1 {
  /** Caller-chosen idempotency key. */
  readonly requestId: RequestId
  /** Target enabled state; disabling never affects durable tasks, messages, or manual decisions. */
  readonly enabled: boolean
  /** Optional expected configuration revision for optimistic concurrency (CAS). */
  readonly expectedRevision?: Revision
}

/** Identity-free command input for adding or updating a conductor level binding. */
export interface UpsertConductorBindingInputV1 {
  /** Caller-chosen idempotency key. */
  readonly requestId: RequestId
  /** Serializable binding descriptor (keyed by `binding.participantId`). */
  readonly binding: ConductorBindingDescriptorV1
  /** Optional expected configuration revision for optimistic concurrency (CAS). */
  readonly expectedRevision?: Revision
}

/** Identity-free command input for removing a conductor level binding by participant ID. */
export interface RemoveConductorBindingInputV1 {
  /** Caller-chosen idempotency key. */
  readonly requestId: RequestId
  /** Participant identifier of the binding to remove. */
  readonly participantId: ParticipantId
  /** Optional expected configuration revision for optimistic concurrency (CAS). */
  readonly expectedRevision?: Revision
}

/** Receipt returned by conductor configuration commands. */
export interface ConductorCommandReceiptV1 {
  /** Current conductor configuration snapshot after applying the command. */
  readonly config: ConductorConfigSnapshotV1
  /** True when an identical earlier request answered this call without re-executing. */
  readonly replayed: boolean
}

/**
 * Subscription filter for `ConductorClientV1.subscribe`.
 * Replayed events after `after` are filtered by the principal's current `conductor.read` authority
 * and replay terminates immediately if the binding is invalidated.
 */
export interface ConductorSubscriptionV1 {
  /** Optional resume cursor from a previous `ConductorConfigEventV1.cursor` (valid for the host process lifetime). */
  readonly after?: Cursor
}

/** Discriminant kinds of `ConductorConfigEventV1`. */
export const CONDUCTOR_CONFIG_EVENT_KINDS = [
  'conductor.enabledChanged',
  'conductor.bindingUpserted',
  'conductor.bindingRemoved',
  'conductor.statusChanged',
] as const

/** Kind of a conductor configuration or lifecycle event. */
export type ConductorConfigEventKind = (typeof CONDUCTOR_CONFIG_EVENT_KINDS)[number]

/** Ordered event emitted to authorized `ConductorClientV1.subscribe` listeners. */
export type ConductorConfigEventV1 =
  | {
      readonly kind: 'conductor.enabledChanged'
      readonly cursor: Cursor
      readonly revision: Revision
      readonly at: IsoTimestamp
      readonly enabled: boolean
      readonly config: ConductorConfigSnapshotV1
    }
  | {
      readonly kind: 'conductor.bindingUpserted'
      readonly cursor: Cursor
      readonly revision: Revision
      readonly at: IsoTimestamp
      readonly binding: ConductorBindingDescriptorV1
      readonly config: ConductorConfigSnapshotV1
    }
  | {
      readonly kind: 'conductor.bindingRemoved'
      readonly cursor: Cursor
      readonly revision: Revision
      readonly at: IsoTimestamp
      readonly participantId: ParticipantId
      readonly config: ConductorConfigSnapshotV1
    }
  | {
      readonly kind: 'conductor.statusChanged'
      readonly cursor: Cursor
      readonly revision: Revision
      readonly at: IsoTimestamp
      readonly state: ConductorPluginStateV1
      readonly reason?: string
      readonly config: ConductorConfigSnapshotV1
    }
