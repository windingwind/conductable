/**
 * Canary secret encoder and multi-surface leak scanner for real-host credential-isolation gates
 * (`tests/host/credentials/`, R08, m6, ADR-0006, ADR-0007).
 *
 * Expands every planted or minted canary secret into raw, base64, base64url, hex (lower/upper),
 * and URL-encoded forms so encoded leaks are caught alongside raw leaks, without ever echoing
 * secret material in error messages.
 */
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

/** One encoded representation of a canary secret to search for. */
export interface CanaryForm {
  readonly label: string
  readonly encoding: 'raw' | 'base64' | 'base64url' | 'hex-lower' | 'hex-upper' | 'url-encoded'
  readonly needle: string
}

/** One detected canary hit; never includes the secret value itself. */
export interface CanaryHit {
  readonly surface: string
  readonly label: string
  readonly encoding: CanaryForm['encoding']
}

/** Expand a secret into all encodings scanned across DTOs, ledgers, traces, prompts, and schemas. */
export function expandCanaryForms(label: string, secret: string): readonly CanaryForm[] {
  if (secret.length === 0) return []
  const buf = Buffer.from(secret, 'utf8')
  const forms: CanaryForm[] = [
    { label, encoding: 'raw', needle: secret },
    { label, encoding: 'base64', needle: buf.toString('base64') },
    { label, encoding: 'base64url', needle: buf.toString('base64url') },
    { label, encoding: 'hex-lower', needle: buf.toString('hex') },
    { label, encoding: 'hex-upper', needle: buf.toString('hex').toUpperCase() },
  ]
  const urlEncoded = encodeURIComponent(secret)
  if (urlEncoded !== secret) {
    forms.push({ label, encoding: 'url-encoded', needle: urlEncoded })
  }
  return forms
}

/** Scan a string surface for any canary form; returns all hits without echoing secret values. */
export function scanStringForCanaries(
  surface: string,
  text: string,
  forms: readonly CanaryForm[],
): CanaryHit[] {
  const hits: CanaryHit[] = []
  for (const form of forms) {
    if (form.needle.length > 0 && text.includes(form.needle)) {
      hits.push({ surface, label: form.label, encoding: form.encoding })
    }
  }
  return hits
}

/** Serialize any JSON-compatible value and scan it for canary leaks. */
export function scanValueForCanaries(
  surface: string,
  value: unknown,
  forms: readonly CanaryForm[],
): CanaryHit[] {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value)
  if (!serialized) return []
  return scanStringForCanaries(surface, serialized, forms)
}

/** Read every user table and row from a SQLite file into a JSON string for scanning. */
export function dumpSqliteForScan(dbPath: string): string {
  if (!existsSync(dbPath)) return ''
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>
    const dump: Record<string, unknown[]> = {}
    for (const { name } of tables) {
      dump[name] = db.prepare(`SELECT * FROM "${name}"`).all()
    }
    return JSON.stringify(dump)
  } finally {
    db.close()
  }
}

/** Throw a descriptive error (without secret values) if any canary hit was detected. */
export function assertNoCanaryHits(hits: readonly CanaryHit[]): void {
  if (hits.length === 0) return
  const summary = hits.map(h => `${h.surface} [${h.label}:${h.encoding}]`).join(', ')
  throw new Error(`Canary secret leaked into ${hits.length} surface(s): ${summary}`)
}
