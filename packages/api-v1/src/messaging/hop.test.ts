import { describe, expect, it } from 'vitest'
import { nextHop } from './index.js'

describe('nextHop', () => {
  it('starts an independent human-initiated chain at hop 0 with no causation', () => {
    expect(nextHop(undefined)).toEqual({ hopCount: 0 })
  })

  it('advances from the latest wake delivery even when replying to an older message in a later turn', () => {
    // Root message M1 (hop 0) arrived in turn 1; delivery D4 (hop 3) woke the current turn.
    // A reply to M1 now must carry D4 and hop 4, not M1's chain position.
    expect(nextHop({ deliveryId: 'D4', hopCount: 3 })).toEqual({ causationId: 'D4', hopCount: 4 })
  })

  it('starts a human send after the D4 turn ended at hop 0, because the trigger is cleared with the turn', () => {
    let trigger: Parameters<typeof nextHop>[0] = { deliveryId: 'D4', hopCount: 3 }
    expect(nextHop(trigger).hopCount).toBe(4)
    trigger = undefined // the host ends the D4 turn; the next turn is an independent human send
    expect(nextHop(trigger)).toEqual({ hopCount: 0 })
  })
})
