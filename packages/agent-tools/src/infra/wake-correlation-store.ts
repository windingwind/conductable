/**
 * Durable wake correlation store for `@conductable/agent-tools` endpoint transports.
 *
 * Persists `deliveryId -> { requestId, attempt, status }` in profile-scoped SQLite
 * (`0600`, WAL) BEFORE session wake dispatch so:
 * 1. Batched peers share the primary wake `requestId` across plugin reloads when `in_doubt`.
 * 2. Conclusive retryable rejections (`CONFLICT` / `UNAVAILABLE`) advance `attempt` so the
 *    next retry uses a fresh `requestId` instead of replaying a terminal failure in the ledger.
 * 3. Resolved wakes (`delivered` or terminal `failed`) are deleted immediately (no unbounded growth).
 */
import { closeSync, constants, mkdirSync, openSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { RequestId } from '@conductable/api-v1/common'
import type { DeliveryId } from '@conductable/api-v1/messaging'

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** Lifecycle status of an unresolved or retryable wake correlation entry. */
export type WakeCorrelationStatus = 'in_doubt' | 'retryable_failed'

/** Persisted wake correlation record for a single delivery member. */
export interface WakeCorrelationRecord {
  readonly deliveryId: DeliveryId
  readonly requestId: RequestId
  readonly attempt: number
  readonly status: WakeCorrelationStatus
}

/** Persistence interface for tracking unresolved and retryable agent wake attempts. */
export interface WakeCorrelationStore {
  get(deliveryId: DeliveryId): WakeCorrelationRecord | undefined
  recordDispatch(deliveryIds: readonly DeliveryId[], requestId: RequestId, attempt: number): void
  markRetryableFailed(deliveryIds: readonly DeliveryId[], requestId: RequestId, attempt: number): void
  clear(deliveryIds: readonly DeliveryId[]): void
  size(): number
  close(): void
}

/** Minimal host context surface needed for optional profile-scoped path resolution. */
export interface AgentToolsProfileContext {
  get(key: string): unknown
}

function isInsideDir(parentDir: string, targetPath: string): boolean {
  const rel = relative(resolve(parentDir), resolve(targetPath))
  return rel.length > 0 && !rel.startsWith('..')
}

/**
 * Resolve a profile-scoped SQLite path for wake correlations when `explicitDbPath`
 * or host `profileContext` + `dshPath` are available; otherwise return `undefined`
 * so lightweight/standalone hosts fall back to an in-memory store.
 */
export function resolveWakeCorrelationDbPath(
  ctx?: AgentToolsProfileContext,
  explicitDbPath?: string,
): string | undefined {
  if (explicitDbPath !== undefined && explicitDbPath.trim().length > 0) return explicitDbPath
  const profile = ctx?.get('profileContext') as { name?: unknown; home?: unknown } | undefined
  const dshPath = ctx?.get('dshPath') as ((...segments: string[]) => string) | undefined
  if (!profile || typeof profile.name !== 'string' || typeof profile.home !== 'string' || typeof dshPath !== 'function') {
    return undefined
  }
  if (!SAFE_SEGMENT_RE.test(profile.name) || profile.name.includes('..')) return undefined
  const dbPath = resolve(dshPath('data', 'profiles', profile.name, 'conductable-agent-tools', 'wake-correlations.sqlite'))
  const expectedRoot = resolve(profile.home, 'data', 'profiles', profile.name)
  return isInsideDir(expectedRoot, dbPath) ? dbPath : undefined
}

function ensurePrivateFile(dbPath: string): void {
  if (dbPath === ':memory:') return
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
  const fd = openSync(dbPath, constants.O_CREAT | constants.O_RDWR, 0o600)
  closeSync(fd)
}

function runInTransaction(db: DatabaseSync, fn: () => void): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    fn()
    db.exec('COMMIT')
  } catch (err) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // Ignore rollback errors if transaction already aborted.
    }
    throw err
  }
}

interface CorrelationRow {
  readonly delivery_id: string
  readonly request_id: string
  readonly attempt: number
  readonly status: WakeCorrelationStatus
}

/** Create a durable SQLite-backed `WakeCorrelationStore` (`0600`, WAL). */
export function createSqliteWakeCorrelationStore(dbPath: string): WakeCorrelationStore {
  ensurePrivateFile(dbPath)
  const db = new DatabaseSync(dbPath)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS wake_correlations (
      delivery_id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      status TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `)

  const selectStmt = db.prepare(
    'SELECT delivery_id, request_id, attempt, status FROM wake_correlations WHERE delivery_id = ?',
  )
  const upsertStmt = db.prepare(`
    INSERT INTO wake_correlations (delivery_id, request_id, attempt, status, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(delivery_id) DO UPDATE SET
      request_id = excluded.request_id,
      attempt = excluded.attempt,
      status = excluded.status,
      updated_at = excluded.updated_at
  `)
  const deleteStmt = db.prepare('DELETE FROM wake_correlations WHERE delivery_id = ?')
  const countStmt = db.prepare('SELECT COUNT(*) AS cnt FROM wake_correlations')

  const writeBatch = (
    deliveryIds: readonly DeliveryId[],
    requestId: RequestId,
    attempt: number,
    status: WakeCorrelationStatus,
  ): void => {
    if (deliveryIds.length === 0) return
    const now = Date.now()
    runInTransaction(db, () => {
      for (const deliveryId of deliveryIds) {
        upsertStmt.run(deliveryId, requestId, attempt, status, now)
      }
    })
  }

  return {
    get(deliveryId: DeliveryId): WakeCorrelationRecord | undefined {
      const row = selectStmt.get(deliveryId) as CorrelationRow | undefined
      if (!row) return undefined
      return {
        deliveryId: row.delivery_id,
        requestId: row.request_id as RequestId,
        attempt: row.attempt,
        status: row.status,
      }
    },
    recordDispatch(deliveryIds, requestId, attempt) {
      writeBatch(deliveryIds, requestId, attempt, 'in_doubt')
    },
    markRetryableFailed(deliveryIds, requestId, attempt) {
      writeBatch(deliveryIds, requestId, attempt, 'retryable_failed')
    },
    clear(deliveryIds) {
      if (deliveryIds.length === 0) return
      runInTransaction(db, () => {
        for (const deliveryId of deliveryIds) deleteStmt.run(deliveryId)
      })
    },
    size(): number {
      const row = countStmt.get() as { cnt: number } | undefined
      return row?.cnt ?? 0
    },
    close(): void {
      db.close()
    },
  }
}

/** Create an in-memory `WakeCorrelationStore` for unit tests and hosts without profile storage. */
export function createInMemoryWakeCorrelationStore(): WakeCorrelationStore {
  const entries = new Map<DeliveryId, WakeCorrelationRecord>()
  const writeBatch = (
    deliveryIds: readonly DeliveryId[],
    requestId: RequestId,
    attempt: number,
    status: WakeCorrelationStatus,
  ): void => {
    for (const deliveryId of deliveryIds) {
      entries.set(deliveryId, { deliveryId, requestId, attempt, status })
    }
  }
  return {
    get: deliveryId => entries.get(deliveryId),
    recordDispatch: (deliveryIds, requestId, attempt) => writeBatch(deliveryIds, requestId, attempt, 'in_doubt'),
    markRetryableFailed: (deliveryIds, requestId, attempt) =>
      writeBatch(deliveryIds, requestId, attempt, 'retryable_failed'),
    clear(deliveryIds) {
      for (const deliveryId of deliveryIds) entries.delete(deliveryId)
    },
    size: () => entries.size,
    close() {
      entries.clear()
    },
  }
}
