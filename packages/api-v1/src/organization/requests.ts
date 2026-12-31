/**
 * Organization commands and queries of the bound view (ADR-0007 §2, §6). No request names a caller:
 * the bound principal is the actor, and every affected resource and scope is authorized for it.
 * Commands carry a `RequestId` for the organization's own transactional idempotency (ADR-0007 §7).
 */
import type { IsoTimestamp, PageQueryV1, RequestId } from '../common/index.js'
import type { BindingId, BindingStatus, EndpointRef, GrantEffect, GrantId, ParticipantId, ParticipantKind, RelationKind, RevokeTargetV1, ScopeId, WorkspaceRef } from './types.js'

/** Typed edit inside an atomic change set (spec p.17); identical to the previous edit set except ISO `expiresAt`. */
export type OrganizationEditV1 =
  | { readonly kind: 'createParticipant'; readonly ref?: string; readonly id?: ParticipantId; readonly participantKind: ParticipantKind; readonly name: string }
  | { readonly kind: 'updateParticipant'; readonly id: ParticipantId; readonly name: string; readonly expectedRevision: number }
  | { readonly kind: 'createScope'; readonly ref?: string; readonly id?: ScopeId; readonly name: string; readonly parentUnitId?: ScopeId; readonly workspaceRef?: WorkspaceRef }
  | { readonly kind: 'addMember'; readonly memberId: ParticipantId; readonly scopeId: ScopeId }
  | { readonly kind: 'removeMember'; readonly memberId: ParticipantId; readonly scopeId: ScopeId }
  | { readonly kind: 'setManager'; readonly memberId: ParticipantId; readonly managerId: ParticipantId; readonly scopeId: ScopeId; readonly expectedRevision?: number }
  | {
      readonly kind: 'addReportRoute'
      readonly from: ParticipantId
      readonly to: ParticipantId
      readonly scopeId: ScopeId
      readonly eventCategory?: string
      readonly priority?: number
      readonly mandatoryHumanReview?: boolean
    }
  | {
      readonly kind: 'grantCapability'
      readonly id?: GrantId
      readonly principalId: ParticipantId
      readonly capability: string
      readonly scopeId: ScopeId
      readonly resourceRef?: string
      readonly effect?: GrantEffect
      readonly expiresAt?: IsoTimestamp
    }
  | { readonly kind: 'revokeGrant'; readonly grantId: GrantId }

/** Input of `commit`: an atomic change set authorized edit by edit (ADR-0007 §6). */
export interface CommitInputV1 {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** Optional optimistic precondition on the organization revision. */
  readonly expectedRevision?: number
  /** Edits applied atomically. */
  readonly changes: readonly OrganizationEditV1[]
}

/** Receipt of `commit`. */
export interface CommitReceiptV1 {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** Organization revision after the commit. */
  readonly organizationRevision: number
  /** Ids created for edits that carried a `ref`. */
  readonly createdIds: Readonly<Record<string, string>>
  /** Number of edits applied. */
  readonly appliedCount: number
  /** True when an identical earlier request answered this call. */
  readonly replayed: boolean
}

/**
 * Input of `bindEndpoint`. Requires authority over `participantId` and over the endpoint; an execution
 * endpoint is bound by the ingress that controls it, never by naming it alone (ADR-0007 §6, B1).
 */
export interface BindEndpointInputV1 {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** Participant to bind. */
  readonly participantId: ParticipantId
  /** Endpoint to bind. */
  readonly endpointRef: EndpointRef
  /** Marks the participant's primary endpoint. */
  readonly primary?: boolean
  /** Replaces an existing active execution binding (increments its epoch) instead of failing with `CONFLICT`. */
  readonly replaceActiveExecution?: boolean
}

/** Receipt of `bindEndpoint`. */
export interface BindEndpointReceiptV1 {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** Id of the active binding. */
  readonly bindingId: BindingId
  /** Epoch of the active binding. */
  readonly epoch: number
  /** True when an identical earlier request answered this call. */
  readonly replayed: boolean
}

/** Input of `revoke`. */
export interface RevokeInputV1 {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** Binding or grant to revoke. */
  readonly target: RevokeTargetV1
}

/** Receipt of `revoke`; revoking a binding invalidates clients and subscriptions bound through it (ADR-0007 §5). */
export interface RevocationReceiptV1 {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** False when the target was already inactive. */
  readonly revoked: boolean
  /** True when an identical earlier request answered this call. */
  readonly replayed: boolean
}

/** Paged participant query. */
export interface ParticipantPageQueryV1 extends PageQueryV1 {
  /** Kind filter. */
  readonly kind?: ParticipantKind
  /** Scope membership filter. */
  readonly scopeId?: ScopeId
}

/** Paged relation query. */
export interface RelationPageQueryV1 extends PageQueryV1 {
  /** Scope filter. */
  readonly scopeId?: ScopeId
  /** Kind filter. */
  readonly kind?: RelationKind
  /** Source filter. */
  readonly from?: ParticipantId
  /** Target filter. */
  readonly to?: ParticipantId
}

/** Paged binding query; returns only bindings the principal may read. */
export interface BindingPageQueryV1 extends PageQueryV1 {
  /** Participant filter. */
  readonly participantId?: ParticipantId
  /** Endpoint filter. */
  readonly endpointRef?: EndpointRef
  /** Status filter. */
  readonly status?: BindingStatus
}

/** Paged grant query. */
export interface GrantPageQueryV1 extends PageQueryV1 {
  /** Grantee filter. */
  readonly principalId?: ParticipantId
  /** Scope filter. */
  readonly scopeId?: ScopeId
  /** Includes expired grants when true. */
  readonly includeExpired?: boolean
}

/** Paged audit query. */
export interface AuditPageQueryV1 extends PageQueryV1 {
  /** Actor filter. */
  readonly actorId?: ParticipantId
  /** Scope filter. */
  readonly scopeId?: ScopeId
}

/** Explains whether the bound principal may perform an action. */
export interface AuthorityQueryV1 {
  /** Action name. */
  readonly action: string
  /** Scope evaluated. */
  readonly scopeId: ScopeId
  /** Resource evaluated. */
  readonly resourceRef?: string
  /** Target participant, when relevant. */
  readonly targetParticipantId?: ParticipantId
}
