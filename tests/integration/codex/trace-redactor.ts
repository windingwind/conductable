/**
 * Deterministic redactor for Codex App Server wire traces before committing fixtures.
 *
 * Strips host-issued binding tokens, bearer headers, local absolute paths, installation IDs,
 * and local hostnames so committed traces contain zero credentials or machine identifiers.
 */

/** Secret values to scrub with deterministic labels during trace redaction. */
export interface RedactionContext {
  /** Known runtime secrets to replace with `<REDACTED_<label>>`. */
  readonly secrets: ReadonlyArray<{ readonly value: string; readonly label: string }>
}

const ABS_PATH_RE = /\/(?:Users|Volumes|private|var\/folders|home|tmp)\/[^\s"',}\]\\]+/g
const BEARER_RE = /Bearer\s+[A-Za-z0-9._\-+/=]+/g
const SECRET_KEY_RE = /token|secret|password|authorization|cookie|api_?key|installationId/i

/** Scrubs known secrets, bearer tokens, and local absolute paths from a string. */
export function redactString(input: string, ctx: RedactionContext): string {
  let out = input
  for (const { value, label } of ctx.secrets) {
    if (value) out = out.split(value).join(`<REDACTED_${label}>`)
  }
  return out.replace(BEARER_RE, 'Bearer <REDACTED_TOKEN>').replace(ABS_PATH_RE, '<REDACTED_PATH>')
}

/** Recursively redacts strings and sensitive keys in a JSON-compatible value. */
export function redactValue(value: unknown, ctx: RedactionContext): unknown {
  if (typeof value === 'string') return redactString(value, ctx)
  if (Array.isArray(value)) return value.map((item) => redactValue(item, ctx))
  if (!value || typeof value !== 'object') return value

  const out: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_RE.test(key) && typeof val === 'string') {
      out[key] = '<REDACTED_SECRET>'
    } else if (key === 'serverName' && typeof val === 'string' && val.includes('.')) {
      out[key] = '<REDACTED_HOST>'
    } else {
      out[key] = redactValue(val, ctx)
    }
  }
  return out
}
