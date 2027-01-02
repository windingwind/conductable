/**
 * Bound organization view (`BoundClientV1.organization`) and the organization registry under
 * `ORGANIZATION_SERVICE_KEY` (ADR-0007 §2). Views take no caller; results are `ResultV1`, lists page.
 */
import type { IngressVerifierV1 } from '../access/authority.js'
import {
  asCursor,
  type Cursor,
  type Disposer,
  type IsoTimestamp,
  type PageQueryV1,
  type PageV1,
  type ResultV1,
} from '../common/index.js'
import type { ChannelEndpointPlatform } from './endpoint-ref.js'
import type {
  IssuePairingCodeInputV1,
  IssuePairingCodeReceiptV1,
  RedeemPairingCodeInputV1,
  RedeemPairingCodeReceiptV1,
  RevokePairingCodeInputV1,
  RevokePairingCodeReceiptV1,
} from './pairing.js'
import type { AuditEntryV1, BindingRecordV1, GrantRecordV1, OrganizationChangeEventV1, ParticipantRecordV1, RelationRecordV1, ScopeRecordV1 } from './records.js'
import type {
  AuditPageQueryV1,
  AuthorityQueryV1,
  BindEndpointInputV1,
  BindEndpointReceiptV1,
  BindingPageQueryV1,
  CommitInputV1,
  CommitReceiptV1,
  GrantPageQueryV1,
  ParticipantPageQueryV1,
  RelationPageQueryV1,
  RevocationReceiptV1,
  RevokeInputV1,
} from './requests.js'
import type {
  ApplyTemplateInputV1,
  ApplyTemplateReceiptV1,
  TemplateListResultV1,
  TemplatePreviewInputV1,
  TemplatePreviewResultV1,
} from './templates.js'
import type {
  AuthorityDecisionV1,
  ParticipantId,
  PolicyDecisionV1,
  PolicyId,
  ReportResolutionResultV1,
  ResolveReportRecipientsQueryV1,
  ScopeId,
} from './types.js'

/** Named read-only queries of the bound organization view; results are limited to what the principal may read. */
export interface OrganizationQueriesV1 {
  /** Participants. */
  participants: { readonly input: ParticipantPageQueryV1; readonly output: PageV1<ParticipantRecordV1> }
  /** Scopes. */
  scopes: { readonly input: PageQueryV1; readonly output: PageV1<ScopeRecordV1> }
  /** Relations. */
  relations: { readonly input: RelationPageQueryV1; readonly output: PageV1<RelationRecordV1> }
  /** Endpoint bindings. */
  bindings: { readonly input: BindingPageQueryV1; readonly output: PageV1<BindingRecordV1> }
  /** Grants. */
  grants: { readonly input: GrantPageQueryV1; readonly output: PageV1<GrantRecordV1> }
  /** Audit entries. */
  audit: { readonly input: AuditPageQueryV1; readonly output: PageV1<AuditEntryV1> }
  /** Authority explanation for the bound principal. */
  explainAuthority: { readonly input: AuthorityQueryV1; readonly output: AuthorityDecisionV1 }
  /** Deterministic report-recipient resolution (spec p.19). */
  resolveReportRecipients: { readonly input: ResolveReportRecipientsQueryV1; readonly output: ReportResolutionResultV1 }
  /** Built-in organization templates and applied template history (ADR-0015). */
  listTemplates: { readonly input: Record<string, never>; readonly output: TemplateListResultV1 }
  /** Pure read-only template preview, diff, and conflict check (ADR-0015). */
  previewTemplate: { readonly input: TemplatePreviewInputV1; readonly output: TemplatePreviewResultV1 }
}

/** Named commands of the bound organization view. */
export interface OrganizationCommandsV1 {
  /** Applies an atomic change set. */
  commit: { readonly input: CommitInputV1; readonly output: CommitReceiptV1 }
  /** Binds an endpoint to a participant. */
  bindEndpoint: { readonly input: BindEndpointInputV1; readonly output: BindEndpointReceiptV1 }
  /** Revokes a binding or grant. */
  revoke: { readonly input: RevokeInputV1; readonly output: RevocationReceiptV1 }
  /** Atomically applies a previewed organization template with transactional CAS and TOCTOU guard (ADR-0015). */
  applyTemplate: { readonly input: ApplyTemplateInputV1; readonly output: ApplyTemplateReceiptV1 }
  /** Issues an owner-authorized one-time channel pairing code (owner decision D325, ADR-0013 Q3). */
  issuePairingCode: { readonly input: IssuePairingCodeInputV1; readonly output: IssuePairingCodeReceiptV1 }
  /** Revokes an unredeemed channel pairing code before expiry (owner decision D325, ADR-0013 Q3). */
  revokePairingCode: { readonly input: RevokePairingCodeInputV1; readonly output: RevokePairingCodeReceiptV1 }
}

/**
 * Encodes an `OrganizationChangeEventV1.sequence` number into the canonical opaque `Cursor`
 * accepted by `OrganizationSubscriptionV1.after` (`seq:<n>`). Cursors are valid for the host's
 * change-history retention window.
 */
export function toOrganizationCursor(sequence: number): Cursor {
  if (!Number.isSafeInteger(sequence) || sequence < 0) {
    throw new RangeError('Organization event sequence must be a non-negative safe integer')
  }
  return asCursor(`seq:${sequence}`)
}

/**
 * Optional subscription filter for `OrganizationClientV1.subscribe`; `after` replays committed
 * events after that cursor before streaming live, filtered by the principal's current read
 * authority and ending immediately if the binding is invalidated.
 */
export interface OrganizationSubscriptionV1 {
  /** Optional organization scope filter. */
  readonly scopeId?: ScopeId
  /** Optional resume cursor from `toOrganizationCursor(event.sequence)`. */
  readonly after?: Cursor
}

/** Organization operations exposed to a bound client. */
export interface OrganizationClientV1 {
  /** Runs a read-only query; `FORBIDDEN` once the client is invalidated. */
  query<K extends keyof OrganizationQueriesV1>(
    name: K,
    input: OrganizationQueriesV1[K]['input'],
  ): Promise<ResultV1<OrganizationQueriesV1[K]['output']>>
  /** Runs a command; a reused requestId with another payload is `CONFLICT`. */
  command<K extends keyof OrganizationCommandsV1>(
    name: K,
    input: OrganizationCommandsV1[K]['input'],
  ): Promise<ResultV1<OrganizationCommandsV1[K]['output']>>
  /** Subscribes to readable organization events in `sequence` order (with optional `scopeId`/`after` filter); ends when invalidated. */
  subscribe(listener: (event: OrganizationChangeEventV1) => void, filter?: OrganizationSubscriptionV1): Disposer
}

/** Input to an authority policy; `actorId` is the authenticated participant, supplied by organization. */
export interface AuthorityPolicyInputV1 {
  /** Acting participant; absent for the local owner without a designated participant. */
  readonly actorId?: ParticipantId
  /** Action evaluated. */
  readonly action: string
  /** Scope evaluated. */
  readonly scopeId: ScopeId
  /** Resource evaluated. */
  readonly resourceRef?: string
  /** Target participant, when relevant. */
  readonly targetParticipantId?: ParticipantId
  /** True when the actor manages the target within the scope. */
  readonly isManagerOfTarget: boolean
  /** Evaluation time. */
  readonly at: IsoTimestamp
}

/** Pluggable authority policy (spec p.17); `undefined` defers to default-deny. */
export interface AuthorityPolicyV1 {
  /** Policy id. */
  readonly id: PolicyId
  /** Display name. */
  readonly name: string
  /** Evaluates one request; must be pure and fast. */
  evaluate(input: AuthorityPolicyInputV1): PolicyDecisionV1 | undefined
}

/** Registrations accepted under `ORGANIZATION_SERVICE_KEY`; operations go through `BoundClientV1.organization`. */
export interface OrganizationRegistryV1 {
  /** Registers an authority policy; a duplicate id throws `CONFLICT`. */
  register(kind: 'policy', policy: AuthorityPolicyV1): Disposer
  /**
   * Registers the single channel pairing ingress verifier for `channel` (`telegram`, `discord`, or
   * `feishu`), used by `redeemPairingCode` to verify `channelIdentity` credentials from unbound
   * humans (owner decision D325, ADR-0013 Q3).
   *
   * Single-slot per `channel`: only the trusted channel adapter for that platform may register; a
   * second active registration for the same `channel` (or a duplicate `verifier.id`) throws
   * `CONFLICT`. Optional for compatibility with legacy `OrganizationRegistryV1` implementations.
   */
  registerPairingIngress?(channel: ChannelEndpointPlatform, verifier: IngressVerifierV1): Disposer
  /**
   * Redeems an owner-issued one-time pairing code using a platform-verified `channelIdentity`
   * assertion, binding the verified sender `EndpointRef` to the code's participant
   * (owner decision D325, ADR-0013 Q3). Optional for compatibility with legacy implementations.
   */
  redeemPairingCode?(input: RedeemPairingCodeInputV1): Promise<ResultV1<RedeemPairingCodeReceiptV1>>
}
