export interface RedactionContext {
  readonly secrets: ReadonlyArray<{ readonly value: string; readonly label: string }>
}

const ABS_PATH_RE = /\/(?:Users|Volumes|private|var\/folders|home|tmp)\/[^\s"',}\]\\]+/g
const BEARER_RE = /Bearer\s+[A-Za-z0-9._\-+/=]+/g

export function redactString(input: string, ctx: RedactionContext): string {
  let out = input
  for (const { value, label } of ctx.secrets) {
    if (value) out = out.split(value).join(`<REDACTED_${label}>`)
  }
  out = out.replace(BEARER_RE, 'Bearer <REDACTED_TOKEN>')
  out = out.replace(ABS_PATH_RE, '<REDACTED_PATH>')
  return out
}

export function redactValue(value: unknown, ctx: RedactionContext): unknown {
  if (typeof value === 'string') return redactString(value, ctx)
  if (Array.isArray(value)) return value.map((item) => redactValue(item, ctx))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (
        /token|secret|password|authorization|cookie|api_?key|installationId/i.test(k) &&
        typeof v === 'string'
      ) {
        out[k] = '<REDACTED_SECRET>'
      } else if (k === 'serverName' && typeof v === 'string' && v.includes('.')) {
        out[k] = '<REDACTED_HOST>'
      } else {
        out[k] = redactValue(v, ctx)
      }
    }
    return out
  }
  return value
}
