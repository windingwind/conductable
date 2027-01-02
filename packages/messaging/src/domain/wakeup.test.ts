/**
 * Colocated unit tests for wakeup policy decisions (hop limit, cooldown,
 * first-enqueue-anchored batching, per-participant budget, and running-target queueing).
 */
import { describe, expect, it } from 'vitest'
import { DEFAULT_WAKEUP_POLICY, decideWakeup } from './wakeup.js'

describe('decideWakeup', () => {
  it('suppresses auto-wakeup loops when hop count reaches maxHops', () => {
    const decision = decideWakeup({
      policy: DEFAULT_WAKEUP_POLICY,
      deliveryMode: 'wake',
      hopCount: 4,
      targetRunning: false,
      enqueuedAt: 10_000,
      recentWakeCount: 0,
      now: 10_000,
    })
    expect(decision.kind).toBe('suppress_loop')
  })

  it('queues to inbox when target is running or budget is exhausted', () => {
    const running = decideWakeup({
      policy: DEFAULT_WAKEUP_POLICY,
      deliveryMode: 'wake',
      hopCount: 0,
      targetRunning: true,
      enqueuedAt: 10_000,
      recentWakeCount: 0,
      now: 10_000,
    })
    expect(running).toEqual({ kind: 'queue_inbox', reason: 'target-running' })

    const overBudget = decideWakeup({
      policy: DEFAULT_WAKEUP_POLICY,
      deliveryMode: 'wake',
      hopCount: 0,
      targetRunning: false,
      enqueuedAt: 10_000,
      recentWakeCount: 5,
      earliestWakeInWindow: 4_000,
      now: 10_000,
    })
    expect(overBudget).toEqual({
      kind: 'queue_inbox',
      reason: 'wakeup-budget-exhausted',
      retryAfterMs: 54_000,
    })

    const zeroBudget = decideWakeup({
      policy: { ...DEFAULT_WAKEUP_POLICY, perParticipantBudget: 0 },
      deliveryMode: 'wake',
      hopCount: 0,
      targetRunning: false,
      enqueuedAt: 10_000,
      recentWakeCount: 0,
      earliestWakeInWindow: 4_000,
      now: 10_000,
    })
    expect(zeroBudget).toEqual({ kind: 'queue_inbox', reason: 'wakeup-budget-exhausted' })
  })

  it('anchors batch window to enqueuedAt and releases once elapsed', () => {
    const cooldown = decideWakeup({
      policy: DEFAULT_WAKEUP_POLICY,
      deliveryMode: 'wake',
      hopCount: 0,
      targetRunning: false,
      enqueuedAt: 10_000,
      lastWakeAt: 8_000,
      recentWakeCount: 1,
      now: 10_000,
    })
    expect(cooldown).toEqual({ kind: 'batch', deferUntil: 13_000, reason: 'cooldown-active' })

    const batchDeferred = decideWakeup({
      policy: DEFAULT_WAKEUP_POLICY,
      deliveryMode: 'batch',
      hopCount: 0,
      targetRunning: false,
      enqueuedAt: 10_000,
      recentWakeCount: 0,
      now: 10_500,
    })
    expect(batchDeferred).toEqual({ kind: 'batch', deferUntil: 12_000, reason: 'batch-window' })

    const batchReleased = decideWakeup({
      policy: DEFAULT_WAKEUP_POLICY,
      deliveryMode: 'batch',
      hopCount: 0,
      targetRunning: false,
      enqueuedAt: 10_000,
      recentWakeCount: 0,
      now: 12_000,
    })
    expect(batchReleased).toEqual({ kind: 'wake' })
  })
})
