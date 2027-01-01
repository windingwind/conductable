/**
 * Pure graph algorithms for `@conductable/organization`.
 *
 * Handles arbitrary-depth cycle detection for scopes and per-scope management
 * hierarchies, management ancestry checks, and deterministic report-recipient
 * resolution (spec pp.18-19). No database or I/O dependencies.
 */
import type {
  ParticipantId,
  RelationRecordV1,
  ReportResolutionResultV1,
  ScopeId,
  ScopeRecordV1,
} from '@conductable/api-v1/organization'

/** Directed management edge: `managerId` manages `memberId` inside `scopeId`. */
export interface ManagesEdge {
  readonly scopeId: ScopeId
  readonly managerId: ParticipantId
  readonly memberId: ParticipantId
}

/** Return true if setting `scopeId`'s parent to `parentUnitId` would introduce a cycle. */
export function wouldCreateScopeCycle(
  scopes: ReadonlyMap<ScopeId, ScopeRecordV1>,
  scopeId: ScopeId,
  parentUnitId: ScopeId,
): boolean {
  let cursor: ScopeId | undefined = parentUnitId
  const visited = new Set<ScopeId>()
  while (cursor !== undefined) {
    if (cursor === scopeId) return true
    if (visited.has(cursor)) return true
    visited.add(cursor)
    cursor = scopes.get(cursor)?.parentUnitId
  }
  return false
}

/** Return `[scopeId, parent, grandparent, ...]` ordered nearest-scope-first. */
export function scopeLineage(scopes: ReadonlyMap<ScopeId, ScopeRecordV1>, scopeId: ScopeId): ScopeId[] {
  const result: ScopeId[] = []
  const visited = new Set<ScopeId>()
  let cursor: ScopeId | undefined = scopeId
  while (cursor !== undefined && !visited.has(cursor)) {
    visited.add(cursor)
    result.push(cursor)
    cursor = scopes.get(cursor)?.parentUnitId
  }
  return result
}

/**
 * Return true if assigning `managerId` as manager of `memberId` in `scopeId`
 * would create a cycle in that scope's management graph.
 */
export function wouldCreateManagementCycle(
  edges: readonly ManagesEdge[],
  scopeId: ScopeId,
  memberId: ParticipantId,
  managerId: ParticipantId,
): boolean {
  if (memberId === managerId) return true
  const managerOf = new Map<ParticipantId, ParticipantId>()
  for (const edge of edges) {
    if (edge.scopeId === scopeId) managerOf.set(edge.memberId, edge.managerId)
  }
  let cursor: ParticipantId | undefined = managerId
  const visited = new Set<ParticipantId>()
  while (cursor !== undefined) {
    if (cursor === memberId) return true
    if (visited.has(cursor)) return true
    visited.add(cursor)
    cursor = managerOf.get(cursor)
  }
  return false
}

/** Return true if `managerId` directly or transitively manages `targetId` within `scopeId`. */
export function isManagerOf(
  edges: readonly ManagesEdge[],
  scopeId: ScopeId,
  managerId: ParticipantId,
  targetId: ParticipantId,
): boolean {
  if (managerId === targetId) return false
  const managerOf = new Map<ParticipantId, ParticipantId>()
  for (const edge of edges) {
    if (edge.scopeId === scopeId) managerOf.set(edge.memberId, edge.managerId)
  }
  let cursor = managerOf.get(targetId)
  const visited = new Set<ParticipantId>()
  while (cursor !== undefined && !visited.has(cursor)) {
    if (cursor === managerId) return true
    visited.add(cursor)
    cursor = managerOf.get(cursor)
  }
  return false
}

/** Input to deterministic report-recipient resolution (spec p.19). */
export interface ReportResolutionInput {
  readonly scopes: ReadonlyMap<ScopeId, ScopeRecordV1>
  readonly relations: readonly RelationRecordV1[]
  readonly scopeId: ScopeId
  readonly subjectParticipantId: ParticipantId
  readonly eventCategory?: string
  readonly taskRequesterId?: ParticipantId
  readonly taskExplicitRecipients?: readonly ParticipantId[]
  /** Optional predicate filtering candidates for existence and read authorization. */
  readonly isAuthorizedRecipient?: (participantId: ParticipantId) => boolean
}

function matchesCategory(rel: RelationRecordV1, eventCategory?: string): boolean {
  const ruleCat = rel.metadata?.eventCategory
  if (typeof ruleCat !== 'string' || ruleCat.length === 0) return true
  return eventCategory === ruleCat
}

function routePriority(rel: RelationRecordV1): number {
  return typeof rel.metadata?.priority === 'number' ? rel.metadata.priority : 0
}

function sortRoutes(routes: readonly RelationRecordV1[]): RelationRecordV1[] {
  return routes.toSorted((a, b) => {
    const prioDiff = routePriority(b) - routePriority(a)
    if (prioDiff !== 0) return prioDiff
    return a.to.localeCompare(b.to)
  })
}

function addAuthorizedUnique(
  target: ParticipantId[],
  seen: Set<ParticipantId>,
  id: ParticipantId,
  isAuthorized?: (participantId: ParticipantId) => boolean,
): void {
  if (isAuthorized && !isAuthorized(id)) return
  if (!seen.has(id)) {
    seen.add(id)
    target.push(id)
  }
}

/**
 * Resolve report recipients deterministically per spec p.19:
 * 1. Mandatory human-review routes (cannot be overridden)
 * 2. Task explicit report recipients
 * 3. Scope report routes (nearest scope first, sorted by priority DESC then stable ID ASC)
 * 4. Task requester
 * 5. Primary manager of subject in scope lineage
 * Candidates are filtered for existence and authorization before selecting fallbacks;
 * returns `deadLetter: true` when no authorized recipient matches (never silently drops).
 */
export function resolveReportRecipients(input: ReportResolutionInput): ReportResolutionResultV1 {
  const lineage = scopeLineage(input.scopes, input.scopeId)
  const recipients: ParticipantId[] = []
  const seen = new Set<ParticipantId>()
  const reasons: string[] = []
  const add = (id: ParticipantId) => addAuthorizedUnique(recipients, seen, id, input.isAuthorizedRecipient)

  const matchingRoutes = (scopeId: ScopeId, mandatoryOnly: boolean): RelationRecordV1[] =>
    sortRoutes(
      input.relations.filter(
        r =>
          r.kind === 'reportsRoute'
          && r.scopeId === scopeId
          && r.from === input.subjectParticipantId
          && matchesCategory(r, input.eventCategory)
          && Boolean(r.metadata?.mandatoryHumanReview) === mandatoryOnly,
      ),
    )

  for (const sId of lineage) {
    for (const rel of matchingRoutes(sId, true)) {
      const before = recipients.length
      add(rel.to)
      if (recipients.length > before) reasons.push(`mandatory-human-review:${sId}`)
    }
  }
  if (input.taskExplicitRecipients && input.taskExplicitRecipients.length > 0) {
    const before = recipients.length
    for (const id of input.taskExplicitRecipients) add(id)
    if (recipients.length > before) reasons.push('task-explicit')
  }
  for (const sId of lineage) {
    const before = recipients.length
    for (const rel of matchingRoutes(sId, false)) add(rel.to)
    if (recipients.length > before) reasons.push(`scope-route:${sId}`)
  }
  if (recipients.length === 0 && input.taskRequesterId) {
    add(input.taskRequesterId)
    if (recipients.length > 0) reasons.push('task-requester')
  }
  if (recipients.length === 0) {
    for (const sId of lineage) {
      const mgr = input.relations.find(r => r.kind === 'manages' && r.scopeId === sId && r.to === input.subjectParticipantId)
      if (mgr) {
        add(mgr.from)
        if (recipients.length > 0) {
          reasons.push(`primary-manager:${sId}`)
          break
        }
      }
    }
  }
  if (recipients.length === 0) {
    return { recipients: [], deadLetter: true, reason: 'no-authorized-recipient' }
  }
  return { recipients, deadLetter: false, reason: reasons.join(',') }
}
