/**
 * Lightweight JSON persistence for newly created Claude sessions before their first SDK turn
 * writes a native transcript file on disk (M13). Removed as soon as SDK `init` confirms persistence.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { PersistedClaudeSession } from '../domain/types.js'

const STORE_FILENAME = 'conductable-pending-sessions.json'

/** Reads all pending sessions stored under `configDir`, returning an empty list if absent. */
export function readPendingSessions(configDir: string): PersistedClaudeSession[] {
  const filePath = join(configDir, STORE_FILENAME)
  if (!existsSync(filePath)) return []
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isPersistedSession)
  } catch {
    // Documented fallback: unreadable or corrupted pending-session file returns empty list.
    return []
  }
}

/** Appends or replaces a pending session entry under `configDir` atomically-enough for M2. */
export function writePendingSession(configDir: string, session: PersistedClaudeSession): void {
  const filePath = join(configDir, STORE_FILENAME)
  mkdirSync(dirname(filePath), { recursive: true })
  const existing = readPendingSessions(configDir).filter((s) => s.nativeId !== session.nativeId)
  existing.push(session)
  writeFileSync(filePath, JSON.stringify(existing, null, 2) + '\n', 'utf8')
}

/** Removes a pending session entry once Claude Code's native transcript exists on disk. */
export function removePendingSession(configDir: string, nativeId: string): void {
  const filePath = join(configDir, STORE_FILENAME)
  if (!existsSync(filePath)) return
  const remaining = readPendingSessions(configDir).filter((s) => s.nativeId !== nativeId)
  writeFileSync(filePath, JSON.stringify(remaining, null, 2) + '\n', 'utf8')
}

function isPersistedSession(value: unknown): value is PersistedClaudeSession {
  if (typeof value !== 'object' || value === null) return false
  const rec = value as Record<string, unknown>
  return typeof rec['nativeId'] === 'string' && typeof rec['cwd'] === 'string'
}
