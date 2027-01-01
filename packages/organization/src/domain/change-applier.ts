/**
 * Transactional change-set applier for `@conductable/organization`.
 *
 * Applies each `OrganizationEditV1` variant inside an active SQLite transaction,
 * enforcing scope and management acyclicity, one primary manager per scope,
 * cross-group membership, ISO timestamp validation, and per-entity optimistic CAS.
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isIsoTimestamp, toIsoTimestamp } from '@conductable/api-v1/common'
import type {
  OrganizationEditV1,
  ParticipantId,
  ScopeId,
  ScopeRecordV1,
} from '@conductable/api-v1/organization'
import { OrganizationError } from './errors.js'
import { wouldCreateManagementCycle, wouldCreateScopeCycle, type ManagesEdge } from './graph.js'

/** Context passed while applying a change set inside an open SQLite transaction. */
export interface ApplyContext {
  readonly db: DatabaseSync
  readonly now: number
  readonly actorId: ParticipantId
  readonly refs: Map<string, string>
}

function resolveRef(refs: ReadonlyMap<string, string>, idOrRef: string): string {
  return refs.get(idOrRef) ?? idOrRef
}

function loadScopesMap(db: DatabaseSync): Map<ScopeId, ScopeRecordV1> {
  const rows = db.prepare('SELECT id, name, parent_unit_id, workspace_ref, rev, created_at, updated_at FROM scopes').all() as Array<{
    id: string; name: string; parent_unit_id: string | null; workspace_ref: string | null; rev: number; created_at: number; updated_at: number
  }>
  const map = new Map<ScopeId, ScopeRecordV1>()
  for (const r of rows) {
    map.set(r.id, {
      id: r.id,
      name: r.name,
      ...(r.parent_unit_id !== null ? { parentUnitId: r.parent_unit_id } : {}),
      ...(r.workspace_ref !== null ? { workspaceRef: r.workspace_ref } : {}),
      rev: r.rev,
      createdAt: toIsoTimestamp(r.created_at),
      updatedAt: toIsoTimestamp(r.updated_at),
    })
  }
  return map
}

function loadManagesEdges(db: DatabaseSync, scopeId: ScopeId): ManagesEdge[] {
  const rows = db
    .prepare("SELECT scope_id, from_id, to_id FROM relations WHERE scope_id = ? AND kind = 'manages'")
    .all(scopeId) as Array<{ scope_id: string; from_id: string; to_id: string }>
  return rows.map(r => ({ scopeId: r.scope_id, managerId: r.from_id, memberId: r.to_id }))
}

const VALID_PARTICIPANT_KINDS = new Set(['agent', 'human', 'service'])
const VALID_GRANT_EFFECTS = new Set(['allow', 'deny'])

function applyCreateParticipant(ctx: ApplyContext, c: Extract<OrganizationEditV1, { kind: 'createParticipant' }>): void {
  const id = c.id ?? `p_${randomUUID()}`
  if (!VALID_PARTICIPANT_KINDS.has(c.participantKind)) {
    throw new OrganizationError('INVALID', `invalid participantKind: ${String(c.participantKind)}`)
  }
  if (typeof c.name !== 'string' || c.name.trim().length === 0) {
    throw new OrganizationError('INVALID', 'participant name must not be empty')
  }
  ctx.db
    .prepare('INSERT INTO participants (id, kind, name, rev, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)')
    .run(id, c.participantKind, c.name, ctx.now, ctx.now)
  if (c.ref) ctx.refs.set(c.ref, id)
}

function applyUpdateParticipant(ctx: ApplyContext, c: Extract<OrganizationEditV1, { kind: 'updateParticipant' }>): void {
  const id = resolveRef(ctx.refs, c.id)
  const res = ctx.db
    .prepare('UPDATE participants SET name = ?, rev = rev + 1, updated_at = ? WHERE id = ? AND rev = ?')
    .run(c.name, ctx.now, id, c.expectedRevision)
  if (Number(res.changes) === 0) {
    throw new OrganizationError('CONFLICT', `participant revision conflict for ${id}`, { id, expectedRevision: c.expectedRevision })
  }
}

function applyCreateScope(ctx: ApplyContext, c: Extract<OrganizationEditV1, { kind: 'createScope' }>): void {
  const id = c.id ?? `s_${randomUUID()}`
  const parentId = c.parentUnitId !== undefined ? resolveRef(ctx.refs, c.parentUnitId) : null
  if (parentId !== null) {
    const scopes = loadScopesMap(ctx.db)
    if (!scopes.has(parentId)) throw new OrganizationError('NOT_FOUND', `parent scope not found: ${parentId}`)
    if (wouldCreateScopeCycle(scopes, id, parentId)) {
      throw new OrganizationError('CONFLICT', `scope parent cycle detected for ${id}`)
    }
  }
  ctx.db
    .prepare('INSERT INTO scopes (id, name, parent_unit_id, workspace_ref, rev, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)')
    .run(id, c.name, parentId, c.workspaceRef ?? null, ctx.now, ctx.now)
  if (c.ref) ctx.refs.set(c.ref, id)
}

function applySetManager(ctx: ApplyContext, c: Extract<OrganizationEditV1, { kind: 'setManager' }>): void {
  const memberId = resolveRef(ctx.refs, c.memberId)
  const managerId = resolveRef(ctx.refs, c.managerId)
  const scopeId = resolveRef(ctx.refs, c.scopeId)
  const edges = loadManagesEdges(ctx.db, scopeId)
  if (wouldCreateManagementCycle(edges, scopeId, memberId, managerId)) {
    throw new OrganizationError('CONFLICT', `management cycle rejected in scope ${scopeId}`, { scopeId, memberId, managerId })
  }
  const existing = ctx.db
    .prepare("SELECT id, rev FROM relations WHERE scope_id = ? AND kind = 'manages' AND to_id = ?")
    .get(scopeId, memberId) as { id: string; rev: number } | undefined
  if (existing) {
    if (c.expectedRevision !== undefined && existing.rev !== c.expectedRevision) {
      throw new OrganizationError('CONFLICT', `manager relation revision conflict for ${memberId}`, { expectedRevision: c.expectedRevision })
    }
    ctx.db.prepare('UPDATE relations SET from_id = ?, rev = rev + 1 WHERE id = ?').run(managerId, existing.id)
    return
  }
  ctx.db
    .prepare("INSERT INTO relations (id, from_id, kind, to_id, scope_id, rev, metadata_json, created_at) VALUES (?, ?, 'manages', ?, ?, 1, NULL, ?)")
    .run(`rel_${randomUUID()}`, managerId, memberId, scopeId, ctx.now)
}

function applyAddMember(ctx: ApplyContext, c: Extract<OrganizationEditV1, { kind: 'addMember' }>): void {
  const memberId = resolveRef(ctx.refs, c.memberId)
  const scopeId = resolveRef(ctx.refs, c.scopeId)
  const exists = ctx.db
    .prepare("SELECT id FROM relations WHERE from_id = ? AND kind = 'memberOf' AND scope_id = ?")
    .get(memberId, scopeId)
  if (exists) return
  ctx.db
    .prepare("INSERT INTO relations (id, from_id, kind, to_id, scope_id, rev, metadata_json, created_at) VALUES (?, ?, 'memberOf', ?, ?, 1, NULL, ?)")
    .run(`rel_${randomUUID()}`, memberId, scopeId, scopeId, ctx.now)
}

function applyAddReportRoute(ctx: ApplyContext, c: Extract<OrganizationEditV1, { kind: 'addReportRoute' }>): void {
  const fromId = resolveRef(ctx.refs, c.from)
  const toId = resolveRef(ctx.refs, c.to)
  const scopeId = resolveRef(ctx.refs, c.scopeId)
  const metadata = {
    ...(c.eventCategory !== undefined ? { eventCategory: c.eventCategory } : {}),
    ...(c.priority !== undefined ? { priority: c.priority } : {}),
    ...(c.mandatoryHumanReview !== undefined ? { mandatoryHumanReview: c.mandatoryHumanReview } : {}),
  }
  ctx.db
    .prepare("INSERT INTO relations (id, from_id, kind, to_id, scope_id, rev, metadata_json, created_at) VALUES (?, ?, 'reportsRoute', ?, ?, 1, ?, ?)")
    .run(`rel_${randomUUID()}`, fromId, toId, scopeId, JSON.stringify(metadata), ctx.now)
}

function applyGrantCapability(ctx: ApplyContext, c: Extract<OrganizationEditV1, { kind: 'grantCapability' }>): void {
  const id = c.id ?? `gr_${randomUUID()}`
  const effect = c.effect ?? 'allow'
  if (!VALID_GRANT_EFFECTS.has(effect)) throw new OrganizationError('INVALID', `invalid grant effect: ${String(effect)}`)
  if (typeof c.capability !== 'string' || c.capability.trim().length === 0) {
    throw new OrganizationError('INVALID', 'grant capability must not be empty')
  }
  let expiresAtMs: number | null = null
  if (c.expiresAt !== undefined) {
    if (!isIsoTimestamp(c.expiresAt)) throw new OrganizationError('INVALID', 'grant expiresAt must be an RFC 3339 IsoTimestamp')
    expiresAtMs = Date.parse(c.expiresAt)
  }
  const principalId = resolveRef(ctx.refs, c.principalId)
  const scopeId = resolveRef(ctx.refs, c.scopeId)
  ctx.db
    .prepare(
      'INSERT INTO grants (id, principal_id, capability, scope_id, resource_ref, effect, expires_at, granted_by, rev, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)',
    )
    .run(id, principalId, c.capability, scopeId, c.resourceRef ?? null, effect, expiresAtMs, ctx.actorId, ctx.now)
}

/** Apply a single `OrganizationEditV1` inside an active transaction, rejecting unknown variants. */
export function applyOrganizationChange(ctx: ApplyContext, change: OrganizationEditV1): void {
  if (!change || typeof change !== 'object') throw new OrganizationError('INVALID', 'change must be an object')
  switch (change.kind) {
    case 'createParticipant': applyCreateParticipant(ctx, change); return
    case 'updateParticipant': applyUpdateParticipant(ctx, change); return
    case 'createScope': applyCreateScope(ctx, change); return
    case 'addMember': applyAddMember(ctx, change); return
    case 'removeMember':
      ctx.db
        .prepare("DELETE FROM relations WHERE from_id = ? AND kind = 'memberOf' AND scope_id = ?")
        .run(resolveRef(ctx.refs, change.memberId), resolveRef(ctx.refs, change.scopeId))
      return
    case 'setManager': applySetManager(ctx, change); return
    case 'addReportRoute': applyAddReportRoute(ctx, change); return
    case 'grantCapability': applyGrantCapability(ctx, change); return
    case 'revokeGrant':
      ctx.db.prepare('DELETE FROM grants WHERE id = ?').run(change.grantId)
      return
    default: {
      const unknownKind = (change as { kind?: unknown }).kind
      throw new OrganizationError('INVALID', `unknown organization change kind: ${String(unknownKind)}`, { kind: unknownKind })
    }
  }
}
