/**
 * Unit tests for provider registration validation, duplicate rejection, and generation fencing.
 */
import { describe, expect, it } from 'vitest'
import { isConductableErrorV1, nowIsoTimestamp } from '@conductable/api-v1/common'
import {
  asProviderInstanceId,
  type RuntimeEventV1,
  type RuntimeProviderV1,
} from '@conductable/api-v1/session'
import { ProviderRegistry } from './registry.js'

function makeStubProvider(id: string): { provider: RuntimeProviderV1; emit: (ev: RuntimeEventV1) => void } {
  const pid = asProviderInstanceId(id)
  let listener: ((ev: RuntimeEventV1) => void) | null = null
  const provider: RuntimeProviderV1 = {
    describe: () => ({ id: pid, harness: 'stub', displayName: 'Stub', version: '0.0.0', supportedCapabilities: ['session.create'] }),
    discover: async () => ({ items: [] }),
    snapshot: async () => { throw new TypeError('not used') },
    capabilities: async () => ({ providerInstanceId: pid, capabilities: {}, observedAt: nowIsoTimestamp() }),
    create: async () => { throw new TypeError('not used') },
    execute: async () => { throw new TypeError('not used') },
    subscribe: fn => {
      listener = fn
      return () => { listener = null }
    },
  }
  return { provider, emit: ev => listener?.(ev) }
}

describe('ProviderRegistry', () => {
  it('rejects incompatible apiRange, empty namespace, and duplicate active keys', () => {
    const registry = new ProviderRegistry('1.0.0')
    const { provider } = makeStubProvider('stub:1')

    expect(() =>
      registry.register({ id: asProviderInstanceId('stub:1'), apiRange: '^2.0.0', capabilities: ['session.create'], implementation: provider }, () => {}),
    ).toThrow()

    try {
      registry.register({ id: asProviderInstanceId('stub:1'), apiRange: '^2.0.0', capabilities: ['session.create'], implementation: provider }, () => {})
    } catch (err) {
      expect(isConductableErrorV1(err) && err.code === 'UNSUPPORTED').toBe(true)
    }

    try {
      registry.register({ id: asProviderInstanceId('stub:1'), apiRange: '^1.0.0', capabilities: [], namespace: '   ', implementation: provider }, () => {})
    } catch (err) {
      expect(isConductableErrorV1(err) && err.code === 'INVALID').toBe(true)
    }

    const dispose = registry.register(
      { id: asProviderInstanceId('stub:1'), apiRange: '^1.0.0', capabilities: ['session.create'], implementation: provider },
      () => {},
    )
    try {
      registry.register(
        { id: asProviderInstanceId('stub:1'), apiRange: '^1.0.0', capabilities: ['session.create'], implementation: provider },
        () => {},
      )
      expect.unreachable('duplicate registration must throw')
    } catch (err) {
      expect(isConductableErrorV1(err) && err.code === 'CONFLICT').toBe(true)
    } finally {
      dispose()
    }
  })

  it('fences disposed generations so late callbacks are ignored and bumps generation on reload', () => {
    const registry = new ProviderRegistry('1.0.0')
    const received: number[] = []
    const capturedListeners: Array<(ev: RuntimeEventV1) => void> = []
    const pid = asProviderInstanceId('stub:reload')
    const provider: RuntimeProviderV1 = {
      ...makeStubProvider('stub:reload').provider,
      subscribe: fn => {
        capturedListeners.push(fn)
        // Intentionally leave listener callable after dispose to simulate a misbehaving late callback.
        return () => {}
      },
    }

    const dispose1 = registry.register(
      { id: pid, apiRange: '^1.0.0', capabilities: ['session.create'], implementation: provider },
      (_ev, gen) => received.push(gen),
    )
    expect(registry.getGeneration(pid)).toBe(1)
    dispose1()
    dispose1() // idempotent

    // Late callback from generation 1 must be ignored.
    for (const emit of capturedListeners) {
      emit({
        kind: 'provider.connectivity',
        providerInstanceId: pid,
        generation: 1,
        sequence: 1,
        occurredAt: nowIsoTimestamp(),
        source: 'native-event',
        confidence: 'authoritative',
        connectivity: 'disconnected',
      })
    }
    expect(received).toEqual([])

    const dispose2 = registry.register(
      { id: pid, apiRange: '^1.0.0', capabilities: ['session.create'], implementation: provider },
      (_ev, gen) => received.push(gen),
    )
    expect(registry.getGeneration(pid)).toBe(2)
    dispose2()
  })
})
