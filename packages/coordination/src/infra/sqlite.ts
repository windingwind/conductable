/**
 * Profile-scoped SQLite storage and schema initialization for `@conductable/coordination` (ADR-0005, ADR-0010).
 *
 * Owns an independent `node:sqlite` (`DatabaseSync`) database under
 * `$DSH_HOME/data/profiles/<profileName>/conductable-coordination/coordination.sqlite`,
 * failing closed if host `profileContext` or `dshPath` is unavailable unless an explicit `dbPath` is passed.
 */
import { mkdirSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { conductableError, type ConductableErrorCode } from '@conductable/api-v1/common'

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const SCHEMA_VERSION = 1

/** Supported SQLite journal modes per ADR-0005. */
export type JournalMode = 'WAL' | 'DELETE' | 'TRUNCATE' | 'PERSIST'

/** Minimal host context surface needed for profile-scoped path resolution. */
export interface ProfilePathContext {
  /** Reads a service or value from the Cordis host context. */
  get(key: string): unknown
}

/** Typed boundary error thrown by `@conductable/coordination` internals. */
export class CoordinationError extends Error {
  readonly code: ConductableErrorCode
  readonly detail: Readonly<Record<string, unknown>> | undefined

  constructor(code: ConductableErrorCode, message: string, detail?: Readonly<Record<string, unknown>>) {
    super(message)
    this.name = 'CoordinationError'
    this.code = code
    this.detail = detail
  }

  /** Converts this error into a boundary-safe `ConductableErrorV1`. */
  toV1() {
    return conductableError(this.code, this.message, this.detail)
  }
}

function isInsideDir(parentDir: string, targetPath: string): boolean {
  const rel = relative(resolve(parentDir), resolve(targetPath))
  return rel.length > 0 && !rel.startsWith('..')
}

/**
 * Resolves the database path for `@conductable/coordination`.
 * Uses `explicitDbPath` when provided; otherwise derives a profile-scoped path from
 * host `profileContext` and `dshPath`, failing closed if either is missing or invalid.
 */
export function resolveCoordinationDbPath(ctx?: ProfilePathContext, explicitDbPath?: string): string {
  if (explicitDbPath !== undefined && explicitDbPath.trim().length > 0) return explicitDbPath
  const profileContext = ctx?.get('profileContext') as { name?: unknown; home?: unknown } | undefined
  const dshPath = ctx?.get('dshPath') as ((...segments: string[]) => string) | undefined
  if (!profileContext || typeof profileContext.name !== 'string' || typeof profileContext.home !== 'string') {
    throw new CoordinationError('UNAVAILABLE', 'missing host profileContext for profile-scoped coordination DB')
  }
  if (typeof dshPath !== 'function') {
    throw new CoordinationError('UNAVAILABLE', 'missing host dshPath for profile-scoped coordination DB')
  }
  if (!SAFE_SEGMENT_RE.test(profileContext.name) || profileContext.name.includes('..')) {
    throw new CoordinationError('INVALID', 'unsafe profile name for coordination DB')
  }
  const dbPath = dshPath('data', 'profiles', profileContext.name, 'conductable-coordination', 'coordination.sqlite')
  if (!isInsideDir(profileContext.home, dbPath)) {
    throw new CoordinationError('FORBIDDEN', 'resolved coordination DB path escapes profile home')
  }
  return dbPath
}

const SCHEMA_V1_DDL = `
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  requester TEXT NOT NULL,
  owner TEXT NOT NULL,
  parent_task_id TEXT,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('exclusive', 'collaborative')),
  completion_criteria_json TEXT NOT NULL,
  report_routes_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open', 'active', 'completed', 'cancelled')),
  completion_evidence_json TEXT,
  reviewer_evidence_json TEXT,
  cancel_reason TEXT,
  revision INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_tasks_scope_state ON tasks (scope_id, state);

CREATE TABLE IF NOT EXISTS assignments (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  participant_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('exclusive', 'collaborative')),
  state TEXT NOT NULL CHECK (state IN ('offered', 'claimed', 'active', 'completed', 'released', 'cancelled')),
  grant_id TEXT,
  lease_id TEXT,
  revision INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_exclusive_claimed_task
  ON assignments (task_id)
  WHERE mode = 'exclusive' AND state IN ('claimed', 'active');

CREATE INDEX IF NOT EXISTS ix_assignments_task ON assignments (task_id);
CREATE INDEX IF NOT EXISTS ix_assignments_participant ON assignments (participant_id);

CREATE TABLE IF NOT EXISTS execution_leases (
  lease_id TEXT PRIMARY KEY,
  session_ref_id TEXT NOT NULL UNIQUE,
  session_ref_json TEXT NOT NULL,
  assignment_id TEXT NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  provider_generation INTEGER NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  assignment_id TEXT NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
  session_ref_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'running', 'completed', 'failed', 'in-doubt', 'cancelled')),
  max_attempts INTEGER NOT NULL CHECK (max_attempts >= 1),
  attempt_count INTEGER NOT NULL CHECK (attempt_count >= 0),
  result_ref_json TEXT,
  revision INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_runs_task ON runs (task_id);
CREATE INDEX IF NOT EXISTS ix_runs_assignment ON runs (assignment_id);

CREATE TABLE IF NOT EXISTS attempts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL CHECK (idx >= 1),
  state TEXT NOT NULL CHECK (state IN ('running', 'completed', 'failed', 'in-doubt', 'cancelled')),
  reason TEXT NOT NULL,
  evidence_json TEXT,
  command_ids_json TEXT NOT NULL,
  turn_refs_json TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_attempts_run_idx ON attempts (run_id, idx);

CREATE TABLE IF NOT EXISTS task_reports (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  assignment_id TEXT,
  run_id TEXT,
  attempt_id TEXT,
  author TEXT NOT NULL,
  recipients_json TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  evidence_json TEXT,
  delivery_status TEXT NOT NULL CHECK (delivery_status IN ('queued', 'delivered', 'stored-only')),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_task_reports_task ON task_reports (task_id);

CREATE TABLE IF NOT EXISTS coordination_command_ledger (
  namespace TEXT NOT NULL,
  request_id TEXT NOT NULL,
  command_name TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (namespace, request_id)
);

CREATE TABLE IF NOT EXISTS coordination_outbox (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('grant.revoke', 'report.deliver')),
  task_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_coordination_outbox_status ON coordination_outbox (status, created_at);

CREATE TABLE IF NOT EXISTS coordination_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  event_json TEXT NOT NULL
);
`

/** Opens and initializes the `@conductable/coordination` SQLite database. */
export function openCoordinationDb(dbPath: string, journalMode: JournalMode = 'WAL'): DatabaseSync {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true })
  }
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA foreign_keys = ON;')
    if (dbPath !== ':memory:') {
      db.exec(`PRAGMA journal_mode = ${journalMode};`)
    }
    db.exec('PRAGMA busy_timeout = 5000;')
    const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
    const currentVersion = row?.user_version ?? 0
    if (currentVersion > SCHEMA_VERSION) {
      throw new CoordinationError('UNAVAILABLE', `unsupported coordination schema version ${currentVersion}`)
    }
    if (currentVersion < SCHEMA_VERSION) {
      db.exec(SCHEMA_V1_DDL)
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`)
    }
    return db
  } catch (err) {
    db.close()
    throw err
  }
}

/** Runs `fn` inside a `BEGIN IMMEDIATE` SQLite transaction with automatic rollback on error. */
export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  let committed = false
  try {
    const result = fn()
    db.exec('COMMIT')
    committed = true
    return result
  } finally {
    if (!committed) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Ignore rollback failure when connection is already closed/aborted.
      }
    }
  }
}
