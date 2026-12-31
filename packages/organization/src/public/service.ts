/**
 * Public v1 facade implementing `OrganizationServiceV1`.
 *
 * Enforces scoped commit authority and owner-only grant edits (preventing
 * self-escalation), filters report recipients for existence/authorization, and
 * delegates durable mutations to `OrganizationRepository`.
 */
import type { Disposer } from '@conductable/api-v1'
import type {
  AuditQueryV1,
  AuthorityDecisionV1,
  BindEndpointRequestV1,
  BindingsQueryV1,
  CallerBindingV1,
  ExplainAuthorityQueryV1,
  GrantsQueryV1,
  OrganizationChangeV1,
  OrganizationCommitRequestV1,
  OrganizationEventV1,
  OrganizationPolicyV1,
  OrganizationServiceV1,
  ParticipantId,
  ParticipantsQueryV1,
  RelationsQueryV1,
  ResolveReportRecipientsQueryV1,
  RevokeRequestV1,
  ScopeId,
} from '@conductable/api-v1/organization'
import { evaluateAuthority } from '../domain/authority.js'
import { OrganizationError } from '../domain/errors.js'
import { resolveReportRecipients, scopeLineage } from '../domain/graph.js'
import {
  DEFAULT_OWNER_PARTICIPANT_ID,
  DEFAULT_PERSONAL_SCOPE_ID,
  type OrganizationRepository,
} from '../domain/repository.js'
import { withSqliteErrorMapping } from '../infra/sqlite.js'

/** Options for constructing the v1 organization facade. */
export interface OrganizationServiceOptions {
  readonly repository: OrganizationRepository
  readonly clock?: () => number
}

interface ServiceState {
  readonly repository: OrganizationRepository
  readonly now: () => number
  readonly policies: Map<string, OrganizationPolicyV1>
  readonly listeners: Set<(event: OrganizationEventV1) => void>
}

function emitEvent(state: ServiceState, event: OrganizationEventV1): void {
  for (const listener of state.listeners) listener(event)
}

function runExplainAuthority(state: ServiceState, params: ExplainAuthorityQueryV1): AuthorityDecisionV1 {
  const ts = params.now ?? state.now()
  const scopes = new Map(state.repository.listScopes().map(s => [s.id, s]))
  const managesEdges = state.repository
    .listRelations({ kind: 'manages' })
    .map(r => ({ scopeId: r.scopeId, managerId: r.from, memberId: r.to }))
  const outcome = evaluateAuthority({
    caller: params.caller,
    callerBindingActive: state.repository.verifyCallerBinding(params.caller),
    action: params.action,
    scopeId: params.scopeId,
    ...(params.resourceRef !== undefined ? { resourceRef: params.resourceRef } : {}),
    ...(params.targetParticipantId !== undefined ? { targetParticipantId: params.targetParticipantId } : {}),
    scopes,
    grants: state.repository.listGrants({ includeExpired: true }),
    managesEdges,
    policies: [...state.policies.values()],
    now: ts,
  })
  const audit = state.repository.recordAudit({
    timestamp: ts,
    callerId: params.caller.participantId,
    callerEpoch: params.caller.epoch,
    action: params.action,
    scopeId: params.scopeId,
    ...(params.resourceRef !== undefined ? { resourceRef: params.resourceRef } : {}),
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

function assertAuthorized(state: ServiceState, caller: CallerBindingV1, action: string, scopeId: ScopeId): void {
  const decision = runExplainAuthority(state, { caller, action, scopeId })
  if (!decision.allowed) {
    throw new OrganizationError('FORBIDDEN', `caller ${caller.participantId} denied ${action} in ${scopeId}: ${decision.reason}`, {
      auditId: decision.auditId,
      reason: decision.reason,
    })
  }
}

function affectedScopeOfChange(change: OrganizationChangeV1, newScopeRefs: ReadonlyMap<string, ScopeId>): ScopeId {
  switch (change.kind) {
    case 'createScope': return change.parentUnitId ? (newScopeRefs.get(change.parentUnitId) ?? change.parentUnitId) : DEFAULT_PERSONAL_SCOPE_ID
    case 'addMember':
    case 'removeMember':
    case 'setManager':
    case 'addReportRoute':
    case 'grantCapability':
      return newScopeRefs.get(change.scopeId) ?? change.scopeId
    default:
      return DEFAULT_PERSONAL_SCOPE_ID
  }
}

function authorizeCommitChanges(state: ServiceState, req: OrganizationCommitRequestV1): void {
  if (!Array.isArray(req.changes)) throw new OrganizationError('INVALID', 'changes must be an array')
  const newScopeRefs = new Map<string, ScopeId>()
  const scopesToCheck = new Set<ScopeId>([DEFAULT_PERSONAL_SCOPE_ID])

  for (const change of req.changes) {
    if (!change || typeof change !== 'object' || typeof (change as { kind?: unknown }).kind !== 'string') {
      throw new OrganizationError('INVALID', 'every organization change must have a valid kind')
    }
    if (change.kind === 'grantCapability' || change.kind === 'revokeGrant') {
      // M2 privilege-escalation guard: only the authorized owner may commit grant edits.
      if (req.caller.participantId !== DEFAULT_OWNER_PARTICIPANT_ID || !state.repository.verifyCallerBinding(req.caller)) {
        throw new OrganizationError('FORBIDDEN', 'only the authorized owner may modify grants')
      }
    }
    if (change.kind === 'createScope') {
      const parentScope = change.parentUnitId ? (newScopeRefs.get(change.parentUnitId) ?? change.parentUnitId) : DEFAULT_PERSONAL_SCOPE_ID
      if (change.ref) newScopeRefs.set(change.ref, parentScope)
      if (change.id) newScopeRefs.set(change.id, parentScope)
    }
    scopesToCheck.add(affectedScopeOfChange(change, newScopeRefs))
  }
  for (const scopeId of scopesToCheck) {
    assertAuthorized(state, req.caller, 'org.commit', scopeId)
  }
}

function runResolveReportRecipients(state: ServiceState, params: ResolveReportRecipientsQueryV1) {
  const scopes = new Map(state.repository.listScopes().map(s => [s.id, s]))
  const lineage = scopeLineage(scopes, params.scopeId)
  const participantIds = new Set(state.repository.listParticipants().map(p => p.id))
  const relations = state.repository.listRelations()
  const activeGrants = state.repository.listGrants({ now: state.now() })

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

function runQuery(state: ServiceState, name: string, params?: unknown): unknown {
  switch (name) {
    case 'participants': return state.repository.listParticipants(params as ParticipantsQueryV1 | undefined)
    case 'scopes': return state.repository.listScopes()
    case 'relations': return state.repository.listRelations(params as RelationsQueryV1 | undefined)
    case 'bindings': return state.repository.listBindings(params as BindingsQueryV1 | undefined)
    case 'grants': return state.repository.listGrants(params as GrantsQueryV1 | undefined)
    case 'audit': return state.repository.listAudit(params as AuditQueryV1 | undefined)
    case 'explainAuthority': return runExplainAuthority(state, params as ExplainAuthorityQueryV1)
    case 'resolveReportRecipients': return runResolveReportRecipients(state, params as ResolveReportRecipientsQueryV1)
    case 'verifyCallerBinding': return state.repository.verifyCallerBinding(params as CallerBindingV1)
    default: throw new OrganizationError('INVALID', `unknown organization query: ${name}`)
  }
}

function authorizeBindEndpoint(state: ServiceState, req: BindEndpointRequestV1): void {
  const decision = runExplainAuthority(state, {
    caller: req.caller,
    action: 'org.bindEndpoint',
    scopeId: DEFAULT_PERSONAL_SCOPE_ID,
    resourceRef: req.participantId,
    targetParticipantId: req.participantId,
  })
  if (!decision.allowed) {
    throw new OrganizationError('FORBIDDEN', `caller ${req.caller.participantId} denied org.bindEndpoint for ${req.participantId}`, {
      auditId: decision.auditId,
      reason: decision.reason,
    })
  }
  // B1: non-owner with broad org.bindEndpoint cannot bind endpoints onto another participant (especially owner)
  // unless it holds an explicit resource-scoped allow grant targeting that exact participant.
  if (req.caller.participantId !== DEFAULT_OWNER_PARTICIPANT_ID && req.participantId !== req.caller.participantId) {
    if (req.participantId === DEFAULT_OWNER_PARTICIPANT_ID) {
      throw new OrganizationError('FORBIDDEN', 'non-owner cannot bind an endpoint to owner')
    }
    const grants = state.repository.listGrants({ principalId: req.caller.participantId, now: state.now() })
    const hasTargetedGrant = grants.some(
      g => g.effect === 'allow' && g.capability === 'org.bindEndpoint' && g.resourceRef === req.participantId,
    )
    if (!hasTargetedGrant) {
      throw new OrganizationError('FORBIDDEN', `caller ${req.caller.participantId} lacks authority over participant ${req.participantId}`)
    }
  }
}

function runCommand(state: ServiceState, name: string, params: unknown): unknown {
  switch (name) {
    case 'commit': {
      const req = params as OrganizationCommitRequestV1
      authorizeCommitChanges(state, req)
      const receipt = state.repository.commit(req)
      if (!receipt.deduplicated) emitEvent(state, { kind: 'committed', organizationRevision: receipt.organizationRevision, requestId: receipt.requestId })
      return receipt
    }
    case 'bindEndpoint': {
      const req = params as BindEndpointRequestV1
      authorizeBindEndpoint(state, req)
      const binding = state.repository.bindEndpoint(req)
      emitEvent(state, { kind: 'endpointBound', binding })
      return binding
    }
    case 'revoke': {
      const req = params as RevokeRequestV1
      if (req.target.kind === 'grant' && req.caller.participantId !== DEFAULT_OWNER_PARTICIPANT_ID) {
        throw new OrganizationError('FORBIDDEN', 'only the authorized owner may revoke grants')
      }
      assertAuthorized(state, req.caller, 'org.revoke', DEFAULT_PERSONAL_SCOPE_ID)
      const receipt = state.repository.revoke(req)
      if (!receipt.deduplicated && receipt.revoked) emitEvent(state, { kind: 'revoked', target: req.target })
      return receipt
    }
    default: throw new OrganizationError('INVALID', `unknown organization command: ${name}`)
  }
}

/** Create an `OrganizationServiceV1` backed by `OrganizationRepository`. */
export function createOrganizationService(options: OrganizationServiceOptions): OrganizationServiceV1 {
  const state: ServiceState = {
    repository: options.repository,
    now: options.clock ?? (() => Date.now()),
    policies: new Map(),
    listeners: new Set(),
  }

  return {
    async query(name: string, params?: unknown): Promise<never> {
      return withSqliteErrorMapping(() => runQuery(state, name, params)) as never
    },
    async command(name: string, params: unknown): Promise<never> {
      return withSqliteErrorMapping(() => runCommand(state, name, params)) as never
    },
    register(kind: 'policy', policy: OrganizationPolicyV1): Disposer {
      if (kind !== 'policy') throw new OrganizationError('INVALID', `unsupported registration kind: ${String(kind)}`)
      if (state.policies.has(policy.id)) throw new OrganizationError('CONFLICT', `policy already registered: ${policy.id}`)
      state.policies.set(policy.id, policy)
      let disposed = false
      return () => {
        if (!disposed) {
          disposed = true
          state.policies.delete(policy.id)
        }
      }
    },
    subscribe(listener: (event: OrganizationEventV1) => void): Disposer {
      state.listeners.add(listener)
      let disposed = false
      return () => {
        if (!disposed) {
          disposed = true
          state.listeners.delete(listener)
        }
      }
    },
  }
}
