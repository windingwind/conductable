/**
 * Pure, deterministic preview / diff / conflict engine for organization templates
 * (ADR-0015 §§1, 3, 4, 7; R06, R07, E06).
 *
 * Never mutates SQLite, never wakes agents, never mints credentials, and preserves
 * user renames, additions, and revocations/removals while reporting structural and
 * grant contradictions as explicit non-overwritable `TemplateConflictV1` entries.
 */
import { createHash } from 'node:crypto'
import { toIsoTimestamp } from '@conductable/api-v1/common'
import {
  validateOrganizationTemplate,
  type GrantRecordV1,
  type OrganizationEditV1,
  type OrganizationTemplateV1,
  type ParticipantId,
  type ParticipantRecordV1,
  type RelationRecordV1,
  type ScopeId,
  type ScopeRecordV1,
  type TemplateConflictV1,
  type TemplateDiffEntryV1,
  type TemplatePreviewInputV1,
  type TemplatePreviewResultV1,
} from '@conductable/api-v1/organization'
import { OrganizationError } from '../errors.js'
import { wouldCreateManagementCycle, wouldCreateScopeCycle, type ManagesEdge } from '../graph.js'
import { DEFAULT_OWNER_PARTICIPANT_ID } from '../repository.js'
import { getBuiltinTemplate } from './builtins.js'

/** Read-only snapshot of current organization state passed to `previewOrganizationTemplate`. */
export interface TemplatePreviewSnapshot {
  readonly organizationRevision: number
  readonly participants: ReadonlyMap<ParticipantId, ParticipantRecordV1>
  readonly scopes: ReadonlyMap<ScopeId, ScopeRecordV1>
  readonly relations: readonly RelationRecordV1[]
  readonly activeGrants: readonly GrantRecordV1[]
  /** Keys of memberships/grants previously created by this template (used to preserve user revocations/removals). */
  readonly previouslyManagedEntities: ReadonlySet<string>
  /** Registered in-process `AuthorityPolicyV1` IDs. */
  readonly registeredAuthorityPolicies: ReadonlySet<string>
  /** Predicate checking whether the bound caller has `organization.read` over an explicitly bound participant. */
  readonly canReadParticipant: (participantId: ParticipantId) => boolean
}

/** Preview result paired with the deterministic keys of newly managed entities for `applied_templates`. */
export interface ComputedTemplatePlan {
  readonly preview: TemplatePreviewResultV1
  readonly managedEntityKeys: readonly string[]
}

/** Deterministic key for tracking a template-created membership across re-applies. */
export function membershipEntityKey(scopeId: ScopeId, participantId: ParticipantId): string {
  return `membership:${scopeId}:${participantId}`
}

/** Deterministic key for tracking a template-created grant across re-applies. */
export function grantEntityKey(
  scopeId: ScopeId,
  principalId: ParticipantId,
  capability: string,
  resourceRef: string | undefined,
  effect: 'allow' | 'deny',
): string {
  return `grant:${scopeId}:${principalId}:${capability}:${resourceRef ?? ''}:${effect}`
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(canonicalize)
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(value as Record<string, unknown>).toSorted()) {
    const v = (value as Record<string, unknown>)[key]
    if (v !== undefined) sorted[key] = canonicalize(v)
  }
  return sorted
}

function computePlanDigest(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(payload))).digest('hex')
}

/** Resolve and validate the target `OrganizationTemplateV1` from `templateId` or inline `template`. */
export function resolveTemplateInput(input: Pick<TemplatePreviewInputV1, 'templateId' | 'template'>): OrganizationTemplateV1 {
  const hasId = input.templateId !== undefined
  const hasInline = input.template !== undefined
  if (hasId === hasInline) {
    throw new OrganizationError('INVALID', 'provide exactly one of templateId or template')
  }
  if (input.templateId !== undefined) {
    const builtin = getBuiltinTemplate(input.templateId)
    if (!builtin) throw new OrganizationError('NOT_FOUND', `unknown built-in template: ${input.templateId}`)
    return builtin
  }
  const validated = validateOrganizationTemplate(input.template)
  if (!validated.ok) throw new OrganizationError(validated.error.code, validated.error.message, validated.error.detail)
  return validated.value
}

/** Compute a pure, deterministic preview plan (`TemplatePreviewResultV1`) against `snapshot`. */
export function previewOrganizationTemplate(
  template: OrganizationTemplateV1,
  input: TemplatePreviewInputV1,
  snapshot: TemplatePreviewSnapshot,
): ComputedTemplatePlan {
  const conflicts: TemplateConflictV1[] = []
  const warnings: string[] = []
  const diff: TemplateDiffEntryV1[] = []
  const changes: OrganizationEditV1[] = []
  const resolvedParticipants: Record<string, ParticipantId> = {}
  const resolvedProviders: Record<string, string> = {}
  const managedEntityKeys: string[] = []

  // 1. Validate scopes and detect cycles / parent mismatches
  const virtualScopes = new Map<ScopeId, ScopeRecordV1>(snapshot.scopes)
  for (const sc of template.scopes) {
    const existing = snapshot.scopes.get(sc.scopeId)
    if (existing) {
      if ((existing.parentUnitId ?? undefined) !== (sc.parentUnitId ?? undefined)) {
        const conflict: TemplateConflictV1 = {
          code: 'parent-scope-mismatch',
          path: `scopes.${sc.scopeId}`,
          message: `scope '${sc.scopeId}' has parentUnitId '${existing.parentUnitId ?? ''}', template expects '${sc.parentUnitId ?? ''}'`,
          existing: existing.parentUnitId ?? '',
          desired: sc.parentUnitId ?? '',
        }
        conflicts.push(conflict)
        diff.push({ action: 'conflict', summary: conflict.message, conflict })
      } else if (existing.name !== sc.name) {
        diff.push({ action: 'keep-user-edit', summary: `preserve user-edited scope name '${existing.name}' for '${sc.scopeId}'` })
      } else {
        diff.push({ action: 'unchanged', summary: `scope '${sc.scopeId}' already exists` })
      }
      continue
    }
    if (sc.parentUnitId !== undefined && wouldCreateScopeCycle(virtualScopes, sc.scopeId, sc.parentUnitId)) {
      const conflict: TemplateConflictV1 = {
        code: 'cycle-detected',
        path: `scopes.${sc.scopeId}`,
        message: `scope '${sc.scopeId}' with parent '${sc.parentUnitId}' would introduce a cycle`,
      }
      conflicts.push(conflict)
      diff.push({ action: 'conflict', summary: conflict.message, conflict })
      continue
    }
    const edit: OrganizationEditV1 = {
      kind: 'createScope',
      id: sc.scopeId,
      name: sc.name,
      ...(sc.parentUnitId !== undefined ? { parentUnitId: sc.parentUnitId } : {}),
      ...(sc.workspaceRef !== undefined ? { workspaceRef: sc.workspaceRef } : {}),
    }
    virtualScopes.set(sc.scopeId, {
      id: sc.scopeId,
      name: sc.name,
      ...(sc.parentUnitId !== undefined ? { parentUnitId: sc.parentUnitId } : {}),
      ...(sc.workspaceRef !== undefined ? { workspaceRef: sc.workspaceRef } : {}),
      rev: 1,
      createdAt: toIsoTimestamp(0),
      updatedAt: toIsoTimestamp(0),
    })
    changes.push(edit)
    diff.push({ action: 'create', summary: `create scope '${sc.scopeId}' (${sc.name})`, edit })
  }

  // 2. Resolve participants and advisory provider refs
  const availableProviders = input.availableProviders ? new Set(input.availableProviders) : undefined
  const participantBindings = input.participantBindings ?? {}
  const providerBindings = input.providerBindings ?? {}

  for (const role of template.roles) {
    const explicitBinding = participantBindings[role.roleKey]
    if (role.roleKey === 'owner') {
      const targetId = explicitBinding ?? DEFAULT_OWNER_PARTICIPANT_ID
      if (targetId !== DEFAULT_OWNER_PARTICIPANT_ID || !snapshot.participants.has(DEFAULT_OWNER_PARTICIPANT_ID)) {
        const conflict: TemplateConflictV1 = {
          code: 'unresolved-participant',
          path: `roles.${role.roleKey}`,
          message: `role 'owner' must resolve to the existing local owner participant`,
        }
        conflicts.push(conflict)
        diff.push({ action: 'conflict', summary: conflict.message, conflict })
        continue
      }
      resolvedParticipants[role.roleKey] = DEFAULT_OWNER_PARTICIPANT_ID
      diff.push({ action: 'unchanged', summary: `role 'owner' bound to local owner '${DEFAULT_OWNER_PARTICIPANT_ID}'` })
    } else if (explicitBinding !== undefined) {
      const existing = snapshot.participants.get(explicitBinding)
      // Collapse nonexistent or unreadable participants into one generic diagnostic (no cross-scope existence/kind oracle).
      if (!existing || !snapshot.canReadParticipant(explicitBinding)) {
        const conflict: TemplateConflictV1 = {
          code: 'unresolved-participant',
          path: `roles.${role.roleKey}`,
          message: `participant binding '${explicitBinding}' for role '${role.roleKey}' could not be resolved`,
        }
        conflicts.push(conflict)
        diff.push({ action: 'conflict', summary: conflict.message, conflict })
        continue
      }
      if (existing.kind !== role.participantKind) {
        const conflict: TemplateConflictV1 = {
          code: 'participant-kind-mismatch',
          path: `roles.${role.roleKey}`,
          message: `participant '${explicitBinding}' has kind '${existing.kind}', template role '${role.roleKey}' requires '${role.participantKind}'`,
          existing: existing.kind,
          desired: role.participantKind,
        }
        conflicts.push(conflict)
        diff.push({ action: 'conflict', summary: conflict.message, conflict })
        continue
      }
      resolvedParticipants[role.roleKey] = existing.id
      diff.push({
        action: existing.name !== role.displayName ? 'keep-user-edit' : 'unchanged',
        summary: `role '${role.roleKey}' bound to existing participant '${existing.id}'`,
      })
    } else {
      const pid = role.defaultParticipantId ?? `tpl:${template.id}:${role.roleKey}`
      const existing = snapshot.participants.get(pid)
      if (existing) {
        if (existing.kind !== role.participantKind) {
          const conflict: TemplateConflictV1 = {
            code: 'participant-kind-mismatch',
            path: `roles.${role.roleKey}`,
            message: `participant '${pid}' has kind '${existing.kind}', template role '${role.roleKey}' requires '${role.participantKind}'`,
            existing: existing.kind,
            desired: role.participantKind,
          }
          conflicts.push(conflict)
          diff.push({ action: 'conflict', summary: conflict.message, conflict })
          continue
        }
        resolvedParticipants[role.roleKey] = pid
        if (existing.name !== role.displayName) {
          diff.push({ action: 'keep-user-edit', summary: `preserve user-edited participant name '${existing.name}' for '${pid}'` })
        } else {
          diff.push({ action: 'unchanged', summary: `participant '${pid}' already exists` })
        }
      } else {
        resolvedParticipants[role.roleKey] = pid
        const edit: OrganizationEditV1 = {
          kind: 'createParticipant',
          id: pid,
          participantKind: role.participantKind,
          name: role.displayName,
        }
        changes.push(edit)
        diff.push({ action: 'create', summary: `create ${role.participantKind} participant '${pid}' (${role.displayName})`, edit })
      }
    }

    const desiredProvider = providerBindings[role.roleKey] ?? role.runtimeDefaults?.providerInstanceId
    if (desiredProvider !== undefined) {
      if (availableProviders && !availableProviders.has(desiredProvider)) {
        const conflict: TemplateConflictV1 = {
          code: 'unresolved-provider',
          path: `roles.${role.roleKey}.provider`,
          message: `provider '${desiredProvider}' for role '${role.roleKey}' is not available`,
          desired: desiredProvider,
        }
        conflicts.push(conflict)
        diff.push({ action: 'conflict', summary: conflict.message, conflict })
      } else {
        resolvedProviders[role.roleKey] = desiredProvider
      }
    }
  }

  // 3. Memberships (preserve user removals via previouslyManagedEntities)
  for (const m of template.memberships) {
    const memberId = resolvedParticipants[m.roleKey]
    if (!memberId) continue
    const key = membershipEntityKey(m.scopeId, memberId)
    const exists = snapshot.relations.some(
      r => r.kind === 'memberOf' && r.from === memberId && r.to === m.scopeId && r.scopeId === m.scopeId,
    )
    if (exists) {
      managedEntityKeys.push(key)
      diff.push({ action: 'unchanged', summary: `membership '${memberId}' in '${m.scopeId}' already exists` })
      continue
    }
    if (snapshot.previouslyManagedEntities.has(key)) {
      managedEntityKeys.push(key)
      diff.push({ action: 'keep-user-edit', summary: `preserve user removal of '${memberId}' from '${m.scopeId}'` })
      continue
    }
    const edit: OrganizationEditV1 = { kind: 'addMember', memberId, scopeId: m.scopeId }
    changes.push(edit)
    managedEntityKeys.push(key)
    diff.push({ action: 'create', summary: `add '${memberId}' to scope '${m.scopeId}'`, edit })
  }

  // 4. Management edges (acyclic; conflicting existing manager never overwritten)
  const virtualManages: ManagesEdge[] = snapshot.relations
    .filter(r => r.kind === 'manages')
    .map(r => ({ scopeId: r.scopeId, managerId: r.from, memberId: r.to }))

  for (const edge of template.managementEdges) {
    const memberId = resolvedParticipants[edge.memberRoleKey]
    const managerId = resolvedParticipants[edge.managerRoleKey]
    if (!memberId || !managerId) continue
    const existing = virtualManages.find(e => e.scopeId === edge.scopeId && e.memberId === memberId)
    if (existing) {
      if (existing.managerId === managerId) {
        diff.push({ action: 'unchanged', summary: `management '${managerId} -> ${memberId}' in '${edge.scopeId}' already exists` })
      } else {
        const conflict: TemplateConflictV1 = {
          code: 'manager-mismatch',
          path: `managementEdges.${edge.scopeId}.${edge.memberRoleKey}`,
          message: `'${memberId}' in '${edge.scopeId}' is already managed by '${existing.managerId}', template wants '${managerId}'`,
          existing: existing.managerId,
          desired: managerId,
        }
        conflicts.push(conflict)
        diff.push({ action: 'conflict', summary: conflict.message, conflict })
      }
      continue
    }
    if (wouldCreateManagementCycle(virtualManages, edge.scopeId, memberId, managerId)) {
      const conflict: TemplateConflictV1 = {
        code: 'cycle-detected',
        path: `managementEdges.${edge.scopeId}.${edge.memberRoleKey}`,
        message: `management edge '${managerId} -> ${memberId}' in '${edge.scopeId}' would create a cycle`,
      }
      conflicts.push(conflict)
      diff.push({ action: 'conflict', summary: conflict.message, conflict })
      continue
    }
    virtualManages.push({ scopeId: edge.scopeId, managerId, memberId })
    const edit: OrganizationEditV1 = { kind: 'setManager', memberId, managerId, scopeId: edge.scopeId }
    changes.push(edit)
    diff.push({ action: 'create', summary: `set manager '${managerId} -> ${memberId}' in '${edge.scopeId}'`, edit })
  }

  // 5. Report routes (independent of management)
  for (const route of template.reportRoutes) {
    const from = resolvedParticipants[route.fromRoleKey]
    const to = resolvedParticipants[route.toRoleKey]
    if (!from || !to) continue
    const exists = snapshot.relations.some(
      r =>
        r.kind === 'reportsRoute' &&
        r.from === from &&
        r.to === to &&
        r.scopeId === route.scopeId &&
        (r.metadata?.['eventCategory'] ?? undefined) === route.eventCategory &&
        (r.metadata?.['mandatoryHumanReview'] ?? false) === (route.mandatoryHumanReview ?? false),
    )
    if (exists) {
      diff.push({ action: 'unchanged', summary: `report route '${from} -> ${to}' in '${route.scopeId}' already exists` })
      continue
    }
    const edit: OrganizationEditV1 = {
      kind: 'addReportRoute',
      from,
      to,
      scopeId: route.scopeId,
      ...(route.eventCategory !== undefined ? { eventCategory: route.eventCategory } : {}),
      ...(route.priority !== undefined ? { priority: route.priority } : {}),
      ...(route.mandatoryHumanReview !== undefined ? { mandatoryHumanReview: route.mandatoryHumanReview } : {}),
    }
    changes.push(edit)
    diff.push({ action: 'create', summary: `add report route '${from} -> ${to}' in '${route.scopeId}'`, edit })
  }

  // 6. Grants (explicit deny/opposite effect -> grant-conflict; previously template-created & user-revoked -> keep-user-edit)
  for (const g of template.grants) {
    const principalId = resolvedParticipants[g.roleKey]
    if (!principalId) continue
    const effect = g.effect ?? 'allow'
    const key = grantEntityKey(g.scopeId, principalId, g.capability, g.resourceRef, effect)
    const matchingGrants = snapshot.activeGrants.filter(
      ag =>
        ag.principalId === principalId &&
        ag.capability === g.capability &&
        ag.scopeId === g.scopeId &&
        (ag.resourceRef ?? undefined) === g.resourceRef,
    )
    const conflicting = matchingGrants.find(ag => ag.effect !== effect)
    if (conflicting) {
      const conflict: TemplateConflictV1 = {
        code: 'grant-conflict',
        path: `grants.${g.scopeId}.${g.roleKey}.${g.capability}`,
        message: `existing '${conflicting.effect}' grant conflicts with template '${effect}' grant for '${principalId}' on '${g.capability}' in '${g.scopeId}'`,
        existing: conflicting.effect,
        desired: effect,
      }
      conflicts.push(conflict)
      diff.push({ action: 'conflict', summary: conflict.message, conflict })
      continue
    }
    if (matchingGrants.some(ag => ag.effect === effect)) {
      managedEntityKeys.push(key)
      diff.push({ action: 'unchanged', summary: `grant '${effect} ${g.capability}' for '${principalId}' in '${g.scopeId}' already exists` })
      continue
    }
    if (snapshot.previouslyManagedEntities.has(key)) {
      managedEntityKeys.push(key)
      diff.push({ action: 'keep-user-edit', summary: `preserve user revocation of '${effect} ${g.capability}' for '${principalId}' in '${g.scopeId}'` })
      continue
    }
    const edit: OrganizationEditV1 = {
      kind: 'grantCapability',
      principalId,
      capability: g.capability,
      scopeId: g.scopeId,
      ...(g.resourceRef !== undefined ? { resourceRef: g.resourceRef } : {}),
      effect,
      ...(g.expiresAt !== undefined ? { expiresAt: g.expiresAt } : {}),
    }
    changes.push(edit)
    managedEntityKeys.push(key)
    diff.push({ action: 'create', summary: `grant '${effect} ${g.capability}' to '${principalId}' in '${g.scopeId}'`, edit })
  }

  // 7. Advisory policy refs check
  if (template.policyRefs) {
    const knownPolicies = new Set<string>([
      ...snapshot.registeredAuthorityPolicies,
      ...(input.availablePolicies ?? []),
    ])
    for (const authPolId of template.policyRefs.authorityPolicyIds ?? []) {
      if (!knownPolicies.has(authPolId)) {
        warnings.push(`policy ref '${authPolId}' is not currently registered`)
      }
    }
    for (const refId of [
      template.policyRefs.escalationPolicyId,
      template.policyRefs.wakeupPolicyId,
      template.policyRefs.endpointPolicyId,
    ]) {
      if (refId !== undefined && input.availablePolicies && !knownPolicies.has(refId)) {
        warnings.push(`policy ref '${refId}' is not currently registered`)
      }
    }
  }

  const planDigest = computePlanDigest({
    templateId: template.id,
    templateRevision: template.revision,
    baseOrganizationRevision: snapshot.organizationRevision,
    resolvedParticipants,
    changes,
  })
  const status = conflicts.length > 0 ? 'conflicts' : changes.length === 0 ? 'already-applied' : 'ready'

  return {
    preview: {
      templateId: template.id,
      templateRevision: template.revision,
      planDigest,
      baseOrganizationRevision: snapshot.organizationRevision,
      status,
      resolvedParticipants,
      resolvedProviders,
      diff,
      changes,
      conflicts,
      warnings,
    },
    managedEntityKeys,
  }
}
