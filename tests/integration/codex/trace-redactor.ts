/**
 * Allowlisted trace projector and deterministic redactor for Codex App Server wire traces.
 *
 * Drops unrelated local environment notifications (account usage, rate limits, non-conductable
 * MCP servers, hostnames) and scrubs secrets, bearer tokens, and local paths before any trace
 * is persisted as a fixture.
 */
import type { TraceFrame } from '../../../packages/provider-codex/src/infra/app-server-client.js'

/** Secret values to scrub with deterministic labels during trace redaction. */
export interface RedactionContext {
  /** Known runtime secrets to replace with `<REDACTED_<label>>`. */
  readonly secrets: ReadonlyArray<{ readonly value: string; readonly label: string }>
}

const ABS_PATH_RE = /\/(?:Users|Volumes|private|var\/folders|home|tmp)\/[^\s"',}\]\\]+/g
const BEARER_RE = /Bearer\s+[A-Za-z0-9._\-+/=]+/g
const SECRET_KEY_RE = /token|secret|password|authorization|cookie|api_?key|installationId/i

const ALLOWED_METHODS = new Set([
  'initialize',
  'initialized',
  'thread/start',
  'thread/started',
  'thread/resume',
  'thread/read',
  'turn/start',
  'turn/started',
  'turn/completed',
  'mcpServer/startupStatus/updated',
  'mcpServer/elicitation/request',
  'serverRequest/resolved',
  'item/started',
  'item/completed',
])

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

function isAllowedFrame(frame: Record<string, unknown>): boolean {
  const method = frame['method']
  if (typeof method !== 'string') {
    // Allow RPC responses (id + result/error), stripping unrelated fields downstream.
    return 'id' in frame && ('result' in frame || 'error' in frame)
  }
  if (!ALLOWED_METHODS.has(method)) return false

  const params = frame['params'] as Record<string, unknown> | undefined
  if (method === 'mcpServer/startupStatus/updated') {
    return params?.['name'] === 'conductable'
  }
  if (method === 'mcpServer/elicitation/request') {
    return params?.['serverName'] === 'conductable'
  }
  if (method === 'item/started' || method === 'item/completed') {
    const item = params?.['item'] as Record<string, unknown> | undefined
    return item?.['type'] === 'mcpToolCall' && item?.['server'] === 'conductable'
  }
  return true
}

/** Projects a trace frame through the evidence allowlist and redacts all secrets/paths; returns `null` if excluded. */
export function projectTraceFrame(
  trace: TraceFrame,
  ctx: RedactionContext,
): Record<string, unknown> | null {
  if (!isAllowedFrame(trace.frame)) return null
  return redactValue(trace, ctx) as Record<string, unknown>
}
