/**
 * Synchronous terminal-state task-grant fence (`AuthorityPolicyV1`) registered with
 * `@conductable/organization` via `organizationRegistry.register('policy', ...)` (ADR-0010 §3).
 *
 * Immediately denies any authorization check referencing `resourceRef: "task:<taskId>"` once
 * that task is `'completed'` or `'cancelled'`, closing the window before async outbox cleanup.
 */
import type {
  AuthorityPolicyInputV1,
  AuthorityPolicyV1,
  PolicyDecisionV1,
} from '@conductable/api-v1/organization'

/** Stable policy ID for the coordination terminal-task fence. */
export const TERMINAL_TASK_FENCE_POLICY_ID = 'conductable-coordination-terminal-task-fence' as const

/** Creates an `AuthorityPolicyV1` that synchronously denies grants scoped to terminal tasks. */
export function createTerminalTaskFencePolicy(
  isTaskTerminal: (taskId: string) => boolean,
): AuthorityPolicyV1 {
  return {
    id: TERMINAL_TASK_FENCE_POLICY_ID,
    name: 'Coordination Terminal Task Grant Fence',
    evaluate(input: AuthorityPolicyInputV1): PolicyDecisionV1 | undefined {
      if (!input.resourceRef || !input.resourceRef.startsWith('task:')) return undefined
      const taskId = input.resourceRef.slice('task:'.length)
      if (taskId.length === 0) return undefined
      if (!isTaskTerminal(taskId)) return undefined
      return {
        effect: 'deny',
        reason: 'task-terminal-fence',
      }
    },
  }
}
