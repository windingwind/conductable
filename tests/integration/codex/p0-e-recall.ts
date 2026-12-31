/**
 * Pure recall verification helper shared between deterministic P0-E integration tests
 * and the live Codex P0-E probe.
 */
import type { HistoryEntryV1 } from '../../../packages/api-v1/src/session/index.js'

/**
 * Verifies that the post-restart recall turn specifically answered with `factCode`.
 * Scoping to `recallTurnId` prevents an earlier turn that echoed `factCode` from
 * masking a failed post-restart recall.
 */
export function hasRecallInTurn(
  items: readonly HistoryEntryV1[],
  recallTurnId: string,
  factCode: string,
): boolean {
  return items.some(
    (entry) =>
      entry.role === 'assistant' &&
      entry.turnId === recallTurnId &&
      entry.content.includes(factCode),
  )
}
