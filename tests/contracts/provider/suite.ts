/**
 * Shared RuntimeProviderV1 contract suite (spec pp.20, 24-25; R01).
 * Every runtime provider (DSH, Codex, Claude Code, and external provider plugins) must pass this
 * minimum suite. Required capabilities must not be dodged by setting `supported: false` (spec p.24).
 */
import { afterEach, describe, expect, it } from 'vitest'
import {
  asRequestId,
  isConductableErrorV1,
  isIsoTimestamp,
} from '../../../packages/api-v1/src/common/index.js'
import {
  asNativeSessionId,
  makeSessionRef,
  type PendingRequest,
  type RuntimeEventV1,
  type RuntimeProviderV1,
  type SessionRef,
  type WorkspaceRef,
} from '../../../packages/api-v1/src/session/index.js'
import {
  assertJsonSerializable,
  assertValidCapabilities,
  assertValidObservation,
  assertValidReceipt,
  assertValidSessionRef,
  requireCreatedRef,
} from './assertions.js'

/** Harness returned by a provider lane's factory for each isolated contract test case. */
export interface ProviderContractHarness {
  /** Provider instance under test. */
  readonly provider: RuntimeProviderV1
  /** Optional isolated workspace path passed to `create()`. */
  readonly workspace?: WorkspaceRef
  /** Optional per-test cleanup callback invoked in `afterEach`. */
  readonly dispose?: () => Promise<void> | void
  /** Required hook to seed an observed (read-only) session for ownership tests (spec p.24). */
  readonly seedObservedSession: () => Promise<SessionRef> | SessionRef
  /** Required hook to open a pending native request on `ref` for digest/generation tests (spec pp.24-25). */
  readonly triggerPendingRequest: (ref: SessionRef) => Promise<PendingRequest> | PendingRequest
  /** Optional hook to await asynchronous turn/command settlement after `send`. */
  readonly waitForIdle?: (ref: SessionRef) => Promise<void> | void
}

/** Factory creating a fresh `ProviderContractHarness` for each test case. */
export type ProviderContractFactory = () => Promise<ProviderContractHarness> | ProviderContractHarness

/** Optional display customization for `runProviderContractSuite`. */
export interface ProviderContractSuiteOptions {
  /** Custom `describe(...)` block title. */
  readonly suiteName?: string
}

function supportsEmptyCreate(harness: ProviderContractHarness): boolean {
  return harness.provider.describe().supportedCapabilities.includes('session.createEmpty')
}

/**
 * Creates a managed session for a test. Providers without `session.createEmpty` cannot accept a
 * prompt-less create, so setup supplies an initial prompt and waits for that first turn to settle.
 */
async function createSession(harness: ProviderContractHarness, requestId: string, title?: string): Promise<SessionRef> {
  const needsPrompt = !supportsEmptyCreate(harness)
  const input = {
    requestId: asRequestId(requestId),
    ...(harness.workspace ? { workspace: harness.workspace } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(needsPrompt ? { initialPrompt: 'contract setup' } : {}),
  }
  const receipt = await harness.provider.create(input)
  assertValidReceipt(receipt, requestId)
  const ref = requireCreatedRef(receipt)
  if (needsPrompt) await harness.waitForIdle?.(ref)
  return ref
}

function assertMonotonicEvents(events: readonly RuntimeEventV1[], providerId: string): void {
  expect(events.length).toBeGreaterThan(0)
  const seqByGen = new Map<number, number>()
  for (const ev of events) {
    assertJsonSerializable(ev, 'RuntimeEventV1')
    expect(ev.providerInstanceId).toBe(providerId)
    expect(isIsoTimestamp(ev.occurredAt)).toBe(true)
    const prev = seqByGen.get(ev.generation)
    if (prev !== undefined) expect(ev.sequence).toBeGreaterThan(prev)
    seqByGen.set(ev.generation, ev.sequence)
  }
}

/** Verifies `send` emits a request-correlated event (excluding `create`) and honors idempotent `Disposer`. */
export async function checkSendAndSubscribe(harness: ProviderContractHarness): Promise<void> {
  const events: RuntimeEventV1[] = []
  const disposeSub = harness.provider.subscribe(ev => events.push(ev))
  const ref = await createSession(harness, 'contract-send-create')
  const countBeforeSend = events.length

  const reqId = asRequestId('contract-send-1')
  const receipt = await harness.provider.execute(ref, { kind: 'send', requestId: reqId, content: 'ping' })
  assertValidReceipt(receipt, reqId)
  expect(receipt.status).toBe('accepted')

  const dup = await harness.provider.execute(ref, { kind: 'send', requestId: reqId, content: 'ping' })
  assertValidReceipt(dup, reqId)
  expect(dup.status).toBe('accepted')

  await harness.waitForIdle?.(ref)
  const sendEvents = events.slice(countBeforeSend)
  expect(sendEvents.length, 'send must emit at least one event after create').toBeGreaterThan(0)
  const hasCorrelated = sendEvents.some(ev => ev.kind === 'command.settled' && ev.requestId === reqId)
  expect(hasCorrelated, `expected a command.settled event correlated to requestId '${reqId}'`).toBe(true)
  assertMonotonicEvents(events, harness.provider.describe().id)

  disposeSub()
  disposeSub()
  const countAfterDispose = events.length
  await harness.provider.execute(ref, { kind: 'send', requestId: asRequestId('contract-send-2'), content: 'ping-2' })
  await harness.waitForIdle?.(ref)
  expect(events.length).toBe(countAfterDispose)
}

/** Verifies observed sessions are read-only; fails explicitly if `seedObservedSession` fixture is missing. */
export async function checkObservedOwnership(harness: ProviderContractHarness): Promise<void> {
  expect(
    typeof harness.seedObservedSession,
    'ProviderContractHarness.seedObservedSession is required for ownership contract verification',
  ).toBe('function')

  const observedRef = await harness.seedObservedSession()
  const snap = await harness.provider.snapshot(observedRef)
  assertValidObservation(snap, harness.provider.describe().id)
  expect(snap.ownership).toBe('observed')

  const sendReceipt = await harness.provider.execute(observedRef, {
    kind: 'send',
    requestId: asRequestId('contract-obs-send'),
    content: 'must not mutate observed session',
  })
  assertValidReceipt(sendReceipt)
  expect(sendReceipt.status).toBe('rejected')
  expect(['FORBIDDEN', 'CONFLICT']).toContain(sendReceipt.error?.code)

  const detachReceipt = await harness.provider.execute(observedRef, {
    kind: 'detach',
    requestId: asRequestId('contract-obs-detach'),
  })
  assertValidReceipt(detachReceipt)
  expect(detachReceipt.status).toBe('rejected')
  expect(['FORBIDDEN', 'CONFLICT']).toContain(detachReceipt.error?.code)
  expect((await harness.provider.snapshot(observedRef)).ownership).toBe('observed')
}

/** Verifies `resolveRequest` digest/generation binding; fails explicitly if `triggerPendingRequest` is missing. */
export async function checkPendingRequestBinding(harness: ProviderContractHarness): Promise<void> {
  expect(
    typeof harness.triggerPendingRequest,
    'ProviderContractHarness.triggerPendingRequest is required for native-request contract verification',
  ).toBe('function')

  const ref = await createSession(harness, 'contract-req-create')
  const pending = await harness.triggerPendingRequest(ref)
  assertJsonSerializable(pending, 'PendingRequest')
  expect(
    (await harness.provider.snapshot(ref)).pendingRequests.some(r => r.nativeRequestId === pending.nativeRequestId),
  ).toBe(true)

  const badDigest = await harness.provider.execute(ref, {
    kind: 'resolveRequest',
    requestId: asRequestId('contract-req-bad-digest'),
    nativeRequestId: pending.nativeRequestId,
    actionDigest: `${pending.actionDigest}-tampered`,
    generation: pending.generation,
    decision: { action: 'approve' },
  })
  assertValidReceipt(badDigest)
  expect(badDigest.status).toBe('rejected')
  expect(['CONFLICT', 'INVALID']).toContain(badDigest.error?.code)

  const badGen = await harness.provider.execute(ref, {
    kind: 'resolveRequest',
    requestId: asRequestId('contract-req-bad-gen'),
    nativeRequestId: pending.nativeRequestId,
    actionDigest: pending.actionDigest,
    generation: pending.generation + 1,
    decision: { action: 'approve' },
  })
  assertValidReceipt(badGen)
  expect(badGen.status).toBe('rejected')
  expect(['CONFLICT', 'EXPIRED']).toContain(badGen.error?.code)

  const good = await harness.provider.execute(ref, {
    kind: 'resolveRequest',
    requestId: asRequestId('contract-req-good'),
    nativeRequestId: pending.nativeRequestId,
    actionDigest: pending.actionDigest,
    generation: pending.generation,
    decision: { action: 'approve', decisionId: 'dec-1' },
  })
  assertValidReceipt(good)
  expect(good.status).toBe('accepted')
}

/** Registers the shared `RuntimeProviderV1` contract tests against `factory`. */
export function runProviderContractSuite(
  factory: ProviderContractFactory,
  options?: ProviderContractSuiteOptions,
): void {
  // Single describe block grouping the 11 required R01 provider contract cases.
  describe(options?.suiteName ?? 'RuntimeProviderV1 contract suite', () => {
    const activeHarnesses: ProviderContractHarness[] = []

    async function setup(): Promise<ProviderContractHarness> {
      const harness = await factory()
      activeHarnesses.push(harness)
      return harness
    }

    afterEach(async () => {
      while (activeHarnesses.length > 0) {
        const harness = activeHarnesses.pop()
        if (harness?.dispose) await harness.dispose()
      }
    })

    it('describe() returns a valid, JSON-serializable ProviderDescriptorV1', async () => {
      const { provider } = await setup()
      const desc = provider.describe()
      assertJsonSerializable(desc, 'ProviderDescriptorV1')
      expect(desc.id.trim().length).toBeGreaterThan(0)
      expect(desc.harness.trim().length).toBeGreaterThan(0)
      expect(desc.displayName.trim().length).toBeGreaterThan(0)
      expect(desc.version.trim().length).toBeGreaterThan(0)
      expect(Array.isArray(desc.supportedCapabilities)).toBe(true)
    })

    it('capabilities() reports explicit supported/available/authorized axes', async () => {
      const { provider } = await setup()
      assertValidCapabilities(await provider.capabilities(), provider.describe().id)
    })

    it('discover() returns a valid, JSON-serializable Page<SessionObservation>', async () => {
      const { provider } = await setup()
      const providerId = provider.describe().id
      const page = await provider.discover()
      assertJsonSerializable(page, 'discover Page')
      expect(Array.isArray(page.items)).toBe(true)
      for (const obs of page.items) assertValidObservation(obs, providerId)
    })

    it('create() persists native identity before accepting, is discoverable, and is idempotent on requestId', async () => {
      const harness = await setup()
      const providerId = harness.provider.describe().id
      const ref = await createSession(harness, 'contract-create-1', 'contract test')
      assertValidSessionRef(ref, providerId)

      const snap = await harness.provider.snapshot(ref)
      assertValidObservation(snap, providerId)
      expect(snap.ownership).toBe('managed')

      const listed = await harness.provider.discover()
      expect(listed.items.some(item => item.ref.id === ref.id)).toBe(true)

      const duplicateRef = await createSession(harness, 'contract-create-1', 'contract test')
      expect(duplicateRef.id).toBe(ref.id)
    })

    it('create() without initialPrompt follows session.createEmpty: native ref when advertised, UNSUPPORTED before reservation otherwise', async () => {
      const harness = await setup()
      const requestId = asRequestId('contract-create-empty')
      const receipt = await harness.provider.create({ requestId, ...(harness.workspace ? { workspace: harness.workspace } : {}) })
      assertValidReceipt(receipt, requestId)
      if (supportsEmptyCreate(harness)) {
        assertValidSessionRef(requireCreatedRef(receipt), harness.provider.describe().id)
        return
      }
      expect(receipt.status).toBe('rejected')
      expect(receipt.error?.code).toBe('UNSUPPORTED')
      expect((await harness.provider.discover()).items).toHaveLength(0)
    })

    it('create() rejects empty requestId with INVALID', async () => {
      const { provider } = await setup()
      const receipt = await provider.create({ requestId: '' as ReturnType<typeof asRequestId> })
      assertValidReceipt(receipt)
      expect(receipt.status).toBe('rejected')
      expect(receipt.error?.code).toBe('INVALID')
    })

    it('snapshot() fails with NOT_FOUND for an unknown SessionRef', async () => {
      const { provider } = await setup()
      const missingRef = makeSessionRef(provider.describe().id, asNativeSessionId('nonexistent-native-session-id'))
      let caught: unknown
      try {
        await provider.snapshot(missingRef)
      } catch (err) {
        caught = err
      }
      expect(isConductableErrorV1(caught), 'snapshot() must reject with ConductableErrorV1').toBe(true)
      if (isConductableErrorV1(caught)) expect(caught.code).toBe('NOT_FOUND')
    })

    it('execute(send) and subscribe() emit monotonic sequenced events and honor idempotent Disposer', async () => {
      await checkSendAndSubscribe(await setup())
    })

    it('execute() enforces capability states for interrupt and detach', async () => {
      const harness = await setup()
      const ref = await createSession(harness, 'contract-cap-create')
      const caps = await harness.provider.capabilities(ref)

      for (const [capKey, cmd] of [
        ['session.interrupt', { kind: 'interrupt' as const, requestId: asRequestId('contract-int-1') }],
        ['session.detach', { kind: 'detach' as const, requestId: asRequestId('contract-det-1') }],
      ] as const) {
        const receipt = await harness.provider.execute(ref, cmd)
        assertValidReceipt(receipt, cmd.requestId)
        const state = caps.capabilities[capKey]
        if (state && !state.supported) {
          expect(receipt.status).toBe('rejected')
          expect(receipt.error?.code).toBe('UNSUPPORTED')
        } else if (state && !state.available) {
          expect(receipt.status).toBe('rejected')
          expect(receipt.error?.code).toBe('UNAVAILABLE')
        }
      }
    })

    it('execute() rejects invalid commands with INVALID', async () => {
      const harness = await setup()
      const ref = await createSession(harness, 'contract-inv-create')
      const receipt = await harness.provider.execute(ref, {
        kind: 'send',
        requestId: '' as ReturnType<typeof asRequestId>,
        content: 'bad',
      })
      assertValidReceipt(receipt)
      expect(receipt.status).toBe('rejected')
      expect(receipt.error?.code).toBe('INVALID')
    })

    it('enforces read-only ownership on observed sessions', async () => {
      await checkObservedOwnership(await setup())
    })

    it('binds resolveRequest to nativeRequestId, actionDigest, and generation', async () => {
      await checkPendingRequestBinding(await setup())
    })
  })
}
