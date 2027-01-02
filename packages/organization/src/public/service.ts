/**
 * Bound organization view provider, `AuthorityAdapterV1`, and `OrganizationRegistryV1`
 * for `@conductable/organization` (ADR-0007 §2, §6, §10; R02, R08).
 *
 * No request carries caller identity: the bound `AccessPrincipalV1` is the actor.
 * All public client operations return `ResultV1`, list queries page with opaque cursors,
 * timestamps are ISO-8601, and invalidations end dependent subscriptions immediately.
 */
import {
  validateAccessCredential,
  type AccessPrincipalV1,
  type AccessSubjectV1,
  type AuthorityAdapterV1,
  type AuthorityRequestV1,
  type BoundViewProviderV1,
  type IngressId,
  type IngressVerifierV1,
  type ResolvedBindingV1,
  type VerifiedEndpointV1,
} from '@conductable/api-v1/access'
import {
  asCursor,
  conductableError,
  fail,
  ok,
  toConductableError,
  type ConductableErrorV1,
  type Disposer,
  type PageQueryV1,
  type PageV1,
  type ResultV1,
} from '@conductable/api-v1/common'
import {
  CHANNEL_ENDPOINT_PLATFORMS,
  MAX_PAIRING_CODE_TTL_MS,
  isChannelEndpointRef,
  isValidChannelEndpointRef,
  isValidPairingCodeTtlMs,
  parseChannelEndpointRef,
  type ApplyTemplateInputV1,
  type AuditPageQueryV1,
  type AuthorityDecisionV1,
  type AuthorityPolicyV1,
  type AuthorityQueryV1,
  type BindEndpointInputV1,
  type BindingId,
  type BindingPageQueryV1,
  type ChannelEndpointPlatform,
  type CommitInputV1,
  type GrantId,
  type GrantPageQueryV1,
  type IssuePairingCodeInputV1,
  type OrganizationChangeEventV1,
  type OrganizationClientV1,
  type OrganizationCommandsV1,
  type OrganizationEditV1,
  type OrganizationQueriesV1,
  type OrganizationRegistryV1,
  type OrganizationTemplateV1,
  type ParticipantId,
  type ParticipantPageQueryV1,
  type RedeemPairingCodeInputV1,
  type RedeemPairingCodeReceiptV1,
  type RelationPageQueryV1,
  type ResolveReportRecipientsQueryV1,
  type RevokeInputV1,
  type RevokePairingCodeInputV1,
  type ScopeId,
  type TemplatePreviewInputV1,
} from '@conductable/api-v1/organization'
import { evaluateAuthority, grantMatches } from '../domain/authority.js'
import { OrganizationError } from '../domain/errors.js'
import { resolveReportRecipients, scopeLineage } from '../domain/graph.js'
import {
  DEFAULT_OWNER_PARTICIPANT_ID,
  DEFAULT_PERSONAL_SCOPE_ID,
  type OrganizationRepository,
} from '../domain/repository.js'
import {
  listBuiltinTemplateSummaries,
  previewOrganizationTemplate,
  resolveTemplateInput,
} from '../domain/templates/index.js'
import { mapSqliteError } from '../infra/sqlite.js'

/** Options for constructing the v1 organization runtime. */
export interface OrganizationRuntimeOptions {
  readonly repository: OrganizationRepository
  readonly clock?: () => number
}

/** Assembled organization runtime ports registered on Cordis and `AccessServiceV1`. */
export interface OrganizationRuntime {
  readonly registry: OrganizationRegistryV1
  readonly authority: AuthorityAdapterV1
  readonly viewProvider: Extract<BoundViewProviderV1, { readonly kind: 'organization' }>
}

interface RuntimeState {
  readonly repository: OrganizationRepository
  readonly now: () => number
  readonly policies: Map<string, AuthorityPolicyV1>
  readonly pairingIngressesByChannel: Map<ChannelEndpointPlatform, IngressVerifierV1>
  readonly pairingIngressesById: Map<IngressId, { readonly channel: ChannelEndpointPlatform; readonly verifier: IngressVerifierV1 }>
  readonly changeListeners: Set<(event: OrganizationChangeEventV1) => void>
  readonly invalidationListeners: Set<(bindingId: BindingId) => void>
}

function toBoundaryError(err: unknown): ConductableErrorV1 {
  const mapped = mapSqliteError(err)
  if (mapped) return conductableError(mapped.code, mapped.message, mapped.detail)
  if (err instanceof OrganizationError) return conductableError(err.code, err.message, err.detail)
  return toConductableError(err)
}

function emitChange(state: RuntimeState, event: OrganizationChangeEventV1): void {
  for (const listener of Array.from(state.changeListeners)) {
    try {
      listener(event)
    } catch {
      // Isolate subscriber exceptions so one failing listener never breaks commit fan-out (T-L5-06).
    }
  }
}

function emitBindingInvalidated(state: RuntimeState, bindingId: BindingId): void {
  for (const listener of Array.from(state.invalidationListeners)) {
    try {
      listener(bindingId)
    } catch {
      // Isolate invalidation listener exceptions.
    }
  }
}

function paginate<T>(items: readonly T[], query?: PageQueryV1): PageV1<T> {
  let offset = 0
  if (query?.cursor !== undefined) {
    const match = /^offset:(\d+)$/.exec(query.cursor)
    if (!match) throw new OrganizationError('INVALID', 'invalid pagination cursor')
    offset = Number(match[1])
  }
  const limit = query?.limit
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)) {
    throw new OrganizationError('INVALID', 'page limit must be a positive integer')
  }
  const slice = limit !== undefined ? items.slice(offset, offset + limit) : items.slice(offset)
  const nextOffset = offset + slice.length
  const nextCursor = nextOffset < items.length ? asCursor(`offset:${nextOffset}`) : undefined
  return {
    items: slice,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    total: items.length,
  }
}

function evaluateAndAudit(
  state: RuntimeState,
  subject: AccessSubjectV1,
  request: AuthorityRequestV1,
): AuthorityDecisionV1 {
  const ts = state.now()
  const scopeId = request.scopeId ?? DEFAULT_PERSONAL_SCOPE_ID
  const bindingActive =
    subject.kind === 'localOwner'
      ? true
      : state.repository.isBindingActive(subject.bindingId, subject.epoch)
  const scopes = new Map(state.repository.listScopes().map(s => [s.id, s]))
  const managesEdges = state.repository
    .listRelations({ kind: 'manages' })
    .map(r => ({ scopeId: r.scopeId, managerId: r.from, memberId: r.to }))
  const outcome = evaluateAuthority({
    subject,
    bindingActive,
    ownerParticipantId: DEFAULT_OWNER_PARTICIPANT_ID,
    action: request.action,
    scopeId,
    ...(request.resourceRef !== undefined ? { resourceRef: request.resourceRef } : {}),
    ...(request.targetParticipantId !== undefined ? { targetParticipantId: request.targetParticipantId } : {}),
    scopes,
    grants: state.repository.listGrants({ includeExpired: true }),
    managesEdges,
    policies: [...state.policies.values()],
    now: ts,
  })
  const audit = state.repository.recordAudit({
    timestampMs: ts,
    ...(subject.participantId !== undefined ? { actorId: subject.participantId } : {}),
    actorEpoch: subject.kind === 'participant' ? subject.epoch : 0,
    action: request.action,
    scopeId,
    ...(request.resourceRef !== undefined ? { resourceRef: request.resourceRef } : {}),
    decision: outcome.allowed ? 'allow' : 'deny',
    reason: outcome.reason,
    ...(outcome.matchedGrantId !== undefined
      ? { matchedRuleId: outcome.matchedGrantId }
      : outcome.matchedPolicyId !== undefined
        ? { matchedRuleId: outcome.matchedPolicyId }
        : {}),
  })
  return {
    allowed: outcome.allowed,
    reason: outcome.reason,
    ...(outcome.matchedGrantId !== undefined ? { matchedGrantId: outcome.matchedGrantId } : {}),
    ...(outcome.matchedPolicyId !== undefined ? { matchedPolicyId: outcome.matchedPolicyId } : {}),
    deniedByExplicitDeny: outcome.deniedByExplicitDeny,
    auditId: audit.id,
  }
}

function actorIdOf(subject: AccessSubjectV1): ParticipantId {
  return subject.participantId ?? DEFAULT_OWNER_PARTICIPANT_ID
}

function isOwnerSubject(subject: AccessSubjectV1): boolean {
  return subject.kind === 'localOwner' || subject.participantId === DEFAULT_OWNER_PARTICIPANT_ID
}

function affectedScopeOfEdit(
  repository: OrganizationRepository,
  edit: OrganizationEditV1,
  newScopeRefs: ReadonlyMap<string, ScopeId>,
): ScopeId {
  switch (edit.kind) {
    case 'createScope':
      return edit.parentUnitId ? (newScopeRefs.get(edit.parentUnitId) ?? edit.parentUnitId) : DEFAULT_PERSONAL_SCOPE_ID
    case 'addMember':
    case 'removeMember':
    case 'setManager':
    case 'addReportRoute':
    case 'grantCapability':
      return newScopeRefs.get(edit.scopeId) ?? edit.scopeId
    case 'revokeGrant':
      return repository.getGrant(edit.grantId)?.scopeId ?? DEFAULT_PERSONAL_SCOPE_ID
    default:
      return DEFAULT_PERSONAL_SCOPE_ID
  }
}

async function authorizeGrantRevoke(
  state: RuntimeState,
  principal: AccessPrincipalV1,
  grantId: GrantId,
): Promise<ResultV1<void>> {
  const grant = state.repository.getGrant(grantId)
  if (!grant) return fail(conductableError('FORBIDDEN', 'not authorized to revoke grant'))
  if (grant.effect === 'deny') return fail(conductableError('FORBIDDEN', 'only the owner may revoke deny grants'))
  const revokeAuth = await principal.authorize({
    action: 'organization.grant.revoke',
    scopeId: grant.scopeId,
    ...(grant.resourceRef !== undefined ? { resourceRef: grant.resourceRef } : {}),
  })
  if (revokeAuth.ok) return ok(undefined)
  if (grant.grantedBy === actorIdOf(principal.subject)) {
    return principal.authorize({ action: 'organization.delegateGrant', scopeId: grant.scopeId })
  }
  return revokeAuth
}

function maxCoveringGrantExpiry(
  grants: readonly ReturnType<OrganizationRepository['listGrants']>[number][],
  actorId: ParticipantId,
  action: string,
  lineage: readonly ScopeId[],
  resourceRef: string,
  now: number,
): { readonly covered: false } | { readonly covered: true; readonly maxExpiryMs: number } {
  const covering = grants.filter(
    g => g.effect === 'allow' && grantMatches(g, actorId, action, lineage, resourceRef, now),
  )
  if (covering.length === 0) return { covered: false }
  let maxExpiryMs = -Infinity
  for (const g of covering) {
    if (g.expiresAt === undefined) return { covered: true, maxExpiryMs: Infinity }
    const exp = Date.parse(g.expiresAt)
    if (exp > maxExpiryMs) maxExpiryMs = exp
  }
  return { covered: true, maxExpiryMs }
}

async function authorizeNonOwnerGrantEdit(
  state: RuntimeState,
  principal: AccessPrincipalV1,
  edit: Extract<OrganizationEditV1, { readonly kind: 'grantCapability' | 'revokeGrant' }>,
  scopeId: ScopeId,
): Promise<ResultV1<void>> {
  if (edit.kind === 'revokeGrant') return authorizeGrantRevoke(state, principal, edit.grantId)
  if (edit.effect === 'deny') return fail(conductableError('FORBIDDEN', 'only the owner may issue deny grants'))
  if (!edit.capability.trim() || edit.capability === '*') {
    return fail(conductableError('FORBIDDEN', 'non-owner delegation cannot grant wildcard capabilities'))
  }
  const ref = edit.resourceRef?.trim()
  if (!ref || ref.includes('*')) {
    return fail(conductableError('FORBIDDEN', 'non-owner delegation requires a concrete non-wildcard resourceRef'))
  }
  const now = state.now()
  const expMs = edit.expiresAt ? Date.parse(edit.expiresAt) : Number.NaN
  if (!Number.isFinite(expMs) || expMs <= now) {
    return fail(conductableError('FORBIDDEN', 'non-owner delegation requires a future expiresAt'))
  }
  const delAuth = await principal.authorize({ action: 'organization.delegateGrant', scopeId, resourceRef: ref })
  if (!delAuth.ok) return delAuth
  const capAuth = await principal.authorize({ action: edit.capability, scopeId, resourceRef: ref })
  if (!capAuth.ok) return capAuth

  const actorId = actorIdOf(principal.subject)
  const scopes = new Map(state.repository.listScopes().map(s => [s.id, s]))
  const lineage = scopeLineage(scopes, scopeId)
  const actorGrants = state.repository.listGrants({ principalId: actorId })

  const delBound = maxCoveringGrantExpiry(actorGrants, actorId, 'organization.delegateGrant', lineage, ref, now)
  if (!delBound.covered || expMs > delBound.maxExpiryMs) {
    return fail(conductableError('FORBIDDEN', 'delegated grant cannot exceed delegator delegateGrant expiry'))
  }
  const capBound = maxCoveringGrantExpiry(actorGrants, actorId, edit.capability, lineage, ref, now)
  if (!capBound.covered || expMs > capBound.maxExpiryMs) {
    return fail(conductableError('FORBIDDEN', 'delegated grant cannot exceed delegator capability expiry'))
  }
  return ok(undefined)
}

async function authorizeCommit(state: RuntimeState, principal: AccessPrincipalV1, input: CommitInputV1): Promise<ResultV1<void>> {
  if (!Array.isArray(input.changes)) return fail(conductableError('INVALID', 'changes must be an array'))
  const newScopeRefs = new Map<string, ScopeId>()
  const scopesToCheck = new Set<ScopeId>(input.changes.length === 0 ? [DEFAULT_PERSONAL_SCOPE_ID] : [])

  for (const edit of input.changes) {
    if (!edit || typeof edit !== 'object' || typeof (edit as { kind?: unknown }).kind !== 'string') {
      return fail(conductableError('INVALID', 'every organization change must have a valid kind'))
    }
    const editScope = affectedScopeOfEdit(state.repository, edit, newScopeRefs)
    if ((edit.kind === 'grantCapability' || edit.kind === 'revokeGrant') && !isOwnerSubject(principal.subject)) {
      const grantAuth = await authorizeNonOwnerGrantEdit(state, principal, edit, editScope)
      if (!grantAuth.ok) return grantAuth
    }
    if (edit.kind === 'createScope') {
      const parentScope = edit.parentUnitId ? (newScopeRefs.get(edit.parentUnitId) ?? edit.parentUnitId) : DEFAULT_PERSONAL_SCOPE_ID
      if (edit.ref) newScopeRefs.set(edit.ref, parentScope)
      if (edit.id) newScopeRefs.set(edit.id, parentScope)
    }
    scopesToCheck.add(editScope)
  }
  for (const scopeId of scopesToCheck) {
    const auth = await principal.authorize({ action: 'organization.commit', scopeId })
    if (!auth.ok) return auth
  }
  return ok(undefined)
}

function runResolveReportRecipients(state: RuntimeState, params: ResolveReportRecipientsQueryV1) {
  const scopes = new Map(state.repository.listScopes().map(s => [s.id, s]))
  const lineage = scopeLineage(scopes, params.scopeId)
  const participantIds = new Set(state.repository.listParticipants().map(p => p.id))
  const relations = state.repository.listRelations()
  const activeGrants = state.repository.listGrants()

  const isAuthorizedRecipient = (id: ParticipantId): boolean => {
    if (!participantIds.has(id)) return false
    const matching = activeGrants.filter(
      g =>
        g.principalId === id
        && lineage.includes(g.scopeId)
        && (g.capability === '*' || g.capability === 'read')
        && g.resourceRef === undefined,
    )
    if (matching.some(g => g.effect === 'deny')) return false
    if (id === DEFAULT_OWNER_PARTICIPANT_ID || matching.some(g => g.effect === 'allow')) return true
    return relations.some(
      r => lineage.includes(r.scopeId) && ((r.kind === 'memberOf' && r.from === id) || (r.kind === 'manages' && r.from === id)),
    )
  }
  return resolveReportRecipients({ ...params, scopes, relations, isAuthorizedRecipient })
}

async function prepareTemplateReadAccess(
  state: RuntimeState,
  principal: AccessPrincipalV1,
  template: OrganizationTemplateV1,
  input: TemplatePreviewInputV1,
): Promise<ResultV1<(participantId: ParticipantId) => boolean>> {
  const existingScopes = new Set(state.repository.listScopes().map(s => s.id))
  const scopesToCheck = new Set<ScopeId>([DEFAULT_PERSONAL_SCOPE_ID])
  for (const sc of template.scopes) {
    if (existingScopes.has(sc.scopeId)) scopesToCheck.add(sc.scopeId)
    if (sc.parentUnitId && existingScopes.has(sc.parentUnitId)) scopesToCheck.add(sc.parentUnitId)
  }
  for (const m of template.memberships) if (existingScopes.has(m.scopeId)) scopesToCheck.add(m.scopeId)
  for (const e of template.managementEdges) if (existingScopes.has(e.scopeId)) scopesToCheck.add(e.scopeId)
  for (const r of template.reportRoutes) if (existingScopes.has(r.scopeId)) scopesToCheck.add(r.scopeId)
  for (const g of template.grants) if (existingScopes.has(g.scopeId)) scopesToCheck.add(g.scopeId)

  for (const scopeId of scopesToCheck) {
    const auth = await principal.authorize({ action: 'organization.read', scopeId })
    if (!auth.ok) return auth
  }

  if (isOwnerSubject(principal.subject)) {
    return ok(() => true)
  }
  const readable = new Set<ParticipantId>()
  if (principal.subject.participantId) readable.add(principal.subject.participantId)
  const candidateParticipantIds = new Set<ParticipantId>(Object.values(input.participantBindings ?? {}))
  for (const role of template.roles) {
    if (role.roleKey === 'owner') continue
    candidateParticipantIds.add(role.defaultParticipantId ?? `tpl:${template.id}:${role.roleKey}`)
  }
  const relations = state.repository.listRelations({ kind: 'memberOf' })
  for (const pid of candidateParticipantIds) {
    if (readable.has(pid)) continue
    const memberScopes = relations.filter(r => r.from === pid).map(r => r.scopeId)
    const checkScopes = memberScopes.length > 0 ? memberScopes : [DEFAULT_PERSONAL_SCOPE_ID]
    for (const s of checkScopes) {
      const auth = await principal.authorize({ action: 'organization.read', scopeId: s, resourceRef: pid })
      if (auth.ok) {
        readable.add(pid)
        break
      }
    }
  }
  return ok((pid: ParticipantId) => readable.has(pid))
}

async function runQuery<K extends keyof OrganizationQueriesV1>(
  state: RuntimeState,
  principal: AccessPrincipalV1,
  name: K,
  input: OrganizationQueriesV1[K]['input'],
): Promise<ResultV1<OrganizationQueriesV1[K]['output']>> {
  const chk = principal.check()
  if (!chk.ok) return chk
  try {
    switch (name) {
      case 'participants': {
        const q = input as ParticipantPageQueryV1
        return ok(paginate(state.repository.listParticipants(q), q)) as ResultV1<OrganizationQueriesV1[K]['output']>
      }
      case 'scopes': {
        const q = input as PageQueryV1
        return ok(paginate(state.repository.listScopes(), q)) as ResultV1<OrganizationQueriesV1[K]['output']>
      }
      case 'relations': {
        const q = input as RelationPageQueryV1
        return ok(paginate(state.repository.listRelations(q), q)) as ResultV1<OrganizationQueriesV1[K]['output']>
      }
      case 'bindings': {
        const q = input as BindingPageQueryV1
        const all = state.repository.listBindings(q)
        const visible = isOwnerSubject(principal.subject)
          ? all
          : all.filter(b => b.participantId === principal.subject.participantId)
        return ok(paginate(visible, q)) as ResultV1<OrganizationQueriesV1[K]['output']>
      }
      case 'grants': {
        const q = input as GrantPageQueryV1
        const all = state.repository.listGrants(q)
        const visible = isOwnerSubject(principal.subject)
          ? all
          : all.filter(g => g.principalId === principal.subject.participantId)
        return ok(paginate(visible, q)) as ResultV1<OrganizationQueriesV1[K]['output']>
      }
      case 'audit': {
        const q = input as AuditPageQueryV1
        const all = state.repository.listAudit(q)
        const visible = isOwnerSubject(principal.subject)
          ? all
          : all.filter(a => a.actorId === principal.subject.participantId)
        return ok(paginate(visible, q)) as ResultV1<OrganizationQueriesV1[K]['output']>
      }
      case 'explainAuthority': {
        const q = input as AuthorityQueryV1
        const decision = evaluateAndAudit(state, principal.subject, {
          action: q.action,
          scopeId: q.scopeId,
          ...(q.resourceRef !== undefined ? { resourceRef: q.resourceRef } : {}),
          ...(q.targetParticipantId !== undefined ? { targetParticipantId: q.targetParticipantId } : {}),
        })
        return ok(decision) as ResultV1<OrganizationQueriesV1[K]['output']>
      }
      case 'resolveReportRecipients': {
        const q = input as ResolveReportRecipientsQueryV1
        return ok(runResolveReportRecipients(state, q)) as ResultV1<OrganizationQueriesV1[K]['output']>
      }
      case 'listTemplates': {
        const auth = await principal.authorize({ action: 'organization.read', scopeId: DEFAULT_PERSONAL_SCOPE_ID })
        if (!auth.ok) return auth
        return ok({
          builtin: listBuiltinTemplateSummaries(),
          applied: state.repository.listAppliedTemplates(),
        }) as ResultV1<OrganizationQueriesV1[K]['output']>
      }
      case 'previewTemplate': {
        const q = input as TemplatePreviewInputV1
        const template = resolveTemplateInput(q)
        const readAccess = await prepareTemplateReadAccess(state, principal, template, q)
        if (!readAccess.ok) return readAccess
        const plan = previewOrganizationTemplate(template, q, {
          organizationRevision: state.repository.getOrganizationRevision(),
          participants: new Map(state.repository.listParticipants().map(p => [p.id, p])),
          scopes: new Map(state.repository.listScopes().map(s => [s.id, s])),
          relations: state.repository.listRelations(),
          activeGrants: state.repository.listGrants({ includeExpired: false }),
          previouslyManagedEntities: state.repository.getManagedTemplateEntities(template.id),
          registeredAuthorityPolicies: new Set(state.policies.keys()),
          canReadParticipant: readAccess.value,
        })
        return ok(plan.preview) as ResultV1<OrganizationQueriesV1[K]['output']>
      }
      default:
        return fail(conductableError('INVALID', `unknown organization query: ${String(name)}`))
    }
  } catch (err) {
    return fail(toBoundaryError(err))
  }
}

async function runCommand<K extends keyof OrganizationCommandsV1>(
  state: RuntimeState,
  principal: AccessPrincipalV1,
  name: K,
  input: OrganizationCommandsV1[K]['input'],
): Promise<ResultV1<OrganizationCommandsV1[K]['output']>> {
  const chk = principal.check()
  if (!chk.ok) return chk
  try {
    switch (name) {
      case 'commit': {
        const req = input as CommitInputV1
        const replay = state.repository.peekCommitReplay(principal.namespace, req)
        if (replay) return ok(replay) as ResultV1<OrganizationCommandsV1[K]['output']>
        const auth = await authorizeCommit(state, principal, req)
        if (!auth.ok) return auth
        const { receipt, occurredAt } = state.repository.commit(principal.namespace, actorIdOf(principal.subject), req)
        if (!receipt.replayed) {
          emitChange(state, { kind: 'committed', sequence: receipt.organizationRevision, occurredAt, requestId: receipt.requestId })
        }
        return ok(receipt) as ResultV1<OrganizationCommandsV1[K]['output']>
      }
      case 'bindEndpoint': {
        const req = input as BindEndpointInputV1
        if (isChannelEndpointRef(req.endpointRef) && !isValidChannelEndpointRef(req.endpointRef)) {
          return fail(conductableError('INVALID', `channel endpointRef must use <platform>:<botOrAppId>:<userId>: ${req.endpointRef}`))
        }
        const auth = await principal.authorize({
          action: 'organization.bindEndpoint',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          resourceRef: req.participantId,
          targetParticipantId: req.participantId,
        })
        if (!auth.ok) return auth
        const res = state.repository.bindEndpoint(principal.namespace, isOwnerSubject(principal.subject), req)
        for (const oldId of res.invalidatedBindingIds) emitBindingInvalidated(state, oldId)
        if (!res.receipt.replayed) {
          emitChange(state, { kind: 'endpointBound', sequence: res.sequence, occurredAt: res.occurredAt, binding: res.binding })
        }
        return ok(res.receipt) as ResultV1<OrganizationCommandsV1[K]['output']>
      }
      case 'revoke': {
        const req = input as RevokeInputV1
        const replay = state.repository.peekRevokeReplay(principal.namespace, req)
        if (replay) return ok(replay) as ResultV1<OrganizationCommandsV1[K]['output']>
        const auth =
          req.target.kind === 'grant' && !isOwnerSubject(principal.subject)
            ? await authorizeGrantRevoke(state, principal, req.target.grantId)
            : await principal.authorize({ action: 'organization.revoke', scopeId: DEFAULT_PERSONAL_SCOPE_ID })
        if (!auth.ok) return auth
        const res = state.repository.revoke(principal.namespace, req)
        if (res.invalidatedBindingId !== undefined) emitBindingInvalidated(state, res.invalidatedBindingId)
        if (!res.receipt.replayed && res.receipt.revoked) {
          emitChange(state, { kind: 'revoked', sequence: res.sequence, occurredAt: res.occurredAt, target: req.target })
        }
        return ok(res.receipt) as ResultV1<OrganizationCommandsV1[K]['output']>
      }
      case 'applyTemplate': {
        const req = input as ApplyTemplateInputV1
        const template = resolveTemplateInput(req)
        const readAccess = await prepareTemplateReadAccess(state, principal, template, req)
        if (!readAccess.ok) return readAccess
        const registeredPolicies = new Set(state.policies.keys())
        const prePlan = previewOrganizationTemplate(template, req, {
          organizationRevision: state.repository.getOrganizationRevision(),
          participants: new Map(state.repository.listParticipants().map(p => [p.id, p])),
          scopes: new Map(state.repository.listScopes().map(s => [s.id, s])),
          relations: state.repository.listRelations(),
          activeGrants: state.repository.listGrants({ includeExpired: false }),
          previouslyManagedEntities: state.repository.getManagedTemplateEntities(template.id),
          registeredAuthorityPolicies: registeredPolicies,
          canReadParticipant: readAccess.value,
        })
        const auth = await authorizeCommit(state, principal, {
          requestId: req.requestId,
          expectedRevision: req.expectedRevision,
          changes: prePlan.preview.changes,
        })
        if (!auth.ok) return auth
        const { receipt, occurredAt } = state.repository.applyTemplateAtomic(
          principal.namespace,
          actorIdOf(principal.subject),
          template,
          req,
          registeredPolicies,
          readAccess.value,
        )
        if (!receipt.replayed && !receipt.alreadyApplied) {
          emitChange(state, { kind: 'committed', sequence: receipt.organizationRevision, occurredAt, requestId: receipt.requestId })
        }
        return ok(receipt) as ResultV1<OrganizationCommandsV1[K]['output']>
      }
      case 'issuePairingCode': {
        const req = input as IssuePairingCodeInputV1
        if (!(CHANNEL_ENDPOINT_PLATFORMS as readonly string[]).includes(req.channel)) {
          return fail(conductableError('INVALID', `unsupported pairing channel: ${String(req.channel)}`))
        }
        const ttlMs = req.ttlMs ?? MAX_PAIRING_CODE_TTL_MS
        if (!isValidPairingCodeTtlMs(ttlMs)) {
          return fail(conductableError('INVALID', `pairing code ttlMs must be an integer in 1..${MAX_PAIRING_CODE_TTL_MS}`))
        }
        const auth = await principal.authorize({
          action: 'organization.bindEndpoint',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          resourceRef: req.participantId,
          targetParticipantId: req.participantId,
        })
        if (!auth.ok) return auth
        const res = state.repository.issuePairingCode(principal.namespace, actorIdOf(principal.subject), req)
        return ok(res.receipt) as ResultV1<OrganizationCommandsV1[K]['output']>
      }
      case 'revokePairingCode': {
        const req = input as RevokePairingCodeInputV1
        const auth = await principal.authorize({
          action: 'organization.revoke',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          resourceRef: req.pairingCodeId,
        })
        if (!auth.ok) return auth
        const res = state.repository.revokePairingCode(principal.namespace, actorIdOf(principal.subject), req)
        return ok(res.receipt) as ResultV1<OrganizationCommandsV1[K]['output']>
      }
      default:
        return fail(conductableError('INVALID', `unknown organization command: ${String(name)}`))
    }
  } catch (err) {
    return fail(toBoundaryError(err))
  }
}

function genericPairingRefusal(): ResultV1<RedeemPairingCodeReceiptV1> {
  return fail(conductableError('FORBIDDEN', 'invalid or unavailable pairing code'))
}

/** Create the `@conductable/organization` registry, `AuthorityAdapterV1`, and bound view provider. */
export function createOrganizationRuntime(options: OrganizationRuntimeOptions): OrganizationRuntime {
  const state: RuntimeState = {
    repository: options.repository,
    now: options.clock ?? (() => Date.now()),
    policies: new Map(),
    pairingIngressesByChannel: new Map(),
    pairingIngressesById: new Map(),
    changeListeners: new Set(),
    invalidationListeners: new Set(),
  }

  const authority: AuthorityAdapterV1 = {
    async resolveBinding(endpoint: VerifiedEndpointV1): Promise<ResultV1<ResolvedBindingV1>> {
      try {
        const res = state.repository.resolveBindingDetailed(endpoint)
        if (res.kind === 'never_bound') {
          return fail(conductableError('NOT_FOUND', `no binding exists for endpoint: ${endpoint.endpointRef}`))
        }
        if (res.kind === 'forbidden') {
          return fail(conductableError('FORBIDDEN', `endpoint binding revoked, ambiguous, or epoch mismatched: ${endpoint.endpointRef}`))
        }
        return ok(res.binding)
      } catch (err) {
        return fail(toBoundaryError(err))
      }
    },
    isBindingActive(bindingId: BindingId, epoch: number): boolean {
      try {
        return state.repository.isBindingActive(bindingId, epoch)
      } catch {
        // Fail closed on storage/query error.
        return false
      }
    },
    ownerParticipant(): ParticipantId | undefined {
      return DEFAULT_OWNER_PARTICIPANT_ID
    },
    async authorize(subject: AccessSubjectV1, request: AuthorityRequestV1): Promise<ResultV1<void>> {
      try {
        const decision = evaluateAndAudit(state, subject, request)
        if (!decision.allowed) {
          return fail(conductableError('FORBIDDEN', `denied ${request.action}: ${decision.reason}`, {
            auditId: decision.auditId,
            reason: decision.reason,
          }))
        }
        return ok(undefined)
      } catch (err) {
        return fail(toBoundaryError(err))
      }
    },
    onBindingInvalidated(listener: (bindingId: BindingId) => void): Disposer {
      state.invalidationListeners.add(listener)
      let disposed = false
      return () => {
        if (!disposed) {
          disposed = true
          state.invalidationListeners.delete(listener)
        }
      }
    },
  }

  const viewProvider: Extract<BoundViewProviderV1, { readonly kind: 'organization' }> = {
    kind: 'organization',
    open(principal: AccessPrincipalV1): OrganizationClientV1 {
      return {
        query: (name, input) => runQuery(state, principal, name, input),
        command: (name, input) => runCommand(state, principal, name, input),
        subscribe(listener: (event: OrganizationChangeEventV1) => void): Disposer {
          if (!principal.check().ok) return () => {}
          state.changeListeners.add(listener)
          let disposed = false
          const stop = () => {
            if (!disposed) {
              disposed = true
              state.changeListeners.delete(listener)
              unsubInvalidation()
            }
          }
          const unsubInvalidation = principal.onInvalidated(stop)
          return stop
        },
      }
    },
  }

  const registry: OrganizationRegistryV1 = {
    register(kind: 'policy', policy: AuthorityPolicyV1): Disposer {
      if (kind !== 'policy') throw conductableError('INVALID', `unsupported registration kind: ${String(kind)}`)
      if (state.policies.has(policy.id)) throw conductableError('CONFLICT', `policy already registered: ${policy.id}`)
      state.policies.set(policy.id, policy)
      let disposed = false
      return () => {
        if (!disposed) {
          disposed = true
          state.policies.delete(policy.id)
        }
      }
    },
    registerPairingIngress(channel: ChannelEndpointPlatform, verifier: IngressVerifierV1): Disposer {
      if (!(CHANNEL_ENDPOINT_PLATFORMS as readonly string[]).includes(channel)) {
        throw conductableError('INVALID', `unsupported pairing channel: ${String(channel)}`)
      }
      if (!verifier || typeof verifier.id !== 'string' || verifier.id.length === 0) {
        throw conductableError('INVALID', 'pairing ingress verifier id must be a non-empty string')
      }
      if (!Array.isArray(verifier.accepts) || !verifier.accepts.includes('channelIdentity')) {
        throw conductableError('INVALID', 'pairing ingress verifier must accept channelIdentity credentials')
      }
      if (state.pairingIngressesByChannel.has(channel)) {
        throw conductableError('CONFLICT', `pairing ingress already registered for channel: ${channel}`)
      }
      if (state.pairingIngressesById.has(verifier.id)) {
        throw conductableError('CONFLICT', `pairing ingress already registered: ${verifier.id}`)
      }
      state.pairingIngressesByChannel.set(channel, verifier)
      state.pairingIngressesById.set(verifier.id, { channel, verifier })
      let disposed = false
      return () => {
        if (!disposed) {
          disposed = true
          state.pairingIngressesByChannel.delete(channel)
          state.pairingIngressesById.delete(verifier.id)
        }
      }
    },
    async redeemPairingCode(input: RedeemPairingCodeInputV1): Promise<ResultV1<RedeemPairingCodeReceiptV1>> {
      try {
        if (!input || typeof input !== 'object' || typeof input.code !== 'string') {
          return genericPairingRefusal()
        }
        const validated = validateAccessCredential(input.credential)
        if (!validated.ok || validated.value.kind !== 'channelIdentity') {
          return genericPairingRefusal()
        }
        const credential = validated.value
        const slot = state.pairingIngressesById.get(credential.ingressId)
        if (!slot) return genericPairingRefusal()

        let verified: VerifiedEndpointV1 | undefined
        try {
          verified = await slot.verifier.verify(credential)
        } catch {
          return genericPairingRefusal()
        }
        if (!verified) return genericPairingRefusal()

        // Re-check that the captured registration is still active and unreplaced before mutating storage.
        if (
          state.pairingIngressesById.get(credential.ingressId) !== slot ||
          state.pairingIngressesByChannel.get(slot.channel) !== slot.verifier
        ) {
          return genericPairingRefusal()
        }

        const parsed = parseChannelEndpointRef(verified.endpointRef)
        if (!parsed || parsed.platform !== slot.channel) return genericPairingRefusal()

        const res = state.repository.redeemPairingCode({
          code: input.code,
          endpointRef: verified.endpointRef,
          channel: parsed.platform,
        })
        if (!res.ok) return genericPairingRefusal()

        if (res.createdNewBinding) {
          emitChange(state, {
            kind: 'endpointBound',
            sequence: res.sequence,
            occurredAt: res.occurredAt,
            binding: res.binding,
          })
        }
        return ok({
          bindingId: res.binding.id,
          participantId: res.binding.participantId,
          endpointRef: res.binding.endpointRef,
          epoch: res.binding.epoch,
        })
      } catch {
        return genericPairingRefusal()
      }
    },
  }

  return { registry, authority, viewProvider }
}
