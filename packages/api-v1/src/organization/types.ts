/**
 * Public v1 IDs, enums, authority decision, and report-resolution contracts for
 * `@conductable/api-v1/organization` (spec pp.17-19, 30-31; ADR-0007).
 *
 * Pure types and constants only — no implementation logic.
 */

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

/**
 * Opaque reference to an external endpoint (provider instance + account + channel/session).
 * Channel endpoints (`telegram:`, `discord:`, `feishu:`) MUST use the canonical 3-segment user
 * identity format `<platform>:<botOrAppId>:<verifiedPlatformUserId>` (positive decimal user ID for
 * Telegram/Discord; app-scoped `ou_*` open_id for Feishu/Lark; never group, chat, channel, or
 * guild IDs; spec pp.18, 29, ADR-0013 §§1, 4, A.3, A.6).
 */
export type EndpointRef = string

/** Optional workspace path or URI associated with a scope (resource association only). */
export type WorkspaceRef = string

/** Kind of organization participant (spec p.18). */
export type ParticipantKind = 'agent' | 'human' | 'service'

/** Lifecycle status of an endpoint binding. */
export type BindingStatus = 'active' | 'revoked' | 'replaced'

/** Typed organizational relation kinds; management and reporting stay distinct (spec pp.18-19). */
export type RelationKind = 'memberOf' | 'manages' | 'reportsRoute' | 'grant'

/** Authorization effect for a grant; explicit deny always takes precedence over allow (spec p.19). */
export type GrantEffect = 'allow' | 'deny'

/** Discriminated target for `revoke` command. */
export type RevokeTargetV1 =
  | { readonly kind: 'binding'; readonly bindingId: BindingId }
  | { readonly kind: 'grant'; readonly grantId: GrantId }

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

/** Decision returned by an authority policy; `undefined` defers to default-deny. */
export interface PolicyDecisionV1 {
  readonly effect: GrantEffect
  readonly reason: string
}
