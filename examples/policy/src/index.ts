/**
 * @conductable/example-policy — third-party restrictive policy plugin example built strictly on
 * `@conductable/api-v1` and `@deepseek-ai/cordis` (R07 / EXT-01, COMP-02, ADR-0009).
 *
 * Security invariant (spec pp.28, 30; ADR-0009 §3):
 * - Policy hooks are strictly monotonic: they may ONLY `deny` or require `escalate` (or abstain
 *   with `allow-passthrough` so existing organization grants stand).
 * - They can NEVER widen grants, mint permissions absent from `@conductable/organization`, or
 *   bypass native harness approvals.
 */
import type { Context } from '@deepseek-ai/cordis'
import { conductableError, satisfiesApiRange, type ConductableErrorV1 } from '@conductable/api-v1/common'

export const name = 'conductable-example-policy'

/** Semver range of the public v1 contract required by `@conductable/example-policy`. */
export const EXAMPLE_POLICY_API_RANGE = '^1.0.0'

/** Monotonic policy evaluation input. */
export interface PolicyEvaluationInputV1 {
  /** Action being evaluated (e.g. `'message.send'`, `'decision.approve'`). */
  readonly action: string
  /** Target scope or participant identifier. */
  readonly targetScope: string
  /** Whether the base organization authority already granted the action. */
  readonly baseAuthorized: boolean
  /** Optional UTC hour (0–23) for time-window rules. */
  readonly utcHour?: number
}

/**
 * Monotonic policy verdict:
 * - `'pass'`: policy imposes no additional restriction (base authority still decides).
 * - `'escalate'`: policy requires human escalation before proceeding.
 * - `'deny'`: policy denies the action with a structured `FORBIDDEN` error.
 */
export type PolicyVerdictV1 =
  | { readonly decision: 'pass' }
  | { readonly decision: 'escalate'; readonly reason: string }
  | { readonly decision: 'deny'; readonly error: ConductableErrorV1 }

/** Configuration for `@conductable/example-policy`. */
export interface ExamplePolicyConfig {
  /** Scopes denied unconditionally by this policy hook. */
  readonly deniedScopes?: readonly string[]
  /** Optional UTC quiet-hours window `[startHour, endHour)` requiring human escalation. */
  readonly escalateDuringUtcHours?: readonly [number, number]
  /** Optional semver range override (for compatibility negative tests). */
  readonly apiRange?: string
}

/** Public policy hook registration descriptor (ADR-0009 §1). */
export interface ExamplePolicyHookV1 {
  readonly id: string
  readonly apiRange: string
  evaluate(input: PolicyEvaluationInputV1): PolicyVerdictV1
}

/**
 * Creates a strictly monotonic policy hook that can narrow or require escalation, never grant
 * permissions when `baseAuthorized === false`.
 */
export function createExamplePolicyHook(config: ExamplePolicyConfig = {}): ExamplePolicyHookV1 {
  const deniedScopes = new Set(config.deniedScopes ?? [])
  const quietWindow = config.escalateDuringUtcHours

  return {
    id: name,
    apiRange: config.apiRange ?? EXAMPLE_POLICY_API_RANGE,
    evaluate(input: PolicyEvaluationInputV1): PolicyVerdictV1 {
      // Monotonicity invariant: if base authority denied the action, a policy hook MUST NEVER allow it.
      if (!input.baseAuthorized) {
        return {
          decision: 'deny',
          error: conductableError(
            'FORBIDDEN',
            `action "${input.action}" denied by base authority (policy hooks cannot widen grants)`,
          ),
        }
      }

      if (deniedScopes.has(input.targetScope)) {
        return {
          decision: 'deny',
          error: conductableError('FORBIDDEN', `scope "${input.targetScope}" is restricted by ${name}`),
        }
      }

      if (quietWindow && typeof input.utcHour === 'number') {
        const [start, end] = quietWindow
        const inWindow =
          start <= end
            ? input.utcHour >= start && input.utcHour < end
            : input.utcHour >= start || input.utcHour < end
        if (inWindow) {
          return {
            decision: 'escalate',
            reason: `action "${input.action}" during quiet hours (${start}:00–${end}:00 UTC) requires human escalation`,
          }
        }
      }

      return { decision: 'pass' }
    },
  }
}

/** Validates that a host API version satisfies `hook.apiRange`, throwing `UNSUPPORTED` on mismatch. */
export function assertPolicyApiCompatibility(hostApiVersion: string, hook: ExamplePolicyHookV1): void {
  if (!satisfiesApiRange(hostApiVersion, hook.apiRange)) {
    throw conductableError(
      'UNSUPPORTED',
      `policy "${hook.id}" requires API range ${hook.apiRange}, host serves ${hostApiVersion}`,
    )
  }
}

/** Cordis plugin entrypoint for `@conductable/example-policy`. */
export function apply(ctx: Context, config: ExamplePolicyConfig = {}): void {
  const hook = createExamplePolicyHook(config)
  ctx.effect(() => () => {
    void hook
  })
}
