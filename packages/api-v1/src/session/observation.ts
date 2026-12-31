/**
 * Normalized session observation, pending native request, and three-axis capability DTOs (spec pp.20, 24-25).
 * Tolerant enum readers map unrecognized forward-version values to `'unknown'` (ADR-0004 §4).
 */
import { readEnumOrUnknown, type IsoTimestamp } from '../common/index.js'
import type { NativeSessionState } from './commands.js'
import type { ExecutionRef, ProviderInstanceId, SessionRef, WorkspaceRef } from './ids.js'

/** Exhaustive session lifecycle states (`cold` vs `live` distinguished; spec p.20). */
export const SESSION_LIFECYCLES = ['cold', 'live', 'archived', 'unknown'] as const
/** Union of session lifecycle states. */
export type SessionLifecycle = (typeof SESSION_LIFECYCLES)[number]

/** Exhaustive session ownership modes; only `managed` handles are stopped on dispose (spec p.24). */
export const SESSION_OWNERSHIPS = ['managed', 'adopted', 'observed'] as const
/** Union of session ownership modes. */
export type SessionOwnership = (typeof SESSION_OWNERSHIPS)[number]

/** Exhaustive session activity states (`idle` never implies task success; spec p.20). */
export const SESSION_ACTIVITIES = ['idle', 'running', 'unknown'] as const
/** Union of session activity states. */
export type SessionActivity = (typeof SESSION_ACTIVITIES)[number]

/** Exhaustive provider/session connectivity states. */
export const SESSION_CONNECTIVITIES = ['connected', 'disconnected', 'reconnecting', 'unknown'] as const
/** Union of connectivity states. */
export type SessionConnectivity = (typeof SESSION_CONNECTIVITIES)[number]

/** Exhaustive observation sources; structured native events take priority over hooks/logs. */
export const OBSERVATION_SOURCES = ['native-event', 'snapshot', 'hook', 'log', 'inferred'] as const
/** Union of observation sources. */
export type ObservationSource = (typeof OBSERVATION_SOURCES)[number]

/** Exhaustive confidence levels attached to observations and events. */
export const OBSERVATION_CONFIDENCES = ['authoritative', 'high', 'medium', 'low'] as const
/** Union of observation confidence levels. */
export type ObservationConfidence = (typeof OBSERVATION_CONFIDENCES)[number]

/** Exhaustive native pending request kinds requiring attention. */
export const PENDING_REQUEST_KINDS = ['approval', 'question', 'blocked', 'unknown'] as const
/** Union of pending request kinds. */
export type PendingRequestKind = (typeof PENDING_REQUEST_KINDS)[number]

/** Exhaustive lifecycle statuses of a native pending request. */
export const PENDING_REQUEST_STATUSES = ['pending', 'resolved', 'expired', 'in-doubt'] as const
/** Union of pending request statuses. */
export type PendingRequestStatus = (typeof PENDING_REQUEST_STATUSES)[number]

/** Exhaustive terminal turn outcomes (decoupled from business task completion; spec p.20). */
export const TURN_OUTCOMES = ['completed', 'interrupted', 'failed', 'unknown'] as const
/** Union of terminal turn outcomes. */
export type TurnOutcome = (typeof TURN_OUTCOMES)[number]

/** Volatile native request requiring attention; bound by `actionDigest` + `generation` (spec pp.24-25). */
export interface PendingRequest {
  /** Harness-native request identifier. */
  readonly nativeRequestId: string
  /** Session on which the request was raised. */
  readonly sessionRef: SessionRef
  /** Attention kind (`approval`, `question`, `blocked`, or `unknown`). */
  readonly kind: PendingRequestKind
  /** Current status of the volatile native request. */
  readonly status: PendingRequestStatus
  /** Digest binding the exact native action/arguments to prevent stale approval replay. */
  readonly actionDigest: string
  /** Short human-readable description of what the harness is requesting. */
  readonly summary: string
  /** Provider generation in which this native request was created. */
  readonly generation: number
  /** Timestamp when the request was opened. */
  readonly createdAt: IsoTimestamp
  /** Optional deadline after which the native request expires. */
  readonly expiresAt?: IsoTimestamp
  /** Optional structured harness-specific payload (JSON-serializable, no live handles). */
  readonly detail?: Readonly<Record<string, unknown>>
}

/** Normalized, JSON-serializable observation of a native session; contains no live handles. */
export interface SessionObservation {
  /** Canonical session reference. */
  readonly ref: SessionRef
  /** Cold, live, archived, or unknown lifecycle state. */
  readonly lifecycle: SessionLifecycle
  /** Ownership mode (`managed`, `adopted`, or `observed`). */
  readonly ownership: SessionOwnership
  /** Current execution activity (`idle`, `running`, or `unknown`). */
  readonly activity: SessionActivity
  /** Current transport connectivity state. */
  readonly connectivity: SessionConnectivity
  /** Optional associated workspace reference. */
  readonly workspace?: WorkspaceRef
  /** Optional active execution/turn reference. */
  readonly execution?: ExecutionRef
  /** Native state of `ref`; absent means `created`. `reserved` until the first turn writes the native transcript. */
  readonly nativeState?: NativeSessionState
  /** Currently open volatile native requests on this session. */
  readonly pendingRequests: readonly PendingRequest[]
  /** Optional human-readable session title. */
  readonly title?: string
  /** Timestamp when this observation was captured. */
  readonly observedAt: IsoTimestamp
  /** Provenance of this observation. */
  readonly source: ObservationSource
  /** Confidence level of this observation. */
  readonly confidence: ObservationConfidence
  /** Monotonic provider generation that produced this observation. */
  readonly generation: number
  /** Optional provider event sequence number corresponding to this snapshot. */
  readonly sequence?: number
  /** Optional JSON-serializable adapter metadata. */
  readonly metadata?: Readonly<Record<string, unknown>>
}

/**
 * Standard v1 session capability identifiers. `session.toolAttachment` is advertised by MCP-injecting
 * providers only (ADR-0006 §1). `session.createEmpty` is advertised by providers that pre-allocate native
 * ids and so accept a create without `initialPrompt`; the session service rejects such a create with
 * `UNSUPPORTED` at the capability check, before any ledger reservation (ADR-0007 §7 step 3).
 */
export const SESSION_CAPABILITIES = [
  'session.discover',
  'session.create',
  'session.resume',
  'session.send',
  'session.steer',
  'session.interrupt',
  'session.detach',
  'session.adopt',
  'session.history',
  'request.approval',
  'request.question',
  'request.replay',
  'session.toolAttachment',
  'session.createEmpty',
] as const

/** Known v1 capability name or forward-compatible custom capability identifier. */
export type SessionCapability = (typeof SESSION_CAPABILITIES)[number] | (string & {})

/** Three-axis capability state distinguishing static support, live availability, and authorization (spec p.20). */
export interface CapabilityState {
  /** True if the harness and adapter implement this capability at all. */
  readonly supported: boolean
  /** True if usable right now given current connectivity and lifecycle state. */
  readonly available: boolean
  /** True if permitted under current ownership and authorization policy. */
  readonly authorized: boolean
  /** Optional human-readable explanation when any axis is false. */
  readonly reason?: string
}

/** Capability matrix reported by a provider or for a specific session. */
export interface CapabilitySet {
  /** Provider instance reporting these capabilities. */
  readonly providerInstanceId: ProviderInstanceId
  /** Present when capabilities are scoped to a specific session. */
  readonly sessionRef?: SessionRef
  /** Map from capability name to its three-axis state. */
  readonly capabilities: Readonly<Record<string, CapabilityState>>
  /** Timestamp when capabilities were evaluated. */
  readonly observedAt: IsoTimestamp
}

/** Tolerantly reads a `SessionLifecycle`, mapping unrecognized values to `'unknown'`. */
export function parseSessionLifecycle(value: unknown): SessionLifecycle {
  return readEnumOrUnknown(value, SESSION_LIFECYCLES)
}

/** Tolerantly reads a `SessionActivity`, mapping unrecognized values to `'unknown'`. */
export function parseSessionActivity(value: unknown): SessionActivity {
  return readEnumOrUnknown(value, SESSION_ACTIVITIES)
}

/** Tolerantly reads a `SessionConnectivity`, mapping unrecognized values to `'unknown'`. */
export function parseSessionConnectivity(value: unknown): SessionConnectivity {
  return readEnumOrUnknown(value, SESSION_CONNECTIVITIES)
}

/** Tolerantly reads a `PendingRequestKind`, mapping unrecognized values to `'unknown'`. */
export function parsePendingRequestKind(value: unknown): PendingRequestKind {
  return readEnumOrUnknown(value, PENDING_REQUEST_KINDS)
}
