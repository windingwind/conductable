/**
 * Organization read models and events with ISO-8601 time (ADR-0007 §10). Identity fields here are
 * recorded facts (who holds a binding, who granted what), never request input (ADR-0007 §1).
 */
import type { IsoTimestamp, RequestId } from '../common/index.js'
import type {
  AuditId,
  BindingId,
  BindingStatus,
  EndpointRef,
  GrantEffect,
  GrantId,
  ParticipantId,
  ParticipantKind,
  RelationId,
  RelationKind,
  RevokeTargetV1,
  ScopeId,
  WorkspaceRef,
} from './types.js'

/** Stable identity record of an organization participant (spec p.18). */
export interface ParticipantRecordV1 {
  /** Participant id. */
  readonly id: ParticipantId
  /** Agent, human or service. */
  readonly kind: ParticipantKind
  /** Display name. */
  readonly name: string
  /** Monotonic entity revision. */
  readonly rev: number
  /** Creation time. */
  readonly createdAt: IsoTimestamp
  /** Last update time. */
  readonly updatedAt: IsoTimestamp
}

/** Organizational unit and authorization scope (spec p.18). */
export interface ScopeRecordV1 {
  /** Scope id. */
  readonly id: ScopeId
  /** Display name. */
  readonly name: string
  /** Parent unit; absent for a root scope. */
  readonly parentUnitId?: ScopeId
  /** Associated workspace (resource association only). */
  readonly workspaceRef?: WorkspaceRef
  /** Monotonic entity revision. */
  readonly rev: number
  /** Creation time. */
  readonly createdAt: IsoTimestamp
  /** Last update time. */
  readonly updatedAt: IsoTimestamp
}

/** Binding of a participant to an endpoint; an execution endpoint has at most one active binding (ADR-0007 §6). */
export interface BindingRecordV1 {
  /** Binding id. */
  readonly id: BindingId
  /** Bound participant. */
  readonly participantId: ParticipantId
  /** Bound endpoint. */
  readonly endpointRef: EndpointRef
  /** True for the participant's primary endpoint. */
  readonly primary: boolean
  /** Binding epoch; replacing a binding increments it. */
  readonly epoch: number
  /** Lifecycle status. */
  readonly status: BindingStatus
  /** Creation time. */
  readonly createdAt: IsoTimestamp
  /** Revocation or replacement time. */
  readonly revokedAt?: IsoTimestamp
}

/** Typed directed relation within a scope; management, reporting and grants stay independent (spec pp.18-19). */
export interface RelationRecordV1 {
  /** Relation id. */
  readonly id: RelationId
  /** Source participant. */
  readonly from: ParticipantId
  /** Relation kind. */
  readonly kind: RelationKind
  /** Target participant. */
  readonly to: ParticipantId
  /** Scope of the relation. */
  readonly scopeId: ScopeId
  /** Monotonic entity revision. */
  readonly rev: number
  /** JSON-serializable relation metadata (e.g. report route category and priority). */
  readonly metadata?: Readonly<Record<string, unknown>>
  /** Creation time. */
  readonly createdAt: IsoTimestamp
}

/** Scoped capability grant; explicit deny wins over allow (spec p.19). */
export interface GrantRecordV1 {
  /** Grant id. */
  readonly id: GrantId
  /** Participant receiving the capability. */
  readonly principalId: ParticipantId
  /** Capability name. */
  readonly capability: string
  /** Scope of the grant. */
  readonly scopeId: ScopeId
  /** Optional resource restriction. */
  readonly resourceRef?: string
  /** Allow or deny. */
  readonly effect: GrantEffect
  /** Expiry; the grant is inactive afterwards. */
  readonly expiresAt?: IsoTimestamp
  /** Participant whose authority issued the grant; a delegation never exceeds it (ADR-0007 §6). */
  readonly grantedBy: ParticipantId
  /** Monotonic entity revision. */
  readonly rev: number
  /** Creation time. */
  readonly createdAt: IsoTimestamp
}

/** Audit entry for an authorization decision or organization mutation (spec p.19). */
export interface AuditEntryV1 {
  /** Audit id. */
  readonly id: AuditId
  /** Decision time. */
  readonly at: IsoTimestamp
  /** Acting participant; absent for the local owner without a designated participant. */
  readonly actorId?: ParticipantId
  /** Action evaluated. */
  readonly action: string
  /** Scope evaluated. */
  readonly scopeId: ScopeId
  /** Resource evaluated. */
  readonly resourceRef?: string
  /** Outcome. */
  readonly decision: 'allow' | 'deny'
  /** Safe explanation (no payload data). */
  readonly reason: string
  /** Grant or policy rule that decided, when any. */
  readonly matchedRuleId?: string
}

/** Post-commit organization event; `sequence` is the organization revision, strictly increasing. */
export type OrganizationChangeEventV1 =
  | {
      /** A change set committed. */
      readonly kind: 'committed'
      /** Organization revision after the commit. */
      readonly sequence: number
      /** Commit time. */
      readonly occurredAt: IsoTimestamp
      /** Idempotency key of the committing command. */
      readonly requestId: RequestId
    }
  | {
      /** An endpoint binding became active. */
      readonly kind: 'endpointBound'
      /** Organization revision after the bind. */
      readonly sequence: number
      /** Bind time. */
      readonly occurredAt: IsoTimestamp
      /** The new binding. */
      readonly binding: BindingRecordV1
    }
  | {
      /** A binding or grant was revoked. */
      readonly kind: 'revoked'
      /** Organization revision after the revocation. */
      readonly sequence: number
      /** Revocation time. */
      readonly occurredAt: IsoTimestamp
      /** Revoked target. */
      readonly target: RevokeTargetV1
    }
