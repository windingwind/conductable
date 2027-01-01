/**
 * Canary secret encoder and multi-surface leak scanner for real-host credential-isolation gates
 * (`tests/host/credentials/`, R08, m6, ADR-0006, ADR-0007).
 *
 * Expands every planted canary secret into raw, base64 (all 3 byte alignments), base64url (all 3
 * byte alignments), hex (lower/upper), and URL-encoded forms so encoded or embedded leaks are
 * caught alongside raw leaks, without ever echoing secret material in error messages.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** One encoded representation of a canary secret to search for. */
export interface CanaryForm {
  readonly label: string
  readonly encoding:
    | 'raw'
    | 'base64'
    | 'base64-shift0'
    | 'base64-shift1'
    | 'base64-shift2'
    | 'base64url'
    | 'base64url-shift0'
    | 'base64url-shift1'
    | 'base64url-shift2'
    | 'hex-lower'
    | 'hex-upper'
    | 'url-encoded'
  readonly needle: string
}

/** One detected canary hit; never includes the secret value itself. */
export interface CanaryHit {
  readonly surface: string
  readonly label: string
  readonly encoding: CanaryForm['encoding']
}

function shiftedBase64Inner(buf: Buffer, shift: 0 | 1 | 2, encoding: 'base64' | 'base64url'): string | undefined {
  // Align `buf` at offset `shift mod 3`. For shift 0, drop only the trailing partial group/padding
  // (last 4 chars) when `buf.length % 3 !== 0`; for shifts 1 and 2, drop both the leading 4 chars
  // (covering the filler + leading partial group) and trailing 4 chars so the remaining core
  // substring matches whenever `buf` is embedded inside a larger base64/base64url payload.
  if (shift === 0) {
    if (buf.length % 3 === 0) return undefined
    const encoded = buf.toString(encoding)
    if (encoded.length <= 8) return undefined
    return encoded.slice(0, -4)
  }
  const padded = Buffer.concat([Buffer.alloc(shift, 0x78), buf])
  const encoded = padded.toString(encoding)
  if (encoded.length <= 12) return undefined
  return encoded.slice(4, -4)
}

/** Expand a secret into all encodings scanned across DTOs, ledgers, traces, prompts, schemas, and files. */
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
  for (const shift of [0, 1, 2] as const) {
    const b64 = shiftedBase64Inner(buf, shift, 'base64')
    if (b64) forms.push({ label, encoding: `base64-shift${shift}`, needle: b64 })
    const b64u = shiftedBase64Inner(buf, shift, 'base64url')
    if (b64u) forms.push({ label, encoding: `base64url-shift${shift}`, needle: b64u })
  }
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

/**
 * Recursively walk `rootDir` and scan every regular file (excluding `excludePaths`), dumping
 * `*.sqlite`/`*.db` tables as JSON and scanning raw file bytes as UTF-8/latin1 text.
 */
export function walkAndScanDirectory(
  rootDir: string,
  excludePaths: readonly string[],
  forms: readonly CanaryForm[],
): { readonly scannedFiles: readonly string[]; readonly hits: readonly CanaryHit[] } {
  const excluded = new Set(excludePaths.map(p => resolve(p)))
  const scannedFiles: string[] = []
  const hits: CanaryHit[] = []

  const visit = (dir: string): void => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir)) {
      const fullPath = join(dir, entry)
      const resolvedPath = resolve(fullPath)
      if (excluded.has(resolvedPath)) continue
      const st = statSync(fullPath)
      if (st.isDirectory()) {
        visit(fullPath)
      } else if (st.isFile()) {
        const rel = relative(rootDir, fullPath)
        scannedFiles.push(rel)
        if (fullPath.endsWith('.sqlite') || fullPath.endsWith('.db')) {
          hits.push(...scanStringForCanaries(`sqlite:${rel}`, dumpSqliteForScan(fullPath), forms))
        }
        const rawText = readFileSync(fullPath, 'utf8')
        hits.push(...scanStringForCanaries(`file:${rel}`, rawText, forms))
      }
    }
  }

  visit(rootDir)
  return { scannedFiles, hits }
}

/** Throw a descriptive error (without secret values) if any canary hit was detected. */
export function assertNoCanaryHits(hits: readonly CanaryHit[]): void {
  if (hits.length === 0) return
  const summary = hits.map(h => `${h.surface} [${h.label}:${h.encoding}]`).join(', ')
  throw new Error(`Canary secret leaked into ${hits.length} surface(s): ${summary}`)
}
