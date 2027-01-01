/**
 * Deterministic redactor for probe logs, evidence manifests, and JSONL traces.
 *
 * Strips runtime secrets, bearer tokens, API keys, sensitive JSON keys, and local filesystem
 * paths before any evidence artifact is written to disk.
 */

/** A known runtime secret to scrub with a deterministic placeholder label. */
export interface SecretEntry {
  /** Raw secret value to search for. Empty values are ignored. */
  readonly value: string
  /** Placeholder suffix emitted as `<REDACTED_<label>>`. */
  readonly label: string
}

/** Configuration for secret and path redaction. */
export interface RedactionOptions {
  /** Known runtime secrets to scrub before generic pattern matching. */
  readonly secrets?: readonly SecretEntry[]
  /** Additional regexes whose matches are replaced with `<REDACTED_SECRET>`. */
  readonly extraPatterns?: readonly RegExp[]
}

const BEARER_RE = /Bearer\s+(?!<REDACTED_)[A-Za-z0-9._\-+/=]+/g
const AUTH_HEADER_RE = /(\bauthorization\s*[:=]\s*)(?:(?:Bearer|Basic|Digest|Token)\s+(?!<REDACTED_)\S+|(?!Bearer\b|Basic\b|Digest\b|Token\b|<REDACTED_)\S+)/gi
const ENV_OR_JSON_SECRET_RE =
  /(["']?[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|CREDENTIAL)[A-Za-z0-9_]*["']?\s*[:=]\s*["']?)(?!<REDACTED_)([^\s"'&,}\]]+)/gi
const QUERY_TOKEN_RE = /([?&](?:token|access_token|api_key|key)=)[^&\s"'\\]+/gi
const KNOWN_KEY_PREFIX_RE = /\b(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})/g
const ABS_PATH_RE = /\/(?:Users|Volumes|private|var\/folders|home|tmp)\/[^\s"',}\]\\]+/g
const SENSITIVE_KEY_RE =
  /token|secret|password|passwd|authorization|cookie|api_?key|credential|private_?key|auth_?header|installationId/i

/** Scrubs known secrets, bearer/basic auth headers, env/JSON secrets, API key prefixes, and local paths. */
export function redactText(input: string, options: RedactionOptions = {}): string {
  let out = input
  for (const entry of options.secrets ?? []) {
    if (entry.value.length > 0) {
      out = out.split(entry.value).join(`<REDACTED_${entry.label}>`)
    }
  }
  out = out
    .replace(AUTH_HEADER_RE, '$1<REDACTED_AUTH>')
    .replace(BEARER_RE, 'Bearer <REDACTED_TOKEN>')
    .replace(ENV_OR_JSON_SECRET_RE, '$1<REDACTED_SECRET>')
    .replace(QUERY_TOKEN_RE, '$1<REDACTED_TOKEN>')
    .replace(KNOWN_KEY_PREFIX_RE, '<REDACTED_API_KEY>')
    .replace(ABS_PATH_RE, '<REDACTED_PATH>')

  for (const pattern of options.extraPatterns ?? []) {
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
    out = out.replace(new RegExp(pattern.source, flags), '<REDACTED_SECRET>')
  }
  return out
}

/** Recursively redacts strings and sensitive object keys in any JSON-compatible value. */
export function redactJson(value: unknown, options: RedactionOptions = {}): unknown {
  if (typeof value === 'string') return redactText(value, options)
  if (Array.isArray(value)) return value.map((item) => redactJson(item, options))
  if (value === null || typeof value !== 'object') return value

  const result: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_RE.test(key) && typeof entry === 'string') {
      result[key] = '<REDACTED_SECRET>'
    } else {
      result[key] = redactJson(entry, options)
    }
  }
  return result
}

/** Redacts every line in a log buffer using `redactText`. */
export function redactLogLines(
  lines: readonly string[],
  options: RedactionOptions = {},
): string[] {
  return lines.map((line) => redactText(line, options))
}
