/**
 * Self-test for `runProviderContractSuite` using the test-only fake provider.
 * Real providers (L2 Codex, L3 Claude, L4 DSH) add their own `tests/contracts/provider-<x>.test.ts`.
 */
import { createFakeProviderHarness } from './fake-provider.js'
import { runProviderContractSuite } from './suite.js'

runProviderContractSuite(() => createFakeProviderHarness(), {
  suiteName: 'RuntimeProviderV1 contract suite (fake-provider self-test)',
})
