/**
 * Declarative organization template DTOs, preview/diff/conflict contracts, and
 * strict browser-safe validator for `@conductable/api-v1/organization`
 * (ADR-0015; R06, R07, E06; spec pp.25, 36).
 *
 * Templates are pure declarative JSON (no credentials, no scripts, no endpoint bindings).
 * Browser-safe: zero Node imports.
 */
import {
  conductableError,
  type Brand,
  type IsoTimestamp,
  type RequestId,
} from '../common/index.js'
import type { OrganizationEditV1 } from './requests.js'
import type { GrantEffect, ParticipantId, ParticipantKind, PolicyId, ScopeId, WorkspaceRef } from './types.js'

/** Stable identifier of an organization template (e.g. `personal-default`, `team-two-level-conductor`). */
export type TemplateId = Brand<string, 'TemplateId'>

/** Built-in personal default template ID (R06, E06; ADR-0015 §2). */
export const PERSONAL_DEFAULT_TEMPLATE_ID = 'personal-default' as TemplateId

/** Built-in two-level conductor team template ID (R07, E06; ADR-0015 §2). */
export const TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID = 'team-two-level-conductor' as TemplateId

/** Exact set of R1 built-in template IDs (ADR-0015 §2). */
export const BUILTIN_TEMPLATE_IDS = [
  PERSONAL_DEFAULT_TEMPLATE_ID,
  TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
] as const

const TEMPLATE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/

/** Keys forbidden anywhere inside a declarative `OrganizationTemplateV1` (no credentials, scripts, or endpoint bindings). */
export const FORBIDDEN_TEMPLATE_KEYS: ReadonlySet<string> = new Set([
  'token',
  'secret',
  'password',
  'apiKey',
  'credential',
  'privateKey',
  'script',
  'code',
  'eval',
  'command',
  'hook',
  'env',
  'endpointRef',
  'caller',
  'actor',
  'grantedBy',
])

/** Validates and brands a lowercase template identifier (`[a-z0-9][a-z0-9._-]{0,63}`). */
export function asTemplateId(raw: string): TemplateId {
  if (typeof raw !== 'string' || !TEMPLATE_ID_RE.test(raw)) {
    throw conductableError('INVALID', `invalid templateId: ${String(raw)}`)
  }
  return raw as TemplateId
}

/** Optional non-secret runtime defaults attached to a template role. */
export interface TemplateRuntimeDefaultsV1 {
  /** Advisory preferred provider instance ID (resolved at preview; never creates credentials). */
  readonly providerInstanceId?: string
  /** Optional resource workspace reference. */
  readonly workspaceRef?: WorkspaceRef
}

/** Declarative scope/unit entry inside an organization template. */
export interface TemplateScopeV1 {
  /** Stable scope identifier. */
  readonly scopeId: ScopeId
  /** Human-readable scope name. */
  readonly name: string
  /** Optional parent scope identifier (must be acyclic). */
  readonly parentUnitId?: ScopeId
  /** Optional resource workspace reference. */
  readonly workspaceRef?: WorkspaceRef
}

/** Declarative participant role slot inside an organization template. */
export interface TemplateRoleV1 {
  /** Symbolic role key referenced by memberships, management edges, report routes, and grants. */
  readonly roleKey: string
  /** Required participant kind (`agent`, `human`, or `service`). */
  readonly participantKind: ParticipantKind
  /** Default display name when creating a new participant for this role. */
  readonly displayName: string
  /** Optional deterministic participant ID when no explicit `participantBindings` override is supplied. */
  readonly defaultParticipantId?: ParticipantId
  /** Optional non-secret runtime defaults. */
  readonly runtimeDefaults?: TemplateRuntimeDefaultsV1
}

/** Declarative scope membership edge inside a template. */
export interface TemplateMembershipV1 {
  readonly roleKey: string
  readonly scopeId: ScopeId
}

/** Declarative management edge inside a template (must be acyclic per scope). */
export interface TemplateManagementEdgeV1 {
  readonly memberRoleKey: string
  readonly managerRoleKey: string
  readonly scopeId: ScopeId
}

/** Declarative report route inside a template (independent of management edges). */
export interface TemplateReportRouteV1 {
  readonly fromRoleKey: string
  readonly toRoleKey: string
  readonly scopeId: ScopeId
  readonly eventCategory?: string
  readonly priority?: number
  readonly mandatoryHumanReview?: boolean
}

/** Declarative scoped capability grant inside a template. */
export interface TemplateGrantV1 {
  readonly roleKey: string
  readonly capability: string
  readonly scopeId: ScopeId
  readonly resourceRef?: string
  readonly effect?: GrantEffect
  readonly expiresAt?: IsoTimestamp
}

/** Declarative policy ID references checked at preview (IDs only; no policy code). */
export interface TemplatePolicyRefsV1 {
  readonly authorityPolicyIds?: readonly PolicyId[]
  readonly escalationPolicyId?: string
  readonly wakeupPolicyId?: string
  readonly endpointPolicyId?: string
}

/** Pure declarative organization template document (ADR-0015 §1). */
export interface OrganizationTemplateV1 {
  readonly id: TemplateId
  /** Monotonic positive integer template revision. */
  readonly revision: number
  readonly name: string
  readonly description: string
  readonly scopes: readonly TemplateScopeV1[]
  readonly roles: readonly TemplateRoleV1[]
  readonly memberships: readonly TemplateMembershipV1[]
  readonly managementEdges: readonly TemplateManagementEdgeV1[]
  readonly reportRoutes: readonly TemplateReportRouteV1[]
  readonly grants: readonly TemplateGrantV1[]
  readonly policyRefs?: TemplatePolicyRefsV1
}

/** Conflict categories reported explicitly by `previewTemplate` and blocking `applyTemplate` with `CONFLICT`. */
export type TemplateConflictCode =
  | 'participant-kind-mismatch'
  | 'parent-scope-mismatch'
  | 'manager-mismatch'
  | 'grant-conflict'
  | 'unresolved-participant'
  | 'unresolved-provider'
  | 'unresolved-policy'
  | 'cycle-detected'

/** One explicit non-overwritable conflict found during template preview. */
export interface TemplateConflictV1 {
  readonly code: TemplateConflictCode
  readonly path: string
  readonly message: string
  readonly existing?: string
  readonly desired?: string
}

/** Diff action kind for a template preview entry. */
export type TemplateDiffAction = 'create' | 'keep-user-edit' | 'unchanged' | 'conflict'

/** One human-readable diff entry produced by `previewTemplate`. */
export interface TemplateDiffEntryV1 {
  readonly action: TemplateDiffAction
  readonly summary: string
  readonly edit?: OrganizationEditV1
  readonly conflict?: TemplateConflictV1
}

/** Overall readiness status of a `TemplatePreviewResultV1`. */
export type TemplatePreviewStatus = 'ready' | 'already-applied' | 'conflicts' | 'invalid'

/** Read-only input to `OrganizationQueriesV1.previewTemplate` (identity-free). */
export interface TemplatePreviewInputV1 {
  /** Built-in template ID (mutually exclusive with `template`). */
  readonly templateId?: TemplateId
  /** Inline declarative template document (mutually exclusive with `templateId`). */
  readonly template?: OrganizationTemplateV1
  /** Explicit mapping from symbolic `roleKey` to existing `ParticipantId`. */
  readonly participantBindings?: Readonly<Record<string, ParticipantId>>
  /** Explicit mapping from symbolic `roleKey` to preferred `ProviderInstanceId`. */
  readonly providerBindings?: Readonly<Record<string, string>>
  /** Advisory host-observed available provider instance IDs (diagnostics only). */
  readonly availableProviders?: readonly string[]
  /** Advisory host-observed available policy IDs (diagnostics only). */
  readonly availablePolicies?: readonly string[]
}

/** Pure, read-only diff and validation plan returned by `previewTemplate`. */
export interface TemplatePreviewResultV1 {
  readonly templateId: TemplateId
  readonly templateRevision: number
  /** Canonical SHA-256 digest of `(templateId, templateRevision, baseOrganizationRevision, resolvedParticipants, changes)`. */
  readonly planDigest: string
  readonly baseOrganizationRevision: number
  readonly status: TemplatePreviewStatus
  readonly resolvedParticipants: Readonly<Record<string, ParticipantId>>
  readonly resolvedProviders: Readonly<Record<string, string>>
  readonly diff: readonly TemplateDiffEntryV1[]
  readonly changes: readonly OrganizationEditV1[]
  readonly conflicts: readonly TemplateConflictV1[]
  readonly warnings: readonly string[]
}

/** Identity-free input to `OrganizationCommandsV1.applyTemplate` (ADR-0015 §3). */
export interface ApplyTemplateInputV1 {
  /** Caller-chosen idempotency key. */
  readonly requestId: RequestId
  /** Built-in template ID (mutually exclusive with `template`). */
  readonly templateId?: TemplateId
  /** Inline declarative template document (mutually exclusive with `templateId`). */
  readonly template?: OrganizationTemplateV1
  /** Organization revision observed at preview (transactional CAS precondition). */
  readonly expectedRevision: number
  /** Canonical `planDigest` returned by `previewTemplate` (transactional TOCTOU guard). */
  readonly planDigest: string
  readonly participantBindings?: Readonly<Record<string, ParticipantId>>
  readonly providerBindings?: Readonly<Record<string, string>>
  readonly availableProviders?: readonly string[]
  readonly availablePolicies?: readonly string[]
}

/** Receipt returned by `OrganizationCommandsV1.applyTemplate`. */
export interface ApplyTemplateReceiptV1 {
  readonly requestId: RequestId
  readonly templateId: TemplateId
  readonly templateRevision: number
  readonly planDigest: string
  readonly organizationRevision: number
  readonly appliedCount: number
  readonly createdIds: Readonly<Record<string, string>>
  readonly replayed: boolean
  readonly alreadyApplied: boolean
}

/** Durable audit/history record of an applied template stored in `applied_templates`. */
export interface AppliedTemplateRecordV1 {
  readonly templateId: TemplateId
  readonly templateRevision: number
  readonly planDigest: string
  readonly appliedAt: IsoTimestamp
  readonly appliedBy: ParticipantId
  readonly organizationRevision: number
}

/** Metadata summary of a built-in template returned by `listTemplates`. */
export interface TemplateSummaryV1 {
  readonly id: TemplateId
  readonly revision: number
  readonly name: string
  readonly description: string
}

/** Result of `OrganizationQueriesV1.listTemplates`. */
export interface TemplateListResultV1 {
  readonly builtin: readonly TemplateSummaryV1[]
  readonly applied: readonly AppliedTemplateRecordV1[]
}

