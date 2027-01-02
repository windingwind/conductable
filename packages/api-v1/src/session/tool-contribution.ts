/**
 * Third-party agent tool contribution registry contract for `@conductable/api-v1/session`
 * (PI-05, R07; ADR-0006, ADR-0007).
 *
 * Allows independent plugins to contribute grant-gated agent tools that `@conductable/agent-tools`
 * exposes to both DSH native `ctx.tools` and the scoped Codex/Claude stdio MCP bridge.
 *
 * Security invariants:
 * - Contributed tools MUST declare a non-empty `requiredGrant`; no contributed tool is granted by
 *   default (default-deny per session).
 * - Handlers receive only the authenticated `BoundClientV1` and validated JSON arguments — never
 *   caller-supplied identity fields or raw credentials.
 * - Tool IDs starting with `conductable_` are reserved for built-in tools and rejected on registration.
 * - `register()` returns an idempotent `Disposer` that immediately removes the tool on uninstall.
 *
 * Browser-safe: zero Node imports.
 */
import type { BoundClientV1 } from '../access/service.js'
import {
  conductableError,
  fail,
  isNonEmptyString,
  ok,
  type Disposer,
  type ResultV1,
} from '../common/index.js'
import type { ScopeId } from '../organization/types.js'

/** Cordis service key under which `ToolContributionRegistryV1` is provided by `@conductable/agent-tools`. */
export const TOOL_CONTRIBUTION_SERVICE_KEY = 'conductableToolRegistryV1' as const

const TOOL_ID_RE = /^[a-z][a-z0-9_]{1,63}$/
const BUILTIN_TOOL_PREFIX = 'conductable_'
const GRANT_NAME_RE = /^[a-z][a-z0-9._:-]{1,127}$/

const FORBIDDEN_IDENTITY_SCHEMA_KEYS = new Set([
  'from',
  'sender',
  'senderId',
  'reader',
  'readerId',
  'caller',
  'actor',
  'owner',
  'author',
  'approver',
  'approverId',
  'requester',
  'decidedBy',
  'hopCount',
  'causationId',
  'token',
  'secret',
])

/** Read-only metadata projection of a registered third-party tool contribution. */
export interface ToolContributionDescriptorV1 {
  /** Unique tool name (`^[a-z][a-z0-9_]{1,63}$`, never prefixed with `conductable_`). */
  readonly id: string
  /** Human- and model-readable description of what the tool does. */
  readonly description: string
  /** Strict JSON Schema (`type: 'object'`, `additionalProperties: false`, no identity/credential keys). */
  readonly inputSchema: Readonly<Record<string, unknown>>
  /** Required organization capability grant evaluated per session (default-deny). */
  readonly requiredGrant: string
  /** Optional scope ID under which `requiredGrant` is evaluated; defaults to root/personal scope. */
  readonly scopeId?: ScopeId
}

/** Third-party agent tool contribution registered with `ToolContributionRegistryV1`. */
export interface ToolContributionV1 extends ToolContributionDescriptorV1 {
  /** Optional `@conductable/api-v1` semver range checked on registration (`UNSUPPORTED` on mismatch). */
  readonly apiRange?: string
  /**
   * Executes the tool on behalf of the authenticated caller via `client`.
   * Must return `ResultV1<unknown>`; thrown errors are mapped to `ConductableErrorV1`.
   */
  execute(client: BoundClientV1, args: Readonly<Record<string, unknown>>): Promise<ResultV1<unknown>>
}

/**
 * Registry provided under `TOOL_CONTRIBUTION_SERVICE_KEY` by `@conductable/agent-tools`.
 * Consumed by third-party plugins to contribute grant-gated tools to DSH `ctx.tools` and MCP.
 */
export interface ToolContributionRegistryV1 {
  /** Exact semantic version of the v1 contract served by this registry instance. */
  readonly apiVersion: string
  /**
   * Registers a third-party tool contribution.
   * Throws `INVALID` on bad shape or reserved `conductable_*` id, `UNSUPPORTED` on incompatible
   * `apiRange`, and `CONFLICT` on duplicate active `id`.
   * Returns an idempotent `Disposer` that immediately removes the tool from DSH and MCP.
   */
  register(contribution: ToolContributionV1): Disposer
  /** Returns a read-only snapshot of currently registered third-party tool descriptors. */
  list(): readonly ToolContributionDescriptorV1[]
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Strictly validates a `ToolContributionV1` definition before registration.
 * Rejects reserved `conductable_*` IDs, missing/wildcard `requiredGrant`, non-strict JSON schemas,
 * caller-identity/credential properties in `inputSchema.properties`, and missing `execute`.
 */
export function validateToolContribution(value: unknown): ResultV1<ToolContributionV1> {
  if (!isPlainRecord(value)) {
    return fail(conductableError('INVALID', 'tool contribution must be a plain object'))
  }
  const id = value['id']
  if (typeof id !== 'string' || !TOOL_ID_RE.test(id)) {
    return fail(conductableError('INVALID', 'tool contribution id must match /^[a-z][a-z0-9_]{1,63}$/'))
  }
  if (id.startsWith(BUILTIN_TOOL_PREFIX)) {
    return fail(conductableError('INVALID', `tool contribution id must not use reserved prefix '${BUILTIN_TOOL_PREFIX}'`))
  }
  if (!isNonEmptyString(value['description'])) {
    return fail(conductableError('INVALID', 'tool contribution description must be a non-empty string'))
  }
  const requiredGrant = value['requiredGrant']
  if (typeof requiredGrant !== 'string' || !GRANT_NAME_RE.test(requiredGrant)) {
    return fail(conductableError('INVALID', 'tool contribution requiredGrant must match /^[a-z][a-z0-9._:-]{1,127}$/'))
  }
  if (value['scopeId'] !== undefined && !isNonEmptyString(value['scopeId'])) {
    return fail(conductableError('INVALID', 'tool contribution scopeId must be a non-empty string when provided'))
  }
  if (value['apiRange'] !== undefined && !isNonEmptyString(value['apiRange'])) {
    return fail(conductableError('INVALID', 'tool contribution apiRange must be a non-empty string when provided'))
  }
  const schema = value['inputSchema']
  if (!isPlainRecord(schema)) {
    return fail(conductableError('INVALID', 'tool contribution inputSchema must be a plain JSON schema object'))
  }
  if (schema['type'] !== 'object' || schema['additionalProperties'] !== false) {
    return fail(
      conductableError('INVALID', "tool contribution inputSchema must declare type: 'object' and additionalProperties: false"),
    )
  }
  if (schema['properties'] !== undefined) {
    if (!isPlainRecord(schema['properties'])) {
      return fail(conductableError('INVALID', 'tool contribution inputSchema.properties must be a plain object'))
    }
    for (const propKey of Object.keys(schema['properties'])) {
      if (FORBIDDEN_IDENTITY_SCHEMA_KEYS.has(propKey)) {
        return fail(
          conductableError('INVALID', `tool contribution inputSchema must not declare identity/credential property '${propKey}'`),
        )
      }
    }
  }
  if (typeof value['execute'] !== 'function') {
    return fail(conductableError('INVALID', 'tool contribution execute must be a function'))
  }
  return ok(value as unknown as ToolContributionV1)
}
