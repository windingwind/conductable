/**
 * Self-test for `runProviderContractSuite` using the test-only fake provider, plus negative
 * regressions proving that an incomplete wrapper (no-op send / missing fixtures) fails the suite.
 * Real providers (L2 Codex, L3 Claude, L4 DSH) add their own `tests/contracts/provider-<x>.test.ts`.
 */
import { describe, expect, it } from 'vitest'
import type { RuntimeProviderV1 } from '../../../packages/api-v1/src/session/index.js'
import { createFakeProviderHarness } from './fake-provider.js'
import {
  checkObservedOwnership,
  checkPendingRequestBinding,
  checkSendAndSubscribe,
  runProviderContractSuite,
  type ProviderContractHarness,
} from './suite.js'

runProviderContractSuite(() => createFakeProviderHarness(), {
  suiteName: 'RuntimeProviderV1 contract suite (fake-provider self-test)',
})

runProviderContractSuite(() => createFakeProviderHarness({ createEmpty: false }), {
  suiteName: 'RuntimeProviderV1 contract suite (fake provider without session.createEmpty)',
})

describe('RuntimeProviderV1 contract suite negative self-tests', () => {
  it('fails when send returns accepted without emitting a correlated event or when required fixtures are absent', async () => {
    const base = createFakeProviderHarness()
    try {
      const provider: RuntimeProviderV1 = {
        ...base.provider,
        execute: async (ref, cmd) =>
          cmd.kind === 'send' && cmd.requestId.trim().length > 0
            ? { requestId: cmd.requestId, status: 'accepted' as const }
            : base.provider.execute(ref, cmd),
      }
      const incomplete = { provider } as unknown as ProviderContractHarness

      await expect(checkSendAndSubscribe(incomplete)).rejects.toThrow()
      await expect(checkObservedOwnership(incomplete)).rejects.toThrow()
      await expect(checkPendingRequestBinding(incomplete)).rejects.toThrow()
    } finally {
      await base.dispose?.()
    }
  })
})
