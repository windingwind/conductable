/**
 * SQLite-backed repository for `@conductable/organization` (ADR-0005).
 *
 * Owns atomic transactions across participants, scopes, endpoint bindings,
 * relations, grants, audit records, outbox events, and idempotency keys.
 */
import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  AuditQueryV1,
  AuditRecordV1,
  BindEndpointRequestV1,
  BindingsQueryV1,
  CallerBindingV1,
  EndpointBindingV1,
  GrantsQueryV1,
  GrantV1,
  OrganizationCommitReceiptV1,
  OrganizationCommitRequestV1,
  ParticipantV1,
  ParticipantsQueryV1,
  RelationsQueryV1,
  RelationV1,
  RevokeReceiptV1,
  RevokeRequestV1,
  ScopeV1,
} from '@conductable/api-v1/organization'
import { withTransaction } from '../infra/sqlite.js'
import { applyOrganizationChange } from './change-applier.js'
import { OrganizationError } from './errors.js'

/** Default personal organization constants created idempotently on first start (spec p.31). */
export const DEFAULT_PERSONAL_SCOPE_ID = 'personal'
export const DEFAULT_OWNER_PARTICIPANT_ID = 'owner'
export const DEFAULT_OWNER_ENDPOINT_REF = 'local:owner'

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson)
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).toSorted()) {
      const entry = (value as Record<string, unknown>)[key]
      if (entry !== undefined) sorted[key] = canonicalizeJson(entry)
    }
    return sorted
  }
  return value
}

function hashPayload(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalizeJson(payload))).digest('hex')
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

  /** Verify that a caller's endpoint binding is currently active at the exact epoch. */
  verifyCallerBinding(caller: CallerBindingV1): boolean {
    const row = this.db
      .prepare("SELECT id FROM bindings WHERE participant_id = ? AND endpoint_ref = ? AND epoch = ? AND status = 'active'")
      .get(caller.participantId, caller.endpointRef, caller.epoch)
    return row !== undefined
  }

  /** Atomically commit a typed change set with optional CAS revision and transactional idempotency dedupe. */
  commit(req: OrganizationCommitRequestV1, hookBeforeCommit?: () => void): OrganizationCommitReceiptV1 {
    if (!req.requestId.trim()) throw new OrganizationError('INVALID', 'requestId is required')
    const payloadHash = hashPayload({ expectedRevision: req.expectedRevision ?? null, changes: req.changes })

    return withTransaction(this.db, () => {
      const cached = this.checkIdempotency<OrganizationCommitReceiptV1>(req.caller.participantId, 'commit', req.requestId, payloadHash)
      if (cached) return { ...cached, deduplicated: true }

      const meta = this.db.prepare('SELECT rev FROM org_meta WHERE id = 1').get() as { rev: number }
      if (req.expectedRevision !== undefined && meta.rev !== req.expectedRevision) {
        throw new OrganizationError('CONFLICT', `organization revision mismatch: expected ${req.expectedRevision}, actual ${meta.rev}`, {
          expectedRevision: req.expectedRevision,
          actualRevision: meta.rev,
        })
      }
      const ts = this.now()
      const refs = new Map<string, string>()
      for (const change of req.changes) {
        applyOrganizationChange({ db: this.db, now: ts, callerId: req.caller.participantId, refs }, change)
      }
      this.db.prepare('UPDATE org_meta SET rev = rev + 1 WHERE id = 1').run()
      const nextRev = meta.rev + 1
      const receipt: OrganizationCommitReceiptV1 = {
        requestId: req.requestId,
        organizationRevision: nextRev,
        createdIds: Object.fromEntries(refs),
        appliedCount: req.changes.length,
        deduplicated: false,
      }
      this.appendOutbox('committed', receipt, ts)
      this.saveIdempotencyReceipt(req.caller.participantId, 'commit', req.requestId, payloadHash, receipt, ts)
      if (hookBeforeCommit) hookBeforeCommit()
      return receipt
    })
  }

  /** Bind an endpoint to a participant, advancing binding epoch when replacing an active execution binding. */
  bindEndpoint(req: BindEndpointRequestV1): EndpointBindingV1 {
    if (!req.requestId.trim()) throw new OrganizationError('INVALID', 'requestId is required')
    const payloadHash = hashPayload({
      participantId: req.participantId,
      endpointRef: req.endpointRef,
      primary: req.primary ?? true,
      replaceActiveExecution: req.replaceActiveExecution ?? null,
    })

    return withTransaction(this.db, () => {
      const cached = this.checkIdempotency<EndpointBindingV1>(req.caller.participantId, 'bindEndpoint', req.requestId, payloadHash)
      if (cached) return cached

      const participant = this.db.prepare('SELECT id, kind FROM participants WHERE id = ?').get(req.participantId) as
        | { id: string; kind: string }
        | undefined
      if (!participant) throw new OrganizationError('NOT_FOUND', `participant not found: ${req.participantId}`)

      // B1: enforce one active binding per endpoint across participants, and reject non-owner
      // binding of an endpoint that has any binding row (active or revoked) for another participant.
      const otherRows = this.db
        .prepare('SELECT participant_id, status FROM bindings WHERE endpoint_ref = ? AND participant_id != ?')
        .all(req.endpointRef, req.participantId) as Array<{ participant_id: string; status: string }>
      if (otherRows.some(r => r.status === 'active')) {
        throw new OrganizationError('CONFLICT', `endpoint ${req.endpointRef} is already actively bound to another participant`, {
          endpointRef: req.endpointRef,
        })
      }
      if (otherRows.length > 0 && req.caller.participantId !== DEFAULT_OWNER_PARTICIPANT_ID) {
        throw new OrganizationError('FORBIDDEN', `endpoint ${req.endpointRef} belongs to another participant`, {
          endpointRef: req.endpointRef,
        })
      }

      // Same participant rebinding the exact same already-active endpoint returns the existing binding
      // instead of creating duplicate active rows, unless explicit epoch rotation was requested.
      if (req.replaceActiveExecution !== true) {
        const existingSame = this.db
          .prepare("SELECT id, participant_id, endpoint_ref, is_primary, epoch, status, created_at, revoked_at FROM bindings WHERE endpoint_ref = ? AND participant_id = ? AND status = 'active'")
          .get(req.endpointRef, req.participantId) as
          | { id: string; participant_id: string; endpoint_ref: string; is_primary: number; epoch: number; status: EndpointBindingV1['status']; created_at: number; revoked_at: number | null }
          | undefined
        if (existingSame) {
          const existingBinding: EndpointBindingV1 = {
            id: existingSame.id,
            participantId: existingSame.participant_id,
            endpointRef: existingSame.endpoint_ref,
            primary: existingSame.is_primary === 1,
            epoch: existingSame.epoch,
            status: existingSame.status,
            createdAt: existingSame.created_at,
            ...(existingSame.revoked_at !== null ? { revokedAt: existingSame.revoked_at } : {}),
          }
          this.saveIdempotencyReceipt(req.caller.participantId, 'bindEndpoint', req.requestId, payloadHash, existingBinding, this.now())
          return existingBinding
        }
      }

      const replace = req.replaceActiveExecution ?? participant.kind === 'agent'
      const ts = this.now()
      if (replace) {
        this.db
          .prepare("UPDATE bindings SET status = 'replaced', revoked_at = ? WHERE participant_id = ? AND status = 'active'")
          .run(ts, req.participantId)
      }
      const maxRow = this.db
        .prepare('SELECT COALESCE(MAX(epoch), 0) AS max_epoch FROM bindings WHERE participant_id = ?')
        .get(req.participantId) as { max_epoch: number }
      const nextEpoch = maxRow.max_epoch + 1
      const binding: EndpointBindingV1 = {
        id: `bind_${randomUUID()}`,
        participantId: req.participantId,
        endpointRef: req.endpointRef,
        primary: req.primary ?? true,
        epoch: nextEpoch,
        status: 'active',
        createdAt: ts,
      }
      this.db
        .prepare('INSERT INTO bindings (id, participant_id, endpoint_ref, is_primary, epoch, status, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)')
        .run(binding.id, binding.participantId, binding.endpointRef, binding.primary ? 1 : 0, binding.epoch, binding.status, binding.createdAt)
      this.appendOutbox('endpointBound', binding, ts)
      this.saveIdempotencyReceipt(req.caller.participantId, 'bindEndpoint', req.requestId, payloadHash, binding, ts)
      return binding
    })
  }

  /** Revoke an endpoint binding or capability grant atomically with outbox recording. */
  revoke(req: RevokeRequestV1): RevokeReceiptV1 {
    if (!req.requestId.trim()) throw new OrganizationError('INVALID', 'requestId is required')
    const payloadHash = hashPayload({ target: req.target })

    return withTransaction(this.db, () => {
      const cached = this.checkIdempotency<RevokeReceiptV1>(req.caller.participantId, 'revoke', req.requestId, payloadHash)
      if (cached) return { ...cached, deduplicated: true }

      const ts = this.now()
      let changes = 0
      if (req.target.kind === 'binding') {
        changes = Number(
          this.db
            .prepare("UPDATE bindings SET status = 'revoked', revoked_at = ? WHERE id = ? AND status = 'active'")
            .run(ts, req.target.bindingId).changes,
        )
      } else {
        changes = Number(this.db.prepare('DELETE FROM grants WHERE id = ?').run(req.target.grantId).changes)
      }
      const receipt: RevokeReceiptV1 = { requestId: req.requestId, revoked: changes > 0, deduplicated: false }
      this.appendOutbox('revoked', { target: req.target, revoked: receipt.revoked }, ts)
      this.saveIdempotencyReceipt(req.caller.participantId, 'revoke', req.requestId, payloadHash, receipt, ts)
      return receipt
    })
  }

  /** Persist one durable audit record. */
  recordAudit(record: Omit<AuditRecordV1, 'id'>): AuditRecordV1 {
    const full: AuditRecordV1 = { id: `aud_${randomUUID()}`, ...record }
    this.db
      .prepare(
        'INSERT INTO audit_records (id, timestamp, caller_id, caller_epoch, action, scope_id, resource_ref, decision, reason, matched_rule_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        full.id,
        full.timestamp,
        full.callerId,
        full.callerEpoch,
        full.action,
        full.scopeId,
        full.resourceRef ?? null,
        full.decision,
        full.reason,
        full.matchedRuleId ?? null,
      )
    return full
  }

  /** Query participants with optional kind or scope membership filter. */
  listParticipants(query?: ParticipantsQueryV1): ParticipantV1[] {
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
      .map(r => ({ id: r.id, kind: r.kind, name: r.name, rev: r.rev, createdAt: r.created_at, updatedAt: r.updated_at }))
  }

  /** Query all scopes. */
  listScopes(): ScopeV1[] {
    const rows = this.db
      .prepare('SELECT id, name, parent_unit_id, workspace_ref, rev, created_at, updated_at FROM scopes ORDER BY id')
      .all() as Array<{ id: string; name: string; parent_unit_id: string | null; workspace_ref: string | null; rev: number; created_at: number; updated_at: number }>
    return rows.map(r => ({
      id: r.id,
      name: r.name,
      ...(r.parent_unit_id !== null ? { parentUnitId: r.parent_unit_id } : {}),
      ...(r.workspace_ref !== null ? { workspaceRef: r.workspace_ref } : {}),
      rev: r.rev,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }))
  }

  /** Query typed relations. */
  listRelations(query?: RelationsQueryV1): RelationV1[] {
    const rows = this.db
      .prepare('SELECT id, from_id, kind, to_id, scope_id, rev, metadata_json, created_at FROM relations ORDER BY id')
      .all() as Array<{ id: string; from_id: string; kind: RelationV1['kind']; to_id: string; scope_id: string; rev: number; metadata_json: string | null; created_at: number }>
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
        createdAt: r.created_at,
      }))
  }

  /** Query endpoint bindings. */
  listBindings(query?: BindingsQueryV1): EndpointBindingV1[] {
    const rows = this.db
      .prepare('SELECT id, participant_id, endpoint_ref, is_primary, epoch, status, created_at, revoked_at FROM bindings ORDER BY epoch ASC, id ASC')
      .all() as Array<{ id: string; participant_id: string; endpoint_ref: string; is_primary: number; epoch: number; status: EndpointBindingV1['status']; created_at: number; revoked_at: number | null }>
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
        createdAt: r.created_at,
        ...(r.revoked_at !== null ? { revokedAt: r.revoked_at } : {}),
      }))
  }

  /** Query capability grants, omitting expired grants unless `includeExpired` is true. */
  listGrants(query?: GrantsQueryV1): GrantV1[] {
    const now = query?.now ?? this.now()
    const rows = this.db
      .prepare('SELECT id, principal_id, capability, scope_id, resource_ref, effect, expires_at, granted_by, rev, created_at FROM grants ORDER BY id')
      .all() as Array<{ id: string; principal_id: string; capability: string; scope_id: string; resource_ref: string | null; effect: GrantV1['effect']; expires_at: number | null; granted_by: string; rev: number; created_at: number }>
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
        ...(r.expires_at !== null ? { expiresAt: r.expires_at } : {}),
        grantedBy: r.granted_by,
        rev: r.rev,
        createdAt: r.created_at,
      }))
  }

  /** Query durable audit records. */
  listAudit(query?: AuditQueryV1): AuditRecordV1[] {
    const rows = this.db
      .prepare('SELECT id, timestamp, caller_id, caller_epoch, action, scope_id, resource_ref, decision, reason, matched_rule_id FROM audit_records ORDER BY timestamp DESC, id DESC')
      .all() as Array<{ id: string; timestamp: number; caller_id: string; caller_epoch: number; action: string; scope_id: string; resource_ref: string | null; decision: 'allow' | 'deny'; reason: string; matched_rule_id: string | null }>
    const filtered = rows
      .filter(r => (query?.callerId ? r.caller_id === query.callerId : true))
      .filter(r => (query?.scopeId ? r.scope_id === query.scopeId : true))
      .map(r => ({
        id: r.id,
        timestamp: r.timestamp,
        callerId: r.caller_id,
        callerEpoch: r.caller_epoch,
        action: r.action,
        scopeId: r.scope_id,
        ...(r.resource_ref !== null ? { resourceRef: r.resource_ref } : {}),
        decision: r.decision,
        reason: r.reason,
        ...(r.matched_rule_id !== null ? { matchedRuleId: r.matched_rule_id } : {}),
      }))
    return query?.limit !== undefined ? filtered.slice(0, query.limit) : filtered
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

  private checkIdempotency<T>(callerId: string, operation: string, requestId: string, payloadHash: string): T | undefined {
    const row = this.db
      .prepare('SELECT payload_hash, receipt_json FROM idempotency_keys WHERE caller_id = ? AND operation = ? AND request_id = ?')
      .get(callerId, operation, requestId) as { payload_hash: string; receipt_json: string } | undefined
    if (!row) return undefined
    if (row.payload_hash !== payloadHash) {
      throw new OrganizationError('CONFLICT', `requestId ${requestId} reused with different payload`, { requestId, operation })
    }
    return JSON.parse(row.receipt_json) as T
  }

  private saveIdempotencyReceipt(
    callerId: string,
    operation: string,
    requestId: string,
    payloadHash: string,
    receipt: unknown,
    ts: number,
  ): void {
    this.db
      .prepare('INSERT INTO idempotency_keys (caller_id, operation, request_id, payload_hash, receipt_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(callerId, operation, requestId, payloadHash, JSON.stringify(receipt), ts)
  }
}
