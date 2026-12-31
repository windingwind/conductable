/**
 * Public v1 DTOs, commands, queries, and SPIs for `@conductable/api-v1/organization`.
 *
 * Defines stable participant identities, hierarchical scopes, binding epochs, typed
 * relations, default-deny grants, deterministic report routing, and audit records
 * (spec pp.17-19, 30-31). Pure types and constants only — no implementation logic.
 * Ids and enums here are current; the deprecated caller-bearing and epoch-millisecond types are
 * replaced by `records.ts`, `requests.ts` and `client.ts` (ADR-0007).
 */
import type { Disposer } from '../common/index.js'

/** Stable organization participant identifier, independent of sessions or chat accounts. */
export type ParticipantId = string

/** Stable organizational unit / scope identifier. */
export type ScopeId = string

/** Stable endpoint binding identifier. */
export type BindingId = string

/** Stable typed relation identifier. */
export type RelationId = string

/** Stable capability grant identifier. */
export type GrantId = string

/** Stable registered authority policy identifier. */
export type PolicyId = string

/** Stable audit record identifier. */
export type AuditId = string

/** Opaque reference to an external endpoint (provider instance + account + channel/session). */
export type EndpointRef = string

/** Optional workspace path or URI associated with a scope (resource association only). */
export type WorkspaceRef = string

/** Kind of organization participant (spec p.18). */
export type ParticipantKind = 'agent' | 'human' | 'service'

/** @deprecated removed before the M2 Integration Candidate; use `ParticipantRecordV1`. */
export interface ParticipantV1 {
  readonly id: ParticipantId
  readonly kind: ParticipantKind
  readonly name: string
  readonly rev: number
  readonly createdAt: number
  readonly updatedAt: number
}

/** @deprecated removed before the M2 Integration Candidate; use `ScopeRecordV1`. */
export interface ScopeV1 {
  readonly id: ScopeId
  readonly name: string
  readonly parentUnitId?: ScopeId
  readonly workspaceRef?: WorkspaceRef
  readonly rev: number
  readonly createdAt: number
  readonly updatedAt: number
}

/** Lifecycle status of an endpoint binding. */
export type BindingStatus = 'active' | 'revoked' | 'replaced'

/** @deprecated removed before the M2 Integration Candidate; use `BindingRecordV1`. */
export interface EndpointBindingV1 {
  readonly id: BindingId
  readonly participantId: ParticipantId
  readonly endpointRef: EndpointRef
  readonly primary: boolean
  readonly epoch: number
  readonly status: BindingStatus
  readonly createdAt: number
  readonly revokedAt?: number
}

/** Typed organizational relation kinds; management and reporting stay distinct (spec pp.18-19). */
export type RelationKind = 'memberOf' | 'manages' | 'reportsRoute' | 'grant'

/** @deprecated removed before the M2 Integration Candidate; use `RelationRecordV1`. */
export interface RelationV1 {
  readonly id: RelationId
  readonly from: ParticipantId
  readonly kind: RelationKind
  readonly to: ParticipantId
  readonly scopeId: ScopeId
  readonly rev: number
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly createdAt: number
}

/** Authorization effect for a grant; explicit deny always takes precedence over allow (spec p.19). */
export type GrantEffect = 'allow' | 'deny'

/** @deprecated removed before the M2 Integration Candidate; use `GrantRecordV1`. */
export interface GrantV1 {
  readonly id: GrantId
  readonly principalId: ParticipantId
  readonly capability: string
  readonly scopeId: ScopeId
  readonly resourceRef?: string
  readonly effect: GrantEffect
  readonly expiresAt?: number
  readonly grantedBy: ParticipantId
  readonly rev: number
  readonly createdAt: number
}

/** @deprecated removed before the M2 Integration Candidate; use `AuditEntryV1`. */
export interface AuditRecordV1 {
  readonly id: AuditId
  readonly timestamp: number
  readonly callerId: ParticipantId
  readonly callerEpoch: number
  readonly action: string
  readonly scopeId: ScopeId
  readonly resourceRef?: string
  readonly decision: 'allow' | 'deny'
  readonly reason: string
  readonly matchedRuleId?: string
}

/** @deprecated removed before the M2 Integration Candidate; use a bound client from `AccessServiceV1.authenticate` (ADR-0007 §2). */
export interface CallerBindingV1 {
  readonly participantId: ParticipantId
  readonly endpointRef: EndpointRef
  readonly epoch: number
}

/** @deprecated removed before the M2 Integration Candidate; use `OrganizationEditV1`. */
export type OrganizationChangeV1 =
  | {
      readonly kind: 'createParticipant'
      readonly ref?: string
      readonly id?: ParticipantId
      readonly participantKind: ParticipantKind
      readonly name: string
    }
  | {
      readonly kind: 'updateParticipant'
      readonly id: ParticipantId
      readonly name: string
      readonly expectedRevision: number
    }
  | {
      readonly kind: 'createScope'
      readonly ref?: string
      readonly id?: ScopeId
      readonly name: string
      readonly parentUnitId?: ScopeId
      readonly workspaceRef?: WorkspaceRef
    }
  | {
      readonly kind: 'addMember'
      readonly memberId: ParticipantId
      readonly scopeId: ScopeId
    }
  | {
      readonly kind: 'removeMember'
      readonly memberId: ParticipantId
      readonly scopeId: ScopeId
    }
  | {
      readonly kind: 'setManager'
      readonly memberId: ParticipantId
      readonly managerId: ParticipantId
      readonly scopeId: ScopeId
      readonly expectedRevision?: number
    }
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
      readonly expiresAt?: number
    }
  | {
      readonly kind: 'revokeGrant'
      readonly grantId: GrantId
    }

/** @deprecated removed before the M2 Integration Candidate; use `CommitInputV1`. */
export interface OrganizationCommitRequestV1 {
  readonly requestId: string
  readonly caller: CallerBindingV1
  readonly expectedRevision?: number
  readonly changes: readonly OrganizationChangeV1[]
}

/** @deprecated removed before the M2 Integration Candidate; use `CommitReceiptV1`. */
export interface OrganizationCommitReceiptV1 {
  readonly requestId: string
  readonly organizationRevision: number
  readonly createdIds: Readonly<Record<string, string>>
  readonly appliedCount: number
  readonly deduplicated: boolean
}

/** @deprecated removed before the M2 Integration Candidate; use `BindEndpointInputV1`. */
export interface BindEndpointRequestV1 {
  readonly requestId: string
  readonly caller: CallerBindingV1
  readonly participantId: ParticipantId
  readonly endpointRef: EndpointRef
  readonly primary?: boolean
  readonly replaceActiveExecution?: boolean
}

/** Discriminated target for `revoke` command. */
export type RevokeTargetV1 =
  | { readonly kind: 'binding'; readonly bindingId: BindingId }
  | { readonly kind: 'grant'; readonly grantId: GrantId }

/** @deprecated removed before the M2 Integration Candidate; use `RevokeInputV1`. */
export interface RevokeRequestV1 {
  readonly requestId: string
  readonly caller: CallerBindingV1
  readonly target: RevokeTargetV1
}

/** @deprecated removed before the M2 Integration Candidate; use `RevocationReceiptV1`. */
export interface RevokeReceiptV1 {
  readonly requestId: string
  readonly revoked: boolean
  readonly deduplicated: boolean
}

/** @deprecated removed before the M2 Integration Candidate; use `AuthorityQueryV1`. */
export interface ExplainAuthorityQueryV1 {
  readonly caller: CallerBindingV1
  readonly action: string
  readonly scopeId: ScopeId
  readonly resourceRef?: string
  readonly targetParticipantId?: ParticipantId
  readonly now?: number
}

/** Structured authorization decision with audit provenance (spec pp.17, 19). */
export interface AuthorityDecisionV1 {
  readonly allowed: boolean
  readonly reason: string
  readonly matchedGrantId?: GrantId
  readonly matchedPolicyId?: PolicyId
  readonly deniedByExplicitDeny: boolean
  readonly auditId: AuditId
}

/** Input for deterministic report-recipient resolution (spec p.19). */
export interface ResolveReportRecipientsQueryV1 {
  readonly scopeId: ScopeId
  readonly subjectParticipantId: ParticipantId
  readonly eventCategory?: string
  readonly taskRequesterId?: ParticipantId
  readonly taskExplicitRecipients?: readonly ParticipantId[]
}

/** Result of deterministic report-recipient resolution (spec p.19). */
export interface ReportResolutionResultV1 {
  readonly recipients: readonly ParticipantId[]
  readonly deadLetter: boolean
  readonly reason: string
}

/** @deprecated removed before the M2 Integration Candidate; use `AuthorityPolicyInputV1`. */
export interface AuthorityEvaluationInputV1 {
  readonly caller: CallerBindingV1
  readonly action: string
  readonly scopeId: ScopeId
  readonly resourceRef?: string
  readonly targetParticipantId?: ParticipantId
  readonly isManagerOfTarget: boolean
  readonly now: number
}

/** Decision returned by an authority policy; `undefined` defers to default-deny. */
export interface PolicyDecisionV1 {
  readonly effect: GrantEffect
  readonly reason: string
}

/** @deprecated removed before the M2 Integration Candidate; use `AuthorityPolicyV1`. */
export interface OrganizationPolicyV1 {
  readonly id: PolicyId
  readonly name: string
  evaluate(input: AuthorityEvaluationInputV1): PolicyDecisionV1 | undefined
}

/** @deprecated removed before the M2 Integration Candidate; use `ParticipantPageQueryV1`. */
export interface ParticipantsQueryV1 {
  readonly kind?: ParticipantKind
  readonly scopeId?: ScopeId
}

/** @deprecated removed before the M2 Integration Candidate; use `RelationPageQueryV1`. */
export interface RelationsQueryV1 {
  readonly scopeId?: ScopeId
  readonly kind?: RelationKind
  readonly from?: ParticipantId
  readonly to?: ParticipantId
}

/** @deprecated removed before the M2 Integration Candidate; use `BindingPageQueryV1`. */
export interface BindingsQueryV1 {
  readonly participantId?: ParticipantId
  readonly endpointRef?: EndpointRef
  readonly status?: BindingStatus
}

/** @deprecated removed before the M2 Integration Candidate; use `GrantPageQueryV1`. */
export interface GrantsQueryV1 {
  readonly principalId?: ParticipantId
  readonly scopeId?: ScopeId
  readonly includeExpired?: boolean
  readonly now?: number
}

/** @deprecated removed before the M2 Integration Candidate; use `AuditPageQueryV1`. */
export interface AuditQueryV1 {
  readonly callerId?: ParticipantId
  readonly scopeId?: ScopeId
  readonly limit?: number
}

/** @deprecated removed before the M2 Integration Candidate; use `OrganizationChangeEventV1`. */
export type OrganizationEventV1 =
  | { readonly kind: 'committed'; readonly organizationRevision: number; readonly requestId: string }
  | { readonly kind: 'endpointBound'; readonly binding: EndpointBindingV1 }
  | { readonly kind: 'revoked'; readonly target: RevokeTargetV1 }

/** @deprecated removed before the M2 Integration Candidate; use `OrganizationRegistryV1` (registrations) and `BoundClientV1.organization` (operations). */
export interface OrganizationServiceV1 {
  query(name: 'participants', params?: ParticipantsQueryV1): Promise<readonly ParticipantV1[]>
  query(name: 'scopes'): Promise<readonly ScopeV1[]>
  query(name: 'relations', params?: RelationsQueryV1): Promise<readonly RelationV1[]>
  query(name: 'bindings', params?: BindingsQueryV1): Promise<readonly EndpointBindingV1[]>
  query(name: 'grants', params?: GrantsQueryV1): Promise<readonly GrantV1[]>
  query(name: 'audit', params?: AuditQueryV1): Promise<readonly AuditRecordV1[]>
  query(name: 'explainAuthority', params: ExplainAuthorityQueryV1): Promise<AuthorityDecisionV1>
  query(name: 'resolveReportRecipients', params: ResolveReportRecipientsQueryV1): Promise<ReportResolutionResultV1>
  query(name: 'verifyCallerBinding', params: CallerBindingV1): Promise<boolean>

  command(name: 'commit', params: OrganizationCommitRequestV1): Promise<OrganizationCommitReceiptV1>
  command(name: 'bindEndpoint', params: BindEndpointRequestV1): Promise<EndpointBindingV1>
  command(name: 'revoke', params: RevokeRequestV1): Promise<RevokeReceiptV1>

  register(kind: 'policy', policy: OrganizationPolicyV1): Disposer
  subscribe(listener: (event: OrganizationEventV1) => void): Disposer
}
