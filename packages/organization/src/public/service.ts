/**
 * Public v1 facade implementing `OrganizationServiceV1`.
 *
 * Bridges `@conductable/api-v1/organization` queries, commands, policy
 * registrations, and post-commit event subscriptions onto `OrganizationRepository`.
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
  OrganizationCommitRequestV1,
  OrganizationEventV1,
  OrganizationPolicyV1,
  OrganizationServiceV1,
  ParticipantsQueryV1,
  RelationsQueryV1,
  ResolveReportRecipientsQueryV1,
  RevokeRequestV1,
} from '@conductable/api-v1/organization'
import { evaluateAuthority } from '../domain/authority.js'
import { OrganizationError } from '../domain/errors.js'
import { resolveReportRecipients } from '../domain/graph.js'
import { DEFAULT_PERSONAL_SCOPE_ID, type OrganizationRepository } from '../domain/repository.js'

/** Options for constructing the v1 organization facade. */
export interface OrganizationServiceOptions {
  readonly repository: OrganizationRepository
  readonly clock?: () => number
}

/** Create an `OrganizationServiceV1` backed by `OrganizationRepository`. */
export function createOrganizationService(options: OrganizationServiceOptions): OrganizationServiceV1 {
  const { repository } = options
  const now = options.clock ?? (() => Date.now())
  const policies = new Map<string, OrganizationPolicyV1>()
  const listeners = new Set<(event: OrganizationEventV1) => void>()

  function emit(event: OrganizationEventV1): void {
    for (const listener of listeners) listener(event)
  }

  function explainAuthority(params: ExplainAuthorityQueryV1): AuthorityDecisionV1 {
    const ts = params.now ?? now()
    const scopes = new Map(repository.listScopes().map(s => [s.id, s]))
    const managesEdges = repository
      .listRelations({ kind: 'manages' })
      .map(r => ({ scopeId: r.scopeId, managerId: r.from, memberId: r.to }))
    const outcome = evaluateAuthority({
      caller: params.caller,
      callerBindingActive: repository.verifyCallerBinding(params.caller),
      action: params.action,
      scopeId: params.scopeId,
      ...(params.resourceRef !== undefined ? { resourceRef: params.resourceRef } : {}),
      ...(params.targetParticipantId !== undefined ? { targetParticipantId: params.targetParticipantId } : {}),
      scopes,
      grants: repository.listGrants({ includeExpired: true }),
      managesEdges,
      policies: [...policies.values()],
      now: ts,
    })
    const audit = repository.recordAudit({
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

  function assertAuthorized(caller: CallerBindingV1, action: string, scopeId: string): void {
    const decision = explainAuthority({ caller, action, scopeId })
    if (!decision.allowed) {
      throw new OrganizationError('FORBIDDEN', `caller ${caller.participantId} denied ${action} in ${scopeId}: ${decision.reason}`, {
        auditId: decision.auditId,
        reason: decision.reason,
      })
    }
  }

  const service: OrganizationServiceV1 = {
    async query(name: string, params?: unknown): Promise<never> {
      switch (name) {
        case 'participants': return repository.listParticipants(params as ParticipantsQueryV1 | undefined) as never
        case 'scopes': return repository.listScopes() as never
        case 'relations': return repository.listRelations(params as RelationsQueryV1 | undefined) as never
        case 'bindings': return repository.listBindings(params as BindingsQueryV1 | undefined) as never
        case 'grants': return repository.listGrants(params as GrantsQueryV1 | undefined) as never
        case 'audit': return repository.listAudit(params as AuditQueryV1 | undefined) as never
        case 'explainAuthority': return explainAuthority(params as ExplainAuthorityQueryV1) as never
        case 'resolveReportRecipients': {
          const p = params as ResolveReportRecipientsQueryV1
          const scopes = new Map(repository.listScopes().map(s => [s.id, s]))
          return resolveReportRecipients({ ...p, scopes, relations: repository.listRelations() }) as never
        }
        case 'verifyCallerBinding': return repository.verifyCallerBinding(params as CallerBindingV1) as never
        default: throw new OrganizationError('INVALID', `unknown organization query: ${name}`)
      }
    },

    async command(name: string, params: unknown): Promise<never> {
      switch (name) {
        case 'commit': {
          const req = params as OrganizationCommitRequestV1
          assertAuthorized(req.caller, 'org.commit', DEFAULT_PERSONAL_SCOPE_ID)
          const receipt = repository.commit(req)
          if (!receipt.deduplicated) emit({ kind: 'committed', organizationRevision: receipt.organizationRevision, requestId: receipt.requestId })
          return receipt as never
        }
        case 'bindEndpoint': {
          const req = params as BindEndpointRequestV1
          assertAuthorized(req.caller, 'org.bindEndpoint', DEFAULT_PERSONAL_SCOPE_ID)
          const binding = repository.bindEndpoint(req)
          emit({ kind: 'endpointBound', binding })
          return binding as never
        }
        case 'revoke': {
          const req = params as RevokeRequestV1
          assertAuthorized(req.caller, 'org.revoke', DEFAULT_PERSONAL_SCOPE_ID)
          const receipt = repository.revoke(req)
          if (!receipt.deduplicated && receipt.revoked) emit({ kind: 'revoked', target: req.target })
          return receipt as never
        }
        default: throw new OrganizationError('INVALID', `unknown organization command: ${name}`)
      }
    },

    register(kind: 'policy', policy: OrganizationPolicyV1): Disposer {
      if (kind !== 'policy') throw new OrganizationError('INVALID', `unsupported registration kind: ${String(kind)}`)
      if (policies.has(policy.id)) throw new OrganizationError('CONFLICT', `policy already registered: ${policy.id}`)
      policies.set(policy.id, policy)
      let disposed = false
      return () => {
        if (!disposed) {
          disposed = true
          policies.delete(policy.id)
        }
      }
    },

    subscribe(listener: (event: OrganizationEventV1) => void): Disposer {
      listeners.add(listener)
      let disposed = false
      return () => {
        if (!disposed) {
          disposed = true
          listeners.delete(listener)
        }
      }
    },
  }

  return service
}
