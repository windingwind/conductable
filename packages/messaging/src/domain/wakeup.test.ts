/**
 * Colocated unit tests for wakeup policy decisions (hop limit, cooldown,
 * batching, per-participant budget, and running-target queueing).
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
      recentWakeCount: 0,
      now: 10_000,
    })
    expect(running).toEqual({ kind: 'queue_inbox', reason: 'target-running' })

    const overBudget = decideWakeup({
      policy: DEFAULT_WAKEUP_POLICY,
      deliveryMode: 'wake',
      hopCount: 0,
      targetRunning: false,
      recentWakeCount: 5,
      now: 10_000,
    })
    expect(overBudget).toEqual({ kind: 'queue_inbox', reason: 'wakeup-budget-exhausted' })
  })

  it('batches during cooldown or batch delivery mode and wakes otherwise', () => {
    const cooldown = decideWakeup({
      policy: DEFAULT_WAKEUP_POLICY,
      deliveryMode: 'wake',
      hopCount: 0,
      targetRunning: false,
      lastWakeAt: 8_000,
      recentWakeCount: 1,
      now: 10_000,
    })
    expect(cooldown).toEqual({ kind: 'batch', deferUntil: 13_000, reason: 'cooldown-active' })

    const batchMode = decideWakeup({
      policy: DEFAULT_WAKEUP_POLICY,
      deliveryMode: 'batch',
      hopCount: 0,
      targetRunning: false,
      recentWakeCount: 0,
      now: 10_000,
    })
    expect(batchMode).toEqual({ kind: 'batch', deferUntil: 12_000, reason: 'batch-window' })

    const wake = decideWakeup({
      policy: DEFAULT_WAKEUP_POLICY,
      deliveryMode: 'wake',
      hopCount: 1,
      targetRunning: false,
      lastWakeAt: 1_000,
      recentWakeCount: 1,
      now: 10_000,
    })
    expect(wake).toEqual({ kind: 'wake' })
  })
})
