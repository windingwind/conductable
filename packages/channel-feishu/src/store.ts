/**
 * Profile-scoped SQLite correlation, inbound deduplication, and cursor store for
 * `@conductable/channel-feishu` (ADR-0005, ADR-0013 §A.5).
 *
 * Owns an independent `node:sqlite` (`DatabaseSync`) database under
 * `$DSH_HOME/data/profiles/<profileName>/conductable-channel-feishu/channel.sqlite`.
 * Never stores `appSecret`, `verificationToken`, `encryptKey`, `tenant_access_token`, or
 * `channelIdentity` assertions.
 */
import { mkdirSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { conductableError } from '@conductable/api-v1/common'

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const DEFAULT_MAX_DEDUPE_ROWS = 10_000

/** Minimal host context surface needed for profile-scoped path resolution. */
export interface FeishuProfilePathContext {
  get(key: string): unknown
}

/** Persisted outbound correlation record keyed by `(deliveryId, endpointRef)`. */
export interface FeishuOutboundCorrelationRow {
  readonly deliveryId: string
  readonly endpointRef: string
  readonly externalMessageId: string | null
  readonly status: 'delivered' | 'in_doubt' | 'failed'
  readonly retryable: boolean
  readonly errorCode: string | null
  readonly reason: string | null
  readonly nextRetryAt: number | null
  readonly updatedAt: number
}

function isInsideDir(parentDir: string, targetPath: string): boolean {
  const rel = relative(resolve(parentDir), resolve(targetPath))
  return rel.length > 0 && !rel.startsWith('..')
}

/**
 * Resolve the SQLite path for `@conductable/channel-feishu`.
 * Uses `explicitDbPath` when provided; otherwise derives a profile-scoped path from
 * host `profileContext` and `dshPath`, failing closed if either is missing or invalid.
 */
export function resolveFeishuDbPath(ctx?: FeishuProfilePathContext, explicitDbPath?: string): string {
  if (explicitDbPath !== undefined && explicitDbPath.trim().length > 0) return explicitDbPath
  const profileContext = ctx?.get('profileContext') as { name?: unknown; home?: unknown } | undefined
  const dshPath = ctx?.get('dshPath') as ((...segments: string[]) => string) | undefined
  if (!profileContext || typeof profileContext.name !== 'string' || typeof profileContext.home !== 'string') {
    throw conductableError('UNAVAILABLE', 'missing host profileContext for profile-scoped feishu channel DB')
  }
  if (typeof dshPath !== 'function') {
    throw conductableError('UNAVAILABLE', 'missing host dshPath for profile-scoped feishu channel DB')
  }
  if (!SAFE_SEGMENT_RE.test(profileContext.name) || profileContext.name.includes('..')) {
    throw conductableError('INVALID', `unsafe profile name: ${profileContext.name}`)
  }
  const dbPath = resolve(dshPath('data', 'profiles', profileContext.name, 'conductable-channel-feishu', 'channel.sqlite'))
  const expectedRoot = resolve(profileContext.home, 'data', 'profiles', profileContext.name)
  if (!isInsideDir(expectedRoot, dbPath)) {
    throw conductableError('INVALID', 'resolved feishu channel DB path escapes profile root')
  }
  return dbPath
}

/** SQLite-backed store for Feishu outbound correlations, inbound dedupe, and sequence cursor. */
export class FeishuChannelStore {
  private readonly db: DatabaseSync
  private readonly maxDedupeRows: number

  constructor(dbPath: string, maxDedupeRows = DEFAULT_MAX_DEDUPE_ROWS) {
    mkdirSync(dirname(dbPath), { recursive: true })
    this.db = new DatabaseSync(dbPath)
    this.maxDedupeRows = maxDedupeRows
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec('PRAGMA synchronous = NORMAL;')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS outbound_correlations (
        delivery_id TEXT NOT NULL,
        endpoint_ref TEXT NOT NULL,
        external_message_id TEXT,
        status TEXT NOT NULL,
        retryable INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,
        reason TEXT,
        next_retry_at INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (delivery_id, endpoint_ref)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS inbound_dedupe (
        event_id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        processed_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS channel_cursor (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS unresolved_cursors (
        cursor_key TEXT NOT NULL,
        cursor_value INTEGER NOT NULL,
        event_id TEXT NOT NULL,
        recorded_at INTEGER NOT NULL,
        PRIMARY KEY (cursor_key, cursor_value)
      ) STRICT;
    `)
  }

  /** Record or update an outbound delivery correlation entry keyed by `(deliveryId, endpointRef)`. */
  recordCorrelation(row: FeishuOutboundCorrelationRow): void {
    this.db
      .prepare(
        `INSERT INTO outbound_correlations (delivery_id, endpoint_ref, external_message_id, status, retryable, error_code, reason, next_retry_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(delivery_id, endpoint_ref) DO UPDATE SET
           external_message_id = excluded.external_message_id,
           status = excluded.status,
           retryable = excluded.retryable,
           error_code = excluded.error_code,
           reason = excluded.reason,
           next_retry_at = excluded.next_retry_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        row.deliveryId,
        row.endpointRef,
        row.externalMessageId,
        row.status,
        row.retryable ? 1 : 0,
        row.errorCode,
        row.reason,
        row.nextRetryAt,
        row.updatedAt,
      )
  }

  /** Look up a persisted outbound delivery correlation by `(deliveryId, endpointRef)`. */
  getCorrelation(deliveryId: string, endpointRef: string): FeishuOutboundCorrelationRow | undefined {
    const raw = this.db
      .prepare(
        `SELECT delivery_id, endpoint_ref, external_message_id, status, retryable, error_code, reason, next_retry_at, updated_at
         FROM outbound_correlations WHERE delivery_id = ? AND endpoint_ref = ?`,
      )
      .get(deliveryId, endpointRef) as Record<string, unknown> | undefined
    if (!raw) return undefined
    return {
      deliveryId: String(raw['delivery_id']),
      endpointRef: String(raw['endpoint_ref']),
      externalMessageId: raw['external_message_id'] === null ? null : String(raw['external_message_id']),
      status: raw['status'] as FeishuOutboundCorrelationRow['status'],
      retryable: Number(raw['retryable']) === 1,
      errorCode: raw['error_code'] === null ? null : String(raw['error_code']),
      reason: raw['reason'] === null ? null : String(raw['reason']),
      nextRetryAt: raw['next_retry_at'] === null ? null : Number(raw['next_retry_at']),
      updatedAt: Number(raw['updated_at']),
    }
  }

  /** Check whether an inbound event ID was already processed. */
  hasInboundEvent(eventId: string): boolean {
    const row = this.db.prepare('SELECT 1 FROM inbound_dedupe WHERE event_id = ?').get(eventId)
    return row !== undefined
  }

  /** Record a processed inbound event ID and prune old entries beyond `maxDedupeRows`. */
  recordInboundEvent(eventId: string, requestId: string, processedAt: number): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO inbound_dedupe (event_id, request_id, processed_at)
         VALUES (?, ?, ?)`,
      )
      .run(eventId, requestId, processedAt)
    const countRow = this.db.prepare('SELECT COUNT(*) AS c FROM inbound_dedupe').get() as { c: number }
    if (countRow.c > this.maxDedupeRows) {
      const excess = countRow.c - this.maxDedupeRows
      this.db
        .prepare(
          `DELETE FROM inbound_dedupe WHERE event_id IN (
             SELECT event_id FROM inbound_dedupe ORDER BY processed_at ASC LIMIT ?
           )`,
        )
        .run(excess)
    }
  }

  /**
   * Record an in-flight / unresolved inbound event at `cursor` BEFORE awaiting dispatch so
   * concurrent later successes (or host crashes mid-flight) cannot advance the resume cursor past
   * this event until it settles.
   */
  recordInboundPending(
    eventId: string,
    recordedAt: number,
    cursor?: { readonly key: string; readonly value: number },
  ): void {
    if (cursor === undefined) return
    this.db
      .prepare(
        `INSERT OR REPLACE INTO unresolved_cursors (cursor_key, cursor_value, event_id, recorded_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(cursor.key, cursor.value, eventId, recordedAt)
  }

  /**
   * Clear a pending cursor entry for a permanently rejected (non-retryable) event and advance
   * the safe resume cursor if later settled events were waiting behind it.
   */
  clearInboundPending(
    processedAt: number,
    cursor?: { readonly key: string; readonly value: number },
  ): void {
    if (cursor === undefined) return
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare('DELETE FROM unresolved_cursors WHERE cursor_key = ? AND cursor_value = ?')
        .run(cursor.key, cursor.value)
      const maxKey = `max_settled:${cursor.key}`
      const maxSettled = Number(this.getCursor(maxKey) ?? '-1')
      if (maxSettled >= 0) {
        const minRow = this.db
          .prepare('SELECT MIN(cursor_value) AS min_unres FROM unresolved_cursors WHERE cursor_key = ?')
          .get(cursor.key) as { min_unres: number | null }
        const safeTarget =
          minRow.min_unres === null ? maxSettled : Math.min(maxSettled, minRow.min_unres - 1)
        const prevSafe = Number(this.getCursor(cursor.key) ?? '-1')
        if (safeTarget > prevSafe) {
          this.setCursor(cursor.key, String(safeTarget), processedAt)
        }
      }
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  /**
   * Atomically record a processed inbound event ID and (optionally) advance the safe monotonic
   * resume cursor inside a single SQLite transaction, never advancing past any unresolved earlier
   * cursor in `unresolved_cursors`. Called only after command dispatch succeeds.
   */
  recordInboundSuccess(
    eventId: string,
    requestId: string,
    processedAt: number,
    cursor?: { readonly key: string; readonly value: number },
  ): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.recordInboundEvent(eventId, requestId, processedAt)
      if (cursor !== undefined) {
        this.db
          .prepare('DELETE FROM unresolved_cursors WHERE cursor_key = ? AND cursor_value = ?')
          .run(cursor.key, cursor.value)
        const maxKey = `max_settled:${cursor.key}`
        const prevMax = Number(this.getCursor(maxKey) ?? '-1')
        const nextMax = Math.max(prevMax, cursor.value)
        this.setCursor(maxKey, String(nextMax), processedAt)

        const minRow = this.db
          .prepare('SELECT MIN(cursor_value) AS min_unres FROM unresolved_cursors WHERE cursor_key = ?')
          .get(cursor.key) as { min_unres: number | null }
        const safeTarget =
          minRow.min_unres === null ? nextMax : Math.min(nextMax, minRow.min_unres - 1)
        const prevSafe = Number(this.getCursor(cursor.key) ?? '-1')
        if (safeTarget > prevSafe) {
          this.setCursor(cursor.key, String(safeTarget), processedAt)
        }
      }
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  /** Persist a monotonically increasing cursor (e.g. `last_sequence`). */
  setCursor(key: string, value: string, updatedAt: number): void {
    this.db
      .prepare(
        `INSERT INTO channel_cursor (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, updatedAt)
  }

  /** Read a persisted cursor value. */
  getCursor(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM channel_cursor WHERE key = ?').get(key) as
      | { value: string }
      | undefined
    return row?.value
  }

  /** Close the underlying SQLite handle. */
  close(): void {
    this.db.close()
  }
}
