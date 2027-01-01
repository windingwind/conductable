/**
 * SQLite-backed repository for `@conductable/organization` (ADR-0005, ADR-0007).
 *
 * Owns atomic transactions across participants, scopes, endpoint bindings,
 * relations, grants, audit records, outbox events, and namespace-keyed idempotency.
 */
import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ResolvedBindingV1, VerifiedEndpointV1 } from '@conductable/api-v1/access'
import {
  canonicalJson,
  toIsoTimestamp,
  type IdentityNamespace,
  type IsoTimestamp,
  type JsonValue,
} from '@conductable/api-v1/common'
import type {
  AppliedTemplateRecordV1,
  ApplyTemplateInputV1,
  ApplyTemplateReceiptV1,
  AuditEntryV1,
  AuditPageQueryV1,
  BindEndpointInputV1,
  BindEndpointReceiptV1,
  BindingId,
  BindingPageQueryV1,
  BindingRecordV1,
  CommitInputV1,
  CommitReceiptV1,
  GrantId,
  GrantPageQueryV1,
  GrantRecordV1,
  OrganizationTemplateV1,
  ParticipantId,
  ParticipantPageQueryV1,
  ParticipantRecordV1,
  RelationPageQueryV1,
  RelationRecordV1,
  RevocationReceiptV1,
  RevokeInputV1,
  ScopeRecordV1,
  TemplateId,
} from '@conductable/api-v1/organization'
import { withTransaction } from '../infra/sqlite.js'
import { applyOrganizationChange } from './change-applier.js'
import { OrganizationError } from './errors.js'
import { previewOrganizationTemplate } from './templates/engine.js'

/** Default personal scope ID created idempotently on first start (spec p.31). */
export const DEFAULT_PERSONAL_SCOPE_ID = 'personal'
/** Default local owner participant ID seeded in the personal organization (spec p.31). */
export const DEFAULT_OWNER_PARTICIPANT_ID = 'owner'
/** Default local owner endpoint reference seeded in the personal organization (spec p.31). */
export const DEFAULT_OWNER_ENDPOINT_REF = 'local:owner'

function stripUndefined(value: unknown): JsonValue {
  if (Array.isArray(value)) return value.map(stripUndefined)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, JsonValue> = {}
    for (const key of Object.keys(value as Record<string, unknown>)) {
      const entry = (value as Record<string, unknown>)[key]
      if (entry !== undefined) out[key] = stripUndefined(entry)
    }
    return out
  }
  return value as JsonValue
}

function hashPayload(payload: unknown): string {
  try {
    return `sha256:${createHash('sha256').update(canonicalJson(stripUndefined(payload))).digest('hex')}`
  } catch {
    throw new OrganizationError('INVALID', 'request payload must be canonicalizable JSON')
  }
}

/** Result of a `commit` mutation including event metadata. */
export interface CommitResult {
  readonly receipt: CommitReceiptV1
  readonly occurredAt: IsoTimestamp
}

/** Result of a `bindEndpoint` mutation including event & invalidation metadata. */
export interface BindEndpointResult {
  readonly receipt: BindEndpointReceiptV1
  readonly binding: BindingRecordV1
  readonly sequence: number
  readonly occurredAt: IsoTimestamp
  readonly invalidatedBindingIds: readonly BindingId[]
}

/** Result of a `revoke` mutation including event & invalidation metadata. */
export interface RevokeResult {
  readonly receipt: RevocationReceiptV1
  readonly sequence: number
  readonly occurredAt: IsoTimestamp
  readonly invalidatedBindingId?: BindingId
}

/** SQLite repository owning all durable organization state. */
export class OrganizationRepository {
  private readonly db: DatabaseSync
  private readonly now: () => number

  constructor(db: DatabaseSync, clock: () => number = () => Date.now()) {
    this.db = db
    this.now = clock
  }

  /** Idempotently create the default personal organization (scope, owner, binding, grant). */
  ensureDefaultPersonalOrg(): void {
    const ts = this.now()
    withTransaction(this.db, () => {
      const existing = this.db.prepare('SELECT id FROM scopes WHERE id = ?').get(DEFAULT_PERSONAL_SCOPE_ID)
      if (existing) return
      this.db
        .prepare('INSERT INTO scopes (id, name, parent_unit_id, workspace_ref, rev, created_at, updated_at) VALUES (?, ?, NULL, NULL, 1, ?, ?)')
        .run(DEFAULT_PERSONAL_SCOPE_ID, 'Personal', ts, ts)
      this.db
        .prepare("INSERT INTO participants (id, kind, name, rev, created_at, updated_at) VALUES (?, 'human', 'Owner', 1, ?, ?)")
        .run(DEFAULT_OWNER_PARTICIPANT_ID, ts, ts)
      this.db
        .prepare("INSERT INTO bindings (id, participant_id, endpoint_ref, is_primary, epoch, status, created_at, revoked_at) VALUES (?, ?, ?, 1, 1, 'active', ?, NULL)")
        .run('bind_owner_default', DEFAULT_OWNER_PARTICIPANT_ID, DEFAULT_OWNER_ENDPOINT_REF, ts)
      this.db
        .prepare("INSERT INTO relations (id, from_id, kind, to_id, scope_id, rev, metadata_json, created_at) VALUES (?, ?, 'memberOf', ?, ?, 1, NULL, ?)")
        .run('rel_owner_personal', DEFAULT_OWNER_PARTICIPANT_ID, DEFAULT_PERSONAL_SCOPE_ID, DEFAULT_PERSONAL_SCOPE_ID, ts)
      this.db
        .prepare("INSERT INTO grants (id, principal_id, capability, scope_id, resource_ref, effect, expires_at, granted_by, rev, created_at) VALUES (?, ?, '*', ?, NULL, 'allow', NULL, ?, 1, ?)")
        .run('gr_owner_personal', DEFAULT_OWNER_PARTICIPANT_ID, DEFAULT_PERSONAL_SCOPE_ID, DEFAULT_OWNER_PARTICIPANT_ID, ts)
      this.db.prepare('UPDATE org_meta SET rev = rev + 1 WHERE id = 1').run()
    })
  }

  /**
   * Resolve the single active binding for `endpoint`.
   * Distinguishes `'never_bound'` (no binding row ever existed for `endpointRef`) from
   * `'forbidden'` (revoked/replaced, ambiguous >1 active, or epoch mismatch).
   */
  resolveBindingDetailed(
    endpoint: VerifiedEndpointV1,
  ):
    | { readonly kind: 'active'; readonly binding: ResolvedBindingV1 }
    | { readonly kind: 'never_bound' }
    | { readonly kind: 'forbidden' } {
    const activeRows = this.db
      .prepare("SELECT id, participant_id, epoch FROM bindings WHERE endpoint_ref = ? AND status = 'active'")
      .all(endpoint.endpointRef) as Array<{ id: string; participant_id: string; epoch: number }>
    if (activeRows.length > 1) return { kind: 'forbidden' }
    if (activeRows.length === 1) {
      const row = activeRows[0]
      if (!row) return { kind: 'forbidden' }
      if (endpoint.epoch !== undefined && row.epoch !== endpoint.epoch) return { kind: 'forbidden' }
      return { kind: 'active', binding: { bindingId: row.id, participantId: row.participant_id, epoch: row.epoch } }
    }
    const anyRow = this.db
      .prepare('SELECT id FROM bindings WHERE endpoint_ref = ? LIMIT 1')
      .get(endpoint.endpointRef)
    return anyRow ? { kind: 'forbidden' } : { kind: 'never_bound' }
  }

  /** Resolve the single active binding for `endpoint`, failing closed on unbound/ambiguous/epoch mismatch. */
  resolveBinding(endpoint: VerifiedEndpointV1): ResolvedBindingV1 | undefined {
    const res = this.resolveBindingDetailed(endpoint)
    return res.kind === 'active' ? res.binding : undefined
  }

  /** Return true while `bindingId` is active at the exact `epoch`. */
  isBindingActive(bindingId: BindingId, epoch: number): boolean {
    const row = this.db
      .prepare("SELECT id FROM bindings WHERE id = ? AND epoch = ? AND status = 'active'")
      .get(bindingId, epoch)
    return row !== undefined
  }

  /** Atomically commit a typed change set with optional CAS revision and namespace-keyed idempotency. */
  commit(
    namespace: IdentityNamespace,
    actorId: ParticipantId,
    input: CommitInputV1,
    hookBeforeCommit?: () => void,
  ): CommitResult {
    if (!input.requestId.trim()) throw new OrganizationError('INVALID', 'requestId is required')
    const payloadHash = hashPayload({ expectedRevision: input.expectedRevision ?? null, changes: input.changes })

    return withTransaction(this.db, () => {
      const ts = this.now()
      const cached = this.checkIdempotency<CommitReceiptV1>(namespace, 'commit', input.requestId, payloadHash)
      if (cached) return { receipt: { ...cached, replayed: true }, occurredAt: toIsoTimestamp(ts) }

      const meta = this.db.prepare('SELECT rev FROM org_meta WHERE id = 1').get() as { rev: number }
      if (input.expectedRevision !== undefined && meta.rev !== input.expectedRevision) {
        throw new OrganizationError('CONFLICT', `organization revision mismatch: expected ${input.expectedRevision}, actual ${meta.rev}`, {
          expectedRevision: input.expectedRevision,
          actualRevision: meta.rev,
        })
      }
      const refs = new Map<string, string>()
      for (const change of input.changes) {
        applyOrganizationChange({ db: this.db, now: ts, actorId, refs }, change)
      }
      this.db.prepare('UPDATE org_meta SET rev = rev + 1 WHERE id = 1').run()
      const nextRev = meta.rev + 1
      const receipt: CommitReceiptV1 = {
        requestId: input.requestId,
        organizationRevision: nextRev,
        createdIds: Object.fromEntries(refs),
        appliedCount: input.changes.length,
        replayed: false,
      }
      this.appendOutbox('committed', receipt, ts)
      this.saveIdempotencyReceipt(namespace, 'commit', input.requestId, payloadHash, receipt, ts)
      if (hookBeforeCommit) hookBeforeCommit()
      return { receipt, occurredAt: toIsoTimestamp(ts) }
    })
  }

  /** Bind an endpoint to a participant, enforcing one active binding per endpoint and epoch rotation. */
  bindEndpoint(
    namespace: IdentityNamespace,
    isOwner: boolean,
    input: BindEndpointInputV1,
  ): BindEndpointResult {
    if (!input.requestId.trim()) throw new OrganizationError('INVALID', 'requestId is required')
    const payloadHash = hashPayload({
      participantId: input.participantId,
      endpointRef: input.endpointRef,
      primary: input.primary ?? true,
      replaceActiveExecution: input.replaceActiveExecution ?? null,
    })

    return withTransaction(this.db, () => {
      const ts = this.now()
      const cached = this.checkIdempotency<{ receipt: BindEndpointReceiptV1; binding: BindingRecordV1 }>(
        namespace,
        'bindEndpoint',
        input.requestId,
        payloadHash,
      )
      if (cached) {
        const meta = this.db.prepare('SELECT rev FROM org_meta WHERE id = 1').get() as { rev: number }
        return {
          receipt: { ...cached.receipt, replayed: true },
          binding: cached.binding,
          sequence: meta.rev,
          occurredAt: toIsoTimestamp(ts),
          invalidatedBindingIds: [],
        }
      }

      const participant = this.db.prepare('SELECT id, kind FROM participants WHERE id = ?').get(input.participantId) as
        | { id: string; kind: string }
        | undefined
      if (!participant) throw new OrganizationError('NOT_FOUND', `participant not found: ${input.participantId}`)

      const otherRows = this.db
        .prepare('SELECT participant_id, status FROM bindings WHERE endpoint_ref = ? AND participant_id != ?')
        .all(input.endpointRef, input.participantId) as Array<{ participant_id: string; status: string }>
      if (otherRows.some(r => r.status === 'active')) {
        throw new OrganizationError('CONFLICT', `endpoint ${input.endpointRef} is already actively bound to another participant`, {
          endpointRef: input.endpointRef,
        })
      }
      if (otherRows.length > 0 && !isOwner) {
        throw new OrganizationError('FORBIDDEN', `endpoint ${input.endpointRef} belongs to another participant`, {
          endpointRef: input.endpointRef,
        })
      }

      if (input.replaceActiveExecution !== true) {
        const existingSame = this.db
          .prepare("SELECT id, participant_id, endpoint_ref, is_primary, epoch, status, created_at, revoked_at FROM bindings WHERE endpoint_ref = ? AND participant_id = ? AND status = 'active'")
          .get(input.endpointRef, input.participantId) as
          | { id: string; participant_id: string; endpoint_ref: string; is_primary: number; epoch: number; status: BindingRecordV1['status']; created_at: number; revoked_at: number | null }
          | undefined
        if (existingSame) {
          const binding: BindingRecordV1 = {
            id: existingSame.id,
            participantId: existingSame.participant_id,
            endpointRef: existingSame.endpoint_ref,
            primary: existingSame.is_primary === 1,
            epoch: existingSame.epoch,
            status: existingSame.status,
            createdAt: toIsoTimestamp(existingSame.created_at),
            ...(existingSame.revoked_at !== null ? { revokedAt: toIsoTimestamp(existingSame.revoked_at) } : {}),
          }
          const receipt: BindEndpointReceiptV1 = {
            requestId: input.requestId,
            bindingId: binding.id,
            epoch: binding.epoch,
            replayed: false,
          }
          const meta = this.db.prepare('SELECT rev FROM org_meta WHERE id = 1').get() as { rev: number }
          this.saveIdempotencyReceipt(namespace, 'bindEndpoint', input.requestId, payloadHash, { receipt, binding }, ts)
          return { receipt, binding, sequence: meta.rev, occurredAt: toIsoTimestamp(ts), invalidatedBindingIds: [] }
        }
      }

      const replace = input.replaceActiveExecution ?? participant.kind === 'agent'
      const invalidatedBindingIds: BindingId[] = []
      if (replace) {
        const activeRows = this.db
          .prepare("SELECT id FROM bindings WHERE participant_id = ? AND status = 'active'")
          .all(input.participantId) as Array<{ id: string }>
        for (const row of activeRows) invalidatedBindingIds.push(row.id)
        this.db
          .prepare("UPDATE bindings SET status = 'replaced', revoked_at = ? WHERE participant_id = ? AND status = 'active'")
          .run(ts, input.participantId)
      }
      const maxRow = this.db
        .prepare('SELECT COALESCE(MAX(epoch), 0) AS max_epoch FROM bindings WHERE participant_id = ?')
        .get(input.participantId) as { max_epoch: number }
      const nextEpoch = maxRow.max_epoch + 1
      const bindingId = `bind_${randomUUID()}`
      const binding: BindingRecordV1 = {
        id: bindingId,
        participantId: input.participantId,
        endpointRef: input.endpointRef,
        primary: input.primary ?? true,
        epoch: nextEpoch,
        status: 'active',
        createdAt: toIsoTimestamp(ts),
      }
      this.db
        .prepare('INSERT INTO bindings (id, participant_id, endpoint_ref, is_primary, epoch, status, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)')
        .run(binding.id, binding.participantId, binding.endpointRef, binding.primary ? 1 : 0, binding.epoch, binding.status, ts)
      this.db.prepare('UPDATE org_meta SET rev = rev + 1 WHERE id = 1').run()
      const meta = this.db.prepare('SELECT rev FROM org_meta WHERE id = 1').get() as { rev: number }
      const receipt: BindEndpointReceiptV1 = {
        requestId: input.requestId,
        bindingId: binding.id,
        epoch: binding.epoch,
        replayed: false,
      }
      this.appendOutbox('endpointBound', binding, ts)
      this.saveIdempotencyReceipt(namespace, 'bindEndpoint', input.requestId, payloadHash, { receipt, binding }, ts)
      return { receipt, binding, sequence: meta.rev, occurredAt: toIsoTimestamp(ts), invalidatedBindingIds }
    })
  }

  /** Revoke an endpoint binding or capability grant atomically with outbox recording. */
  revoke(namespace: IdentityNamespace, input: RevokeInputV1): RevokeResult {
    if (!input.requestId.trim()) throw new OrganizationError('INVALID', 'requestId is required')
    const payloadHash = hashPayload({ target: input.target })

    return withTransaction(this.db, () => {
      const ts = this.now()
      const cached = this.checkIdempotency<RevocationReceiptV1>(namespace, 'revoke', input.requestId, payloadHash)
      if (cached) {
        const meta = this.db.prepare('SELECT rev FROM org_meta WHERE id = 1').get() as { rev: number }
        return { receipt: { ...cached, replayed: true }, sequence: meta.rev, occurredAt: toIsoTimestamp(ts) }
      }

      let changes = 0
      let invalidatedBindingId: BindingId | undefined
      if (input.target.kind === 'binding') {
        changes = Number(
          this.db
            .prepare("UPDATE bindings SET status = 'revoked', revoked_at = ? WHERE id = ? AND status = 'active'")
            .run(ts, input.target.bindingId).changes,
        )
        if (changes > 0) invalidatedBindingId = input.target.bindingId
      } else {
        changes = Number(this.db.prepare('DELETE FROM grants WHERE id = ?').run(input.target.grantId).changes)
      }
      this.db.prepare('UPDATE org_meta SET rev = rev + 1 WHERE id = 1').run()
      const meta = this.db.prepare('SELECT rev FROM org_meta WHERE id = 1').get() as { rev: number }
      const receipt: RevocationReceiptV1 = { requestId: input.requestId, revoked: changes > 0, replayed: false }
      this.appendOutbox('revoked', { target: input.target, revoked: receipt.revoked }, ts)
      this.saveIdempotencyReceipt(namespace, 'revoke', input.requestId, payloadHash, receipt, ts)
      return {
        receipt,
        sequence: meta.rev,
        occurredAt: toIsoTimestamp(ts),
        ...(invalidatedBindingId !== undefined ? { invalidatedBindingId } : {}),
      }
    })
  }

  /** Persist one durable audit entry. */
  recordAudit(entry: {
    readonly timestampMs: number
    readonly actorId?: ParticipantId
    readonly actorEpoch: number
    readonly action: string
    readonly scopeId: string
    readonly resourceRef?: string
    readonly decision: 'allow' | 'deny'
    readonly reason: string
    readonly matchedRuleId?: string
  }): AuditEntryV1 {
    const id = `aud_${randomUUID()}`
    this.db
      .prepare(
        'INSERT INTO audit_records (id, timestamp, caller_id, caller_epoch, action, scope_id, resource_ref, decision, reason, matched_rule_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        id,
        entry.timestampMs,
        entry.actorId ?? '',
        entry.actorEpoch,
        entry.action,
        entry.scopeId,
        entry.resourceRef ?? null,
        entry.decision,
        entry.reason,
        entry.matchedRuleId ?? null,
      )
    return {
      id,
      at: toIsoTimestamp(entry.timestampMs),
      ...(entry.actorId !== undefined ? { actorId: entry.actorId } : {}),
      action: entry.action,
      scopeId: entry.scopeId,
      ...(entry.resourceRef !== undefined ? { resourceRef: entry.resourceRef } : {}),
      decision: entry.decision,
      reason: entry.reason,
      ...(entry.matchedRuleId !== undefined ? { matchedRuleId: entry.matchedRuleId } : {}),
    }
  }

  /** Query participants with optional kind or scope membership filter. */
  listParticipants(query?: ParticipantPageQueryV1): ParticipantRecordV1[] {
    const rows = query?.scopeId
      ? (this.db
          .prepare(
            "SELECT DISTINCT p.id, p.kind, p.name, p.rev, p.created_at, p.updated_at FROM participants p JOIN relations r ON r.from_id = p.id WHERE r.kind = 'memberOf' AND r.scope_id = ? ORDER BY p.id",
          )
          .all(query.scopeId) as Array<{ id: string; kind: 'agent' | 'human' | 'service'; name: string; rev: number; created_at: number; updated_at: number }>)
      : (this.db
          .prepare('SELECT id, kind, name, rev, created_at, updated_at FROM participants ORDER BY id')
          .all() as Array<{ id: string; kind: 'agent' | 'human' | 'service'; name: string; rev: number; created_at: number; updated_at: number }>)
    return rows
      .filter(r => (query?.kind ? r.kind === query.kind : true))
      .map(r => ({
        id: r.id,
        kind: r.kind,
        name: r.name,
        rev: r.rev,
        createdAt: toIsoTimestamp(r.created_at),
        updatedAt: toIsoTimestamp(r.updated_at),
      }))
  }

  /** Query all scopes. */
  listScopes(): ScopeRecordV1[] {
    const rows = this.db
      .prepare('SELECT id, name, parent_unit_id, workspace_ref, rev, created_at, updated_at FROM scopes ORDER BY id')
      .all() as Array<{ id: string; name: string; parent_unit_id: string | null; workspace_ref: string | null; rev: number; created_at: number; updated_at: number }>
    return rows.map(r => ({
      id: r.id,
      name: r.name,
      ...(r.parent_unit_id !== null ? { parentUnitId: r.parent_unit_id } : {}),
      ...(r.workspace_ref !== null ? { workspaceRef: r.workspace_ref } : {}),
      rev: r.rev,
      createdAt: toIsoTimestamp(r.created_at),
      updatedAt: toIsoTimestamp(r.updated_at),
    }))
  }

  /** Query typed relations. */
  listRelations(query?: RelationPageQueryV1): RelationRecordV1[] {
    const rows = this.db
      .prepare('SELECT id, from_id, kind, to_id, scope_id, rev, metadata_json, created_at FROM relations ORDER BY id')
      .all() as Array<{ id: string; from_id: string; kind: RelationRecordV1['kind']; to_id: string; scope_id: string; rev: number; metadata_json: string | null; created_at: number }>
    return rows
      .filter(r => (query?.scopeId ? r.scope_id === query.scopeId : true))
      .filter(r => (query?.kind ? r.kind === query.kind : true))
      .filter(r => (query?.from ? r.from_id === query.from : true))
      .filter(r => (query?.to ? r.to_id === query.to : true))
      .map(r => ({
        id: r.id,
        from: r.from_id,
        kind: r.kind,
        to: r.to_id,
        scopeId: r.scope_id,
        rev: r.rev,
        ...(r.metadata_json !== null ? { metadata: JSON.parse(r.metadata_json) as Record<string, unknown> } : {}),
        createdAt: toIsoTimestamp(r.created_at),
      }))
  }

  /** Query endpoint bindings. */
  listBindings(query?: BindingPageQueryV1): BindingRecordV1[] {
    const rows = this.db
      .prepare('SELECT id, participant_id, endpoint_ref, is_primary, epoch, status, created_at, revoked_at FROM bindings ORDER BY epoch ASC, id ASC')
      .all() as Array<{ id: string; participant_id: string; endpoint_ref: string; is_primary: number; epoch: number; status: BindingRecordV1['status']; created_at: number; revoked_at: number | null }>
    return rows
      .filter(r => (query?.participantId ? r.participant_id === query.participantId : true))
      .filter(r => (query?.endpointRef ? r.endpoint_ref === query.endpointRef : true))
      .filter(r => (query?.status ? r.status === query.status : true))
      .map(r => ({
        id: r.id,
        participantId: r.participant_id,
        endpointRef: r.endpoint_ref,
        primary: r.is_primary === 1,
        epoch: r.epoch,
        status: r.status,
        createdAt: toIsoTimestamp(r.created_at),
        ...(r.revoked_at !== null ? { revokedAt: toIsoTimestamp(r.revoked_at) } : {}),
      }))
  }

  /** Peek a previously committed `commit` receipt for `(namespace, requestId, payload)` so retries of deleted grants still replay. */
  peekCommitReplay(namespace: IdentityNamespace, input: CommitInputV1): CommitReceiptV1 | undefined {
    if (!input.requestId.trim()) return undefined
    const payloadHash = hashPayload({ expectedRevision: input.expectedRevision ?? null, changes: input.changes })
    const cached = this.checkIdempotency<CommitReceiptV1>(namespace, 'commit', input.requestId, payloadHash)
    return cached ? { ...cached, replayed: true } : undefined
  }

  /** Peek a previously committed `revoke` receipt for `(namespace, requestId, payload)` so retries of deleted grants still replay. */
  peekRevokeReplay(namespace: IdentityNamespace, input: RevokeInputV1): RevocationReceiptV1 | undefined {
    if (!input.requestId.trim()) return undefined
    const payloadHash = hashPayload({ target: input.target })
    const cached = this.checkIdempotency<RevocationReceiptV1>(namespace, 'revoke', input.requestId, payloadHash)
    return cached ? { ...cached, replayed: true } : undefined
  }

  /** Lookup a single grant by ID (including expired grants) for scoped revocation checks. */
  getGrant(grantId: GrantId): GrantRecordV1 | undefined {
    const r = this.db
      .prepare('SELECT id, principal_id, capability, scope_id, resource_ref, effect, expires_at, granted_by, rev, created_at FROM grants WHERE id = ?')
      .get(grantId) as { id: string; principal_id: string; capability: string; scope_id: string; resource_ref: string | null; effect: GrantRecordV1['effect']; expires_at: number | null; granted_by: string; rev: number; created_at: number } | undefined
    if (!r) return undefined
    return {
      id: r.id,
      principalId: r.principal_id,
      capability: r.capability,
      scopeId: r.scope_id,
      ...(r.resource_ref !== null ? { resourceRef: r.resource_ref } : {}),
      effect: r.effect,
      ...(r.expires_at !== null ? { expiresAt: toIsoTimestamp(r.expires_at) } : {}),
      grantedBy: r.granted_by,
      rev: r.rev,
      createdAt: toIsoTimestamp(r.created_at),
    }
  }

  /** Query capability grants, omitting expired grants unless `includeExpired` is true. */
  listGrants(query?: GrantPageQueryV1): GrantRecordV1[] {
    const now = this.now()
    const rows = this.db
      .prepare('SELECT id, principal_id, capability, scope_id, resource_ref, effect, expires_at, granted_by, rev, created_at FROM grants ORDER BY id')
      .all() as Array<{ id: string; principal_id: string; capability: string; scope_id: string; resource_ref: string | null; effect: GrantRecordV1['effect']; expires_at: number | null; granted_by: string; rev: number; created_at: number }>
    return rows
      .filter(r => (query?.principalId ? r.principal_id === query.principalId : true))
      .filter(r => (query?.scopeId ? r.scope_id === query.scopeId : true))
      .filter(r => (query?.includeExpired ? true : r.expires_at === null || r.expires_at > now))
      .map(r => ({
        id: r.id,
        principalId: r.principal_id,
        capability: r.capability,
        scopeId: r.scope_id,
        ...(r.resource_ref !== null ? { resourceRef: r.resource_ref } : {}),
        effect: r.effect,
        ...(r.expires_at !== null ? { expiresAt: toIsoTimestamp(r.expires_at) } : {}),
        grantedBy: r.granted_by,
        rev: r.rev,
        createdAt: toIsoTimestamp(r.created_at),
      }))
  }

  /** Query durable audit entries. */
  listAudit(query?: AuditPageQueryV1): AuditEntryV1[] {
    const rows = this.db
      .prepare('SELECT id, timestamp, caller_id, caller_epoch, action, scope_id, resource_ref, decision, reason, matched_rule_id FROM audit_records ORDER BY timestamp DESC, id DESC')
      .all() as Array<{ id: string; timestamp: number; caller_id: string; caller_epoch: number; action: string; scope_id: string; resource_ref: string | null; decision: 'allow' | 'deny'; reason: string; matched_rule_id: string | null }>
    return rows
      .filter(r => (query?.actorId ? r.caller_id === query.actorId : true))
      .filter(r => (query?.scopeId ? r.scope_id === query.scopeId : true))
      .map(r => ({
        id: r.id,
        at: toIsoTimestamp(r.timestamp),
        ...(r.caller_id.length > 0 ? { actorId: r.caller_id } : {}),
        action: r.action,
        scopeId: r.scope_id,
        ...(r.resource_ref !== null ? { resourceRef: r.resource_ref } : {}),
        decision: r.decision,
        reason: r.reason,
        ...(r.matched_rule_id !== null ? { matchedRuleId: r.matched_rule_id } : {}),
      }))
  }

  /** Return the current monotonic organization revision. */
  getOrganizationRevision(): number {
    const meta = this.db.prepare('SELECT rev FROM org_meta WHERE id = 1').get() as { rev: number }
    return meta.rev
  }

  /** Return durable history of applied templates ordered most-recent-first. */
  listAppliedTemplates(): AppliedTemplateRecordV1[] {
    const rows = this.db
      .prepare(
        'SELECT template_id, template_revision, plan_digest, applied_at, applied_by, organization_revision FROM applied_templates ORDER BY applied_at DESC, id DESC',
      )
      .all() as Array<{
      template_id: string
      template_revision: number
      plan_digest: string
      applied_at: number
      applied_by: string
      organization_revision: number
    }>
    return rows.map(r => ({
      templateId: r.template_id as TemplateId,
      templateRevision: r.template_revision,
      planDigest: r.plan_digest,
      appliedAt: toIsoTimestamp(r.applied_at),
      appliedBy: r.applied_by,
      organizationRevision: r.organization_revision,
    }))
  }

  /** Return the union of deterministic managed entity keys previously created by `templateId`. */
  getManagedTemplateEntities(templateId: TemplateId): Set<string> {
    const rows = this.db
      .prepare('SELECT managed_entities_json FROM applied_templates WHERE template_id = ?')
      .all(templateId) as Array<{ managed_entities_json: string }>
    const keys = new Set<string>()
    for (const row of rows) {
      const parsed = JSON.parse(row.managed_entities_json) as unknown
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string') keys.add(item)
        }
      }
    }
    return keys
  }

  /**
   * Atomically apply a previewed template inside one `BEGIN IMMEDIATE` transaction (ADR-0015 §§3, 7):
   * checks idempotency ledger, enforces `expectedRevision` CAS + recomputed `planDigest` + zero conflicts
   * against the locked snapshot, commits edits, and records `applied_templates`.
   */
  applyTemplateAtomic(
    namespace: IdentityNamespace,
    actorId: ParticipantId,
    template: OrganizationTemplateV1,
    input: ApplyTemplateInputV1,
    registeredAuthorityPolicies: ReadonlySet<string>,
    canReadParticipant: (participantId: ParticipantId) => boolean,
  ): { readonly receipt: ApplyTemplateReceiptV1; readonly occurredAt: IsoTimestamp } {
    if (!input.requestId.trim()) throw new OrganizationError('INVALID', 'requestId is required')
    const payloadHash = hashPayload({
      selector: input.templateId !== undefined ? 'templateId' : 'inline',
      templateId: template.id,
      templateRevision: template.revision,
      inlineTemplate: input.template !== undefined ? template : null,
      expectedRevision: input.expectedRevision,
      planDigest: input.planDigest,
      participantBindings: input.participantBindings ?? null,
      providerBindings: input.providerBindings ?? null,
    })

    return withTransaction(this.db, () => {
      const ts = this.now()
      const cached = this.checkIdempotency<ApplyTemplateReceiptV1>(namespace, 'applyTemplate', input.requestId, payloadHash)
      if (cached) return { receipt: { ...cached, replayed: true }, occurredAt: toIsoTimestamp(ts) }

      const meta = this.db.prepare('SELECT rev FROM org_meta WHERE id = 1').get() as { rev: number }
      if (meta.rev !== input.expectedRevision) {
        throw new OrganizationError('CONFLICT', `organization revision mismatch: expected ${input.expectedRevision}, actual ${meta.rev}`, {
          expectedRevision: input.expectedRevision,
          actualRevision: meta.rev,
        })
      }

      const plan = previewOrganizationTemplate(template, input, {
        organizationRevision: meta.rev,
        participants: new Map(this.listParticipants().map(p => [p.id, p])),
        scopes: new Map(this.listScopes().map(s => [s.id, s])),
        relations: this.listRelations(),
        activeGrants: this.listGrants({ includeExpired: false }),
        previouslyManagedEntities: this.getManagedTemplateEntities(template.id),
        registeredAuthorityPolicies,
        canReadParticipant,
      })

      if (plan.preview.planDigest !== input.planDigest) {
        throw new OrganizationError('CONFLICT', 'template planDigest mismatch against current organization state')
      }
      if (plan.preview.conflicts.length > 0) {
        throw new OrganizationError('CONFLICT', `template has ${plan.preview.conflicts.length} unresolved conflict(s)`, {
          conflicts: plan.preview.conflicts,
        })
      }

      const refs = new Map<string, string>()
      for (const change of plan.preview.changes) {
        applyOrganizationChange({ db: this.db, now: ts, actorId, refs }, change)
      }

      let nextRev = meta.rev
      const alreadyApplied = plan.preview.changes.length === 0
      if (!alreadyApplied) {
        this.db.prepare('UPDATE org_meta SET rev = rev + 1 WHERE id = 1').run()
        nextRev = meta.rev + 1
      }

      this.db
        .prepare(
          'INSERT INTO applied_templates (id, template_id, template_revision, plan_digest, applied_at, applied_by, organization_revision, managed_entities_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          `atpl_${randomUUID()}`,
          template.id,
          template.revision,
          plan.preview.planDigest,
          ts,
          actorId,
          nextRev,
          JSON.stringify(plan.managedEntityKeys),
        )

      const receipt: ApplyTemplateReceiptV1 = {
        requestId: input.requestId,
        templateId: template.id,
        templateRevision: template.revision,
        planDigest: plan.preview.planDigest,
        organizationRevision: nextRev,
        appliedCount: plan.preview.changes.length,
        createdIds: Object.fromEntries(refs),
        replayed: false,
        alreadyApplied,
      }
      if (!alreadyApplied) this.appendOutbox('committed', receipt, ts)
      this.saveIdempotencyReceipt(namespace, 'applyTemplate', input.requestId, payloadHash, receipt, ts)
      return { receipt, occurredAt: toIsoTimestamp(ts) }
    })
  }

  /** Read outbox rows for durability verification. */
  listOutbox(): Array<{ id: string; eventKind: string; payloadJson: string; createdAt: number }> {
    const rows = this.db.prepare('SELECT id, event_kind, payload_json, created_at FROM outbox ORDER BY created_at ASC, id ASC').all() as Array<{
      id: string; event_kind: string; payload_json: string; created_at: number
    }>
    return rows.map(r => ({ id: r.id, eventKind: r.event_kind, payloadJson: r.payload_json, createdAt: r.created_at }))
  }

  private appendOutbox(eventKind: string, payload: unknown, ts: number): void {
    this.db
      .prepare('INSERT INTO outbox (id, event_kind, payload_json, created_at) VALUES (?, ?, ?, ?)')
      .run(`out_${randomUUID()}`, eventKind, JSON.stringify(payload), ts)
  }

  private checkIdempotency<T>(namespace: IdentityNamespace, operation: string, requestId: string, payloadHash: string): T | undefined {
    const row = this.db
      .prepare('SELECT payload_hash, receipt_json FROM idempotency_keys WHERE caller_id = ? AND operation = ? AND request_id = ?')
      .get(namespace, operation, requestId) as { payload_hash: string; receipt_json: string } | undefined
    if (!row) return undefined
    if (row.payload_hash !== payloadHash) {
      throw new OrganizationError('CONFLICT', `requestId ${requestId} reused with different payload`, { requestId, operation })
    }
    return JSON.parse(row.receipt_json) as T
  }

  private saveIdempotencyReceipt(
    namespace: IdentityNamespace,
    operation: string,
    requestId: string,
    payloadHash: string,
    receipt: unknown,
    ts: number,
  ): void {
    this.db
      .prepare('INSERT INTO idempotency_keys (caller_id, operation, request_id, payload_hash, receipt_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(namespace, operation, requestId, payloadHash, JSON.stringify(receipt), ts)
  }
}
