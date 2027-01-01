/**
 * @conductable/example-policy — third-party restrictive policy plugin example built strictly on
 * `@conductable/api-v1` and `@deepseek-ai/cordis` (R07 / EXT-01, COMP-02, COMP-03, ADR-0009).
 *
 * Security invariant (spec pp.28, 30; ADR-0009 §3):
 * - Implements `AuthorityPolicyV1` and registers via `OrganizationRegistryV1.register('policy', policy)`.
 * - Strictly monotonic: may ONLY return `{ effect: 'deny', reason }` or defer (`undefined`) so
 *   existing organization grants / default-deny apply. Never returns `'allow'` and never widens grants.
 */
import type { Context } from '@deepseek-ai/cordis'
import { conductableError, satisfiesApiRange } from '@conductable/api-v1/common'
import {
  ORGANIZATION_SERVICE_KEY,
  type AuthorityPolicyInputV1,
  type AuthorityPolicyV1,
  type OrganizationRegistryV1,
  type PolicyDecisionV1,
  type PolicyId,
} from '@conductable/api-v1/organization'

export const name = 'conductable-example-policy'
export const inject = [ORGANIZATION_SERVICE_KEY] as const

/** Semver range of the public v1 contract required by `@conductable/example-policy`. */
export const EXAMPLE_POLICY_API_RANGE = '^1.0.0'

/** Configuration for `@conductable/example-policy`. */
export interface ExamplePolicyConfig {
  /** Stable policy identifier (defaults to `conductable-example-policy`). */
  readonly id?: string
  /** Scope IDs denied unconditionally by this policy. */
  readonly deniedScopes?: readonly string[]
  /** Optional UTC quiet-hours window `[startHour, endHour)` during which actions are denied pending escalation. */
  readonly escalateDuringUtcHours?: readonly [number, number]
  /** Optional semver range override (for compatibility negative tests). */
  readonly apiRange?: string
}

/**
 * Creates a strictly monotonic `AuthorityPolicyV1` that can only deny restricted scopes / quiet-hours
 * actions and defers (`undefined`) on everything else so default-deny / organization grants decide.
 */
export function createExampleAuthorityPolicy(config: ExamplePolicyConfig = {}): AuthorityPolicyV1 {
  const id = (config.id ?? name) as PolicyId
  const deniedScopes = new Set(config.deniedScopes ?? [])
  const quietWindow = config.escalateDuringUtcHours

  return {
    id,
    name: 'Conductable Example Restrictive Policy',
    evaluate(input: AuthorityPolicyInputV1): PolicyDecisionV1 | undefined {
      if (deniedScopes.has(input.scopeId)) {
        return {
          effect: 'deny',
          reason: `scope "${input.scopeId}" is restricted by ${id}`,
        }
      }

      if (quietWindow) {
        const utcHour = new Date(input.at).getUTCHours()
        if (Number.isFinite(utcHour)) {
          const [start, end] = quietWindow
          const inWindow =
            start <= end ? utcHour >= start && utcHour < end : utcHour >= start || utcHour < end
          if (inWindow) {
            return {
              effect: 'deny',
              reason: `action "${input.action}" during quiet hours (${start}:00–${end}:00 UTC) requires human escalation`,
            }
          }
        }
      }

      // Defer to organization grants / default-deny; never return 'allow'.
      return undefined
    },
  }
}

/** Validates that a host API version satisfies `apiRange`, throwing `UNSUPPORTED` on mismatch. */
export function assertPolicyApiCompatibility(
  hostApiVersion: string,
  apiRange: string = EXAMPLE_POLICY_API_RANGE,
): void {
  if (!satisfiesApiRange(hostApiVersion, apiRange)) {
    throw conductableError(
      'UNSUPPORTED',
      `policy "${name}" requires API range ${apiRange}, host serves ${hostApiVersion}`,
    )
  }
}

interface OrganizationHostContext extends Context {
  conductableOrganizationV1: OrganizationRegistryV1 & { readonly apiVersion?: string }
}

/**
 * Cordis plugin entrypoint registering `AuthorityPolicyV1` through `OrganizationRegistryV1`
 * after validating `apiRange` against the served organization API version (`COMP-03`),
 * and disposing the registration cleanly on unload.
 */
export function apply(ctx: Context, config: ExamplePolicyConfig = {}): void {
  const registry = (ctx as OrganizationHostContext).conductableOrganizationV1
  const servedVersion = registry.apiVersion ?? '1.0.0'
  assertPolicyApiCompatibility(servedVersion, config.apiRange ?? EXAMPLE_POLICY_API_RANGE)
  const policy = createExampleAuthorityPolicy(config)
  const disposeRegistration = registry.register('policy', policy)
  ctx.effect(() => () => {
    disposeRegistration()
  })
}
