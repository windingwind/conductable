/**
 * Profile-scoped SQLite configuration store for `@conductable/conductor` (ADR-0005, PI-06).
 *
 * Persists conductor enabled state, manual/adjusted serializable bindings, and explicitly
 * removed/excluded org-derived participants under
 * `$DSH_HOME/data/profiles/<profileName>/conductable-conductor/conductor.sqlite` (mode `0600`).
 */
import { closeSync, constants, mkdirSync, openSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ParticipantId } from '@conductable/api-v1/organization'
import {
  validateSerializableBindingEntry,
  type ConductorSerializableBindingConfig,
} from '../domain/binding-policy.js'

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** Minimal host context surface needed for profile-scoped path resolution. */
export interface ConductorProfilePathContext {
  get?(key: string): unknown
}

/** Persisted configuration snapshot stored by `ConductorConfigStore`. */
export interface PersistedConductorConfig {
  readonly enabled: boolean
  readonly bindings: readonly ConductorSerializableBindingConfig[]
  readonly excludedParticipantIds: readonly ParticipantId[]
}

/** Persistence handle for `@conductable/conductor` configuration. */
export interface ConductorConfigStore {
  readonly dbPath: string
  getConfig(): PersistedConductorConfig
  setEnabled(enabled: boolean): PersistedConductorConfig
  upsertBinding(binding: ConductorSerializableBindingConfig): PersistedConductorConfig
  removeBinding(participantId: ParticipantId): PersistedConductorConfig
  close(): void
}

function isInsideDir(parentDir: string, targetPath: string): boolean {
  const rel = relative(resolve(parentDir), resolve(targetPath))
  return rel.length > 0 && !rel.startsWith('..')
}

/**
 * Resolves the profile-scoped SQLite DB path for `@conductable/conductor`.
 * Returns `explicitDbPath` when provided; otherwise derives
 * `<profileRoot>/conductable-conductor/conductor.sqlite` from host `profileContext` + `dshPath`,
 * returning `undefined` when host profile context is absent (callers decide whether to fail closed
 * or fall back to an in-memory store in isolated unit tests).
 */
export function resolveConductorDbPath(
  ctx?: ConductorProfilePathContext,
  explicitDbPath?: string,
): { readonly ok: true; readonly dbPath: string | undefined } | { readonly ok: false; readonly reason: string } {
  if (explicitDbPath !== undefined && explicitDbPath.trim().length > 0) {
    return { ok: true, dbPath: explicitDbPath }
  }
  const profileContext = ctx?.get?.('profileContext') as { name?: unknown; home?: unknown } | undefined
  const dshPath = ctx?.get?.('dshPath') as ((...segments: string[]) => string) | undefined
  if (!profileContext || typeof profileContext.name !== 'string' || typeof profileContext.home !== 'string') {
    return { ok: true, dbPath: undefined }
  }
  if (typeof dshPath !== 'function') {
    return { ok: true, dbPath: undefined }
  }
  if (!SAFE_SEGMENT_RE.test(profileContext.name) || profileContext.name.includes('..')) {
    return { ok: false, reason: `unsafe profile name: ${profileContext.name}` }
  }
  const dbPath = resolve(dshPath('data', 'profiles', profileContext.name, 'conductable-conductor', 'conductor.sqlite'))
  const expectedRoot = resolve(profileContext.home, 'data', 'profiles', profileContext.name)
  if (!isInsideDir(expectedRoot, dbPath)) {
    return { ok: false, reason: 'resolved conductor DB path escapes profile root' }
  }
  return { ok: true, dbPath }
}

function applySchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS conductor_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conductor_bindings (
      participant_id TEXT PRIMARY KEY,
      config_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conductor_excluded_participants (
      participant_id TEXT PRIMARY KEY,
      updated_at TEXT NOT NULL
    );
  `)
}

/**
 * Opens the profile-scoped SQLite store for `@conductable/conductor`.
 * Creates parent directories with mode `0700` and database file with mode `0600` when on disk.
 */
export function openConductorConfigStore(
  dbPath: string,
  options?: { readonly defaultEnabled?: boolean },
): ConductorConfigStore {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
    const fd = openSync(dbPath, constants.O_CREAT | constants.O_RDWR, 0o600)
    closeSync(fd)
  }

  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec('PRAGMA busy_timeout = 5000;')
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;')
  }
  applySchema(db)

  const defaultEnabled = options?.defaultEnabled ?? true
  const existingSetting = db.prepare('SELECT enabled FROM conductor_settings WHERE id = 1').get() as
    | { enabled?: number }
    | undefined
  if (!existingSetting) {
    db.prepare('INSERT INTO conductor_settings (id, enabled, updated_at) VALUES (1, ?, ?)').run(
      defaultEnabled ? 1 : 0,
      new Date().toISOString(),
    )
  }

  const readSnapshot = (): PersistedConductorConfig => {
    const settingRow = db.prepare('SELECT enabled FROM conductor_settings WHERE id = 1').get() as
      | { enabled?: number }
      | undefined
    const enabled = settingRow ? settingRow.enabled !== 0 : defaultEnabled

    const bindingRows = db
      .prepare('SELECT config_json FROM conductor_bindings ORDER BY participant_id ASC')
      .all() as Array<{ config_json: string }>
    const bindings: ConductorSerializableBindingConfig[] = []
    for (const row of bindingRows) {
      try {
        const parsed = JSON.parse(row.config_json) as unknown
        const valid = validateSerializableBindingEntry(parsed)
        if (valid) bindings.push(valid)
      } catch {
        // Ignore corrupted JSON rows rather than crashing the host; callers see only valid entries.
      }
    }

    const excludedRows = db
      .prepare('SELECT participant_id FROM conductor_excluded_participants ORDER BY participant_id ASC')
      .all() as Array<{ participant_id: string }>
    const excludedParticipantIds = excludedRows.map(r => r.participant_id as ParticipantId)

    return { enabled, bindings, excludedParticipantIds }
  }

  return {
    dbPath,
    getConfig: readSnapshot,
    setEnabled(enabled: boolean): PersistedConductorConfig {
      db.prepare(
        'INSERT INTO conductor_settings (id, enabled, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at',
      ).run(enabled ? 1 : 0, new Date().toISOString())
      return readSnapshot()
    },
    upsertBinding(binding: ConductorSerializableBindingConfig): PersistedConductorConfig {
      const valid = validateSerializableBindingEntry(binding)
      if (!valid) {
        throw new Error('INVALID: conductor binding is not strictly serializable')
      }
      const now = new Date().toISOString()
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare(
          'INSERT INTO conductor_bindings (participant_id, config_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(participant_id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at',
        ).run(valid.participantId, JSON.stringify(valid), now)
        db.prepare('DELETE FROM conductor_excluded_participants WHERE participant_id = ?').run(valid.participantId)
        db.exec('COMMIT')
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
      return readSnapshot()
    },
    removeBinding(participantId: ParticipantId): PersistedConductorConfig {
      const now = new Date().toISOString()
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare('DELETE FROM conductor_bindings WHERE participant_id = ?').run(participantId)
        db.prepare(
          'INSERT INTO conductor_excluded_participants (participant_id, updated_at) VALUES (?, ?) ON CONFLICT(participant_id) DO UPDATE SET updated_at = excluded.updated_at',
        ).run(participantId, now)
        db.exec('COMMIT')
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
      return readSnapshot()
    },
    close(): void {
      db.close()
    },
  }
}
