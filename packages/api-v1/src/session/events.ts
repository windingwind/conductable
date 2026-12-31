/**
 * Sequenced, generation-fenced runtime events emitted by providers and SessionServiceV1 (spec pp.20, 24-25).
 * Reducers drop stale generations and duplicates, and trigger snapshot resync on sequence gaps.
 */
import type { ConductableErrorV1, IsoTimestamp, RequestId } from '../common/index.js'
import type { SessionReservationRef } from './commands.js'
import type { ExecutionRef, ProviderInstanceId, SessionRef } from './ids.js'
import type {
  ObservationConfidence,
  ObservationSource,
  PendingRequest,
  PendingRequestStatus,
  SessionConnectivity,
  SessionObservation,
  TurnOutcome,
} from './observation.js'

/** Common envelope shared by every `RuntimeEventV1` variant. */
export interface RuntimeEventBaseV1 {
  /** Provider instance that emitted this event. */
  readonly providerInstanceId: ProviderInstanceId
  /** Monotonic provider generation fencing stale callbacks after reload. */
  readonly generation: number
  /** Strictly increasing sequence number within `generation`; gaps trigger resync. */
  readonly sequence: number
  /** Timestamp when the event occurred. */
  readonly occurredAt: IsoTimestamp
  /** Provenance of this event. */
  readonly source: ObservationSource
  /** Confidence level of this event. */
  readonly confidence: ObservationConfidence
  /** Optional session reference associated with this event. */
  readonly sessionRef?: SessionRef
}

/** Discriminated union of all v1 runtime events. */
export type RuntimeEventV1 =
  | (RuntimeEventBaseV1 & {
      /** Full or updated normalized observation of a session. */
      readonly kind: 'session.observed'
      /** Observed session state. */
      readonly observation: SessionObservation
    })
  | (RuntimeEventBaseV1 & {
      /** Indicates a session is no longer present in the provider's view. */
      readonly kind: 'session.removed'
      /** Reference to the removed session. */
      readonly sessionRef: SessionRef
      /** Optional reason for removal. */
      readonly reason?: string
    })
  | (RuntimeEventBaseV1 & {
      /** A pending create reservation obtained its native session id (M13). */
      readonly kind: 'session.reservationResolved'
      /** Reservation reference returned by the pending create. */
      readonly reservationRef: SessionReservationRef
      /** The native session now backing the reservation. */
      readonly sessionRef: SessionRef
    })
  | (RuntimeEventBaseV1 & {
      /** Terminal settlement of a previously accepted command (`accepted` != done). */
      readonly kind: 'command.settled'
      /** Idempotency key of the settled command. */
      readonly requestId: RequestId
      /** Terminal outcome (`completed`, `failed`, or `in-doubt`). */
      readonly outcome: 'completed' | 'failed' | 'in-doubt'
      /** Optional execution reference produced by the command. */
      readonly execution?: ExecutionRef
      /** Structured error when `outcome` is `failed` or `in-doubt`. */
      readonly error?: ConductableErrorV1
      /** Optional JSON-serializable settlement details. */
      readonly detail?: Readonly<Record<string, unknown>>
    })
  | (RuntimeEventBaseV1 & {
      /** Terminal completion of a harness execution turn. */
      readonly kind: 'turn.completed'
      /** Session whose turn completed. */
      readonly sessionRef: SessionRef
      /** Execution/turn reference. */
      readonly execution: ExecutionRef
      /** Terminal turn outcome. */
      readonly outcome: TurnOutcome
      /** Optional structured error when `outcome` is `failed`. */
      readonly error?: ConductableErrorV1
    })
  | (RuntimeEventBaseV1 & {
      /** A new volatile native request (approval/question/blocked) opened. */
      readonly kind: 'request.opened'
      /** Opened pending request payload. */
      readonly request: PendingRequest
    })
  | (RuntimeEventBaseV1 & {
      /** An existing volatile native request updated its metadata or expiry. */
      readonly kind: 'request.updated'
      /** Updated pending request payload. */
      readonly request: PendingRequest
    })
  | (RuntimeEventBaseV1 & {
      /** A volatile native request reached a terminal status. */
      readonly kind: 'request.closed'
      /** Session owning the request. */
      readonly sessionRef: SessionRef
      /** Harness-native request identifier. */
      readonly nativeRequestId: string
      /** Terminal status (`resolved`, `expired`, or `in-doubt`). */
      readonly status: Exclude<PendingRequestStatus, 'pending'>
      /** Generation in which the closed request was originally created. */
      readonly requestGeneration: number
    })
  | (RuntimeEventBaseV1 & {
      /** Provider-level transport connectivity transition. */
      readonly kind: 'provider.connectivity'
      /** New connectivity state. */
      readonly connectivity: SessionConnectivity
      /** Optional reason for the transition. */
      readonly reason?: string
    })
  | (RuntimeEventBaseV1 & {
      /** Signals that events may have been missed and consumers should snapshot-reconcile. */
      readonly kind: 'provider.resyncRequired'
      /** Reason resync is required. */
      readonly reason: string
    })

/** Discriminant literal union of all `RuntimeEventV1` kinds. */
export type RuntimeEventKind = RuntimeEventV1['kind']
