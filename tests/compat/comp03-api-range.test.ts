/**
 * R07 Compatibility Gate (`COMP-03`) — `apiRange` negotiation refusal and atomicity.
 *
 * Verifies against the real `@conductable/session` (`SessionRegistryV1` / `ProviderRegistry`)
 * and `@conductable/organization` (`OrganizationRegistryV1` + `examples/policy`) runtimes
 * (ADR-0009 §1, spec pp.15–16, 36–37):
 *
 * 1. `ProviderRegistrationV1`:
 *    - Too-old `apiRange` (`^0.9.0`, `<1.0.0`) fails closed with structured `UNSUPPORTED` error
 *      naming the rejected range, with zero partial registration (no `subscribe`, no active entry,
 *      epoch unchanged).
 *    - Too-new `apiRange` (`^2.0.0`, `>=2.0.0`, `^1.1.0`) fails closed with structured `UNSUPPORTED`
 *      error naming the rejected range, with zero partial registration and zero impact on already
 *      registered providers.
 *    - Compatible `apiRange` (`^1.0.0`, `1.0.0`, `>=1.0.0 <2.0.0`) registers cleanly — including
 *      re-using an ID whose prior incompatible registration was refused — and disposes cleanly.
 * 2. Policy registration (`examples/policy` -> `OrganizationRegistryV1.register('policy', ...)`):
 *    - Too-old `apiRange` (`^0.9.0`, `<1.0.0`) fails closed with structured `UNSUPPORTED` error
 *      naming the rejected range, with zero partial registration (policy not active on authority
 *      evaluation and same policy ID remains free).
 *    - Too-new `apiRange` (`^2.0.0`, `>=2.0.0`, `^1.1.0`) fails closed with structured `UNSUPPORTED`
 *      error naming the rejected range, with zero partial registration.
 *    - Compatible `apiRange` (`^1.0.0`, `1.0.0`, `>=1.0.0 <2.0.0`) registers cleanly, enforces its
 *      restrictive deny rule on `OrganizationRuntime.authority.evaluate`, and unloads cleanly.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isConductableErrorV1, type ConductableErrorV1 } from '../../packages/api-v1/src/common/index.js'
import type { AccessSubjectV1, IngressId } from '../../packages/api-v1/src/access/index.js'
import { asProviderInstanceId, type ProviderRegistrationV1 } from '../../packages/api-v1/src/session/index.js'
import {
  DEFAULT_OWNER_ENDPOINT_REF,
  DEFAULT_PERSONAL_SCOPE_ID,
  OrganizationRepository,
  createOrganizationRuntime,
  openOrganizationDb,
} from '../../packages/organization/src/index.js'
import { ProviderRegistry } from '../../packages/session/src/domain/registry.js'
import { createSessionRegistry } from '../../packages/session/src/public/service.js'
import {
  ExampleRuntimeProvider,
  buildExampleProviderRegistration,
} from '../../examples/provider/src/index.js'
import { apply as applyExamplePolicy } from '../../examples/policy/src/index.js'
import { afterAll, describe, expect, it } from 'vitest'
import { scanEvidenceDir } from '../../tools/evidence-index/index.mjs'
import { emitCompatEvidence } from './compat-evidence.js'

const TOO_OLD_RANGES = ['^0.9.0', '<1.0.0'] as const
const TOO_NEW_RANGES = ['^2.0.0', '>=2.0.0', '^1.1.0'] as const
const COMPATIBLE_RANGES = ['^1.0.0', '1.0.0', '>=1.0.0 <2.0.0'] as const

function catchConductableError(fn: () => unknown): ConductableErrorV1 {
  try {
    fn()
  } catch (err) {
    expect(isConductableErrorV1(err), `Expected ConductableErrorV1, got ${String(err)}`).toBe(true)
    return err as ConductableErrorV1
  }
  throw new Error('Expected function to throw ConductableErrorV1, but it succeeded')
}

function makeTrackedProviderSpec(id: string, apiRange: string): {
  spec: ProviderRegistrationV1
  subscribeCalls: () => number
} {
  const provider = new ExampleRuntimeProvider({ id })
  let subCalls = 0
  const trackedImpl: ProviderRegistrationV1['implementation'] = {
    describe: () => provider.describe(),
    discover: () => provider.discover(),
    snapshot: ref => provider.snapshot(ref),
    capabilities: () => provider.capabilities(),
    create: input => provider.create(input),
    execute: (ref, cmd) => provider.execute(ref, cmd),
    subscribe: listener => {
      subCalls += 1
      return provider.subscribe(listener)
    },
  }
  const base = buildExampleProviderRegistration(provider, { apiRange })
  return {
    spec: { ...base, implementation: trackedImpl },
    subscribeCalls: () => subCalls,
  }
}

async function resolveDefaultParticipantSubject(
  org: ReturnType<typeof createOrganizationRuntime>,
): Promise<AccessSubjectV1> {
  const resolved = await org.authority.resolveBinding({
    endpointRef: DEFAULT_OWNER_ENDPOINT_REF,
    epoch: 1,
  })
  expect(resolved.ok).toBe(true)
  if (!resolved.ok) throw new Error(resolved.error.message)
  return {
    kind: 'participant',
    participantId: resolved.value.participantId,
    endpointRef: DEFAULT_OWNER_ENDPOINT_REF,
    bindingId: resolved.value.bindingId,
    epoch: resolved.value.epoch,
    ingressId: 'ingress:compat-test' as IngressId,
  }
}

function makePolicyPluginContext(org: ReturnType<typeof createOrganizationRuntime>, apiVersion = '1.0.0'): {
  ctx: Parameters<typeof applyExamplePolicy>[0]
  effectCalls: () => number
  disposeAll: () => void
} {
  const disposers: Array<() => void> = []
  const ctx = {
    conductableOrganizationV1: {
      ...org.registry,
      apiVersion,
    },
    effect(factory: () => () => void) {
      disposers.push(factory())
    },
  }
  return {
    ctx: ctx as unknown as Parameters<typeof applyExamplePolicy>[0],
    effectCalls: () => disposers.length,
    disposeAll: () => {
      for (const fn of disposers.splice(0)) fn()
    },
  }
}

describe('COMP-03: incompatible apiRange negotiation refusal and clean registration atomicity', () => {
  // Dynamically attested sub-criterion flags — all default to false / FAIL.
  let providerTooOldRejected = false
  let providerTooNewRejected = false
  let providerCompatibleRegistered = false
  let providerNoPartialRegistration = false
  let policyTooOldRejected = false
  let policyTooNewRejected = false
  let policyCompatibleRegistered = false
  let policyNoPartialRegistration = false
  let passedCases = 0
  const expectedCases = 6

  afterAll(() => {
    const providerAtomicOk = providerCompatibleRegistered && providerNoPartialRegistration
    const policyAtomicOk = policyCompatibleRegistered && policyNoPartialRegistration
    const apiRangeRefused =
      providerTooOldRejected &&
      providerTooNewRejected &&
      policyTooOldRejected &&
      policyTooNewRejected
    const allPassed =
      apiRangeRefused &&
      providerAtomicOk &&
      policyAtomicOk &&
      passedCases === expectedCases

    emitCompatEvidence({
      requirement: 'R07',
      test: 'COMP-03',
      status: allPassed ? 'PASS' : 'FAIL',
      command: 'corepack pnpm test:compat',
      expected: {
        apiRangeRefused: true,
        incompatibleApiRangeRejected: true,
        providerTooOldRejected: true,
        providerTooNewRejected: true,
        providerCompatibleRegistered: true,
        providerNoPartialRegistration: true,
        policyTooOldRejected: true,
        policyTooNewRejected: true,
        policyCompatibleRegistered: true,
        policyNoPartialRegistration: true,
        subcriteria: {
          'COMP-03.provider-too-old-refused': 'PASS',
          'COMP-03.provider-too-new-refused': 'PASS',
          'COMP-03.provider-compatible-and-atomic': 'PASS',
          'COMP-03.policy-too-old-refused': 'PASS',
          'COMP-03.policy-too-new-refused': 'PASS',
          'COMP-03.policy-compatible-and-atomic': 'PASS',
        },
      },
      actual: {
        apiRangeRefused,
        incompatibleApiRangeRejected: apiRangeRefused,
        providerTooOldRejected,
        providerTooOldRanges: [...TOO_OLD_RANGES],
        providerTooNewRejected,
        providerTooNewRanges: [...TOO_NEW_RANGES],
        providerCompatibleRegistered,
        providerCompatibleRanges: [...COMPATIBLE_RANGES],
        providerNoPartialRegistration,
        policyTooOldRejected,
        policyTooOldRanges: [...TOO_OLD_RANGES],
        policyTooNewRejected,
        policyTooNewRanges: [...TOO_NEW_RANGES],
        policyCompatibleRegistered,
        policyCompatibleRanges: [...COMPATIBLE_RANGES],
        policyNoPartialRegistration,
        subcriteria: {
          'COMP-03.provider-too-old-refused': providerTooOldRejected ? 'PASS' : 'FAIL',
          'COMP-03.provider-too-new-refused': providerTooNewRejected ? 'PASS' : 'FAIL',
          'COMP-03.provider-compatible-and-atomic': providerAtomicOk ? 'PASS' : 'FAIL',
          'COMP-03.policy-too-old-refused': policyTooOldRejected ? 'PASS' : 'FAIL',
          'COMP-03.policy-too-new-refused': policyTooNewRejected ? 'PASS' : 'FAIL',
          'COMP-03.policy-compatible-and-atomic': policyAtomicOk ? 'PASS' : 'FAIL',
        },
        passedCases,
        expectedCases,
      },
      notes: allPassed
        ? 'Verified ProviderRegistrationV1 (SessionRegistryV1/ProviderRegistry) and policy registration (examples/policy + OrganizationRegistryV1) reject too-old and too-new apiRanges with structured UNSUPPORTED errors naming the range, leave zero partial registration state, and accept compatible ranges.'
        : `COMP-03 apiRange negotiation compatibility check failed (${passedCases}/${expectedCases} cases passed).`,
    })
  })

  it('COMP-03.provider-too-old-refused: rejects too-old ProviderRegistrationV1 apiRange with UNSUPPORTED naming the range and zero partial registration', () => {
    const session = createSessionRegistry()
    const directRegistry = new ProviderRegistry(session.apiVersion)
    try {
      for (const range of TOO_OLD_RANGES) {
        const pid = `example:old-${range.replaceAll(/[^a-z0-9]/gi, '')}`
        const trackedA = makeTrackedProviderSpec(pid, range)
        const errA = catchConductableError(() => session.register('provider', trackedA.spec))
        expect(errA.code).toBe('UNSUPPORTED')
        expect(errA.message).toContain(range)
        expect(trackedA.subscribeCalls()).toBe(0)

        const trackedB = makeTrackedProviderSpec(pid, range)
        const errB = catchConductableError(() => directRegistry.register(trackedB.spec, () => {}))
        expect(errB.code).toBe('UNSUPPORTED')
        expect(errB.message).toContain(range)
        expect(trackedB.subscribeCalls()).toBe(0)
        expect(directRegistry.get(asProviderInstanceId(pid))).toBeUndefined()
        expect(directRegistry.getEpoch(asProviderInstanceId(pid))).toBe(0)
        expect(directRegistry.list()).toHaveLength(0)
      }
      providerTooOldRejected = true
      passedCases += 1
    } finally {
      directRegistry.disposeAll()
      session.dispose()
    }
  })

  it('COMP-03.provider-too-new-refused: rejects too-new ProviderRegistrationV1 apiRange with UNSUPPORTED naming the range and zero partial registration', () => {
    const session = createSessionRegistry()
    const directRegistry = new ProviderRegistry(session.apiVersion)
    try {
      // Seed an existing compatible provider to prove refused registrations do not disturb it.
      const baseline = makeTrackedProviderSpec('example:baseline', '^1.0.0')
      const disposeBaseline = directRegistry.register(baseline.spec, () => {})
      expect(baseline.subscribeCalls()).toBe(1)

      for (const range of TOO_NEW_RANGES) {
        const pid = `example:new-${range.replaceAll(/[^a-z0-9]/gi, '')}`
        const trackedA = makeTrackedProviderSpec(pid, range)
        const errA = catchConductableError(() => session.register('provider', trackedA.spec))
        expect(errA.code).toBe('UNSUPPORTED')
        expect(errA.message).toContain(range)
        expect(trackedA.subscribeCalls()).toBe(0)

        const trackedB = makeTrackedProviderSpec(pid, range)
        const errB = catchConductableError(() => directRegistry.register(trackedB.spec, () => {}))
        expect(errB.code).toBe('UNSUPPORTED')
        expect(errB.message).toContain(range)
        expect(trackedB.subscribeCalls()).toBe(0)
        expect(directRegistry.get(asProviderInstanceId(pid))).toBeUndefined()
        expect(directRegistry.getEpoch(asProviderInstanceId(pid))).toBe(0)
        expect(directRegistry.list().map(e => e.id)).toEqual([asProviderInstanceId('example:baseline')])
      }

      disposeBaseline()
      providerTooNewRejected = true
      passedCases += 1
    } finally {
      directRegistry.disposeAll()
      session.dispose()
    }
  })

  it('COMP-03.provider-compatible-and-atomic: accepts compatible ProviderRegistrationV1 ranges after prior refusal on the same ID', () => {
    const session = createSessionRegistry()
    const directRegistry = new ProviderRegistry(session.apiVersion)
    try {
      const reusedId = 'example:reused-after-refusal'

      // First fail with both too-old and too-new ranges on the exact same provider ID.
      for (const badRange of ['^0.9.0', '^2.0.0'] as const) {
        const badSession = makeTrackedProviderSpec(reusedId, badRange)
        const err = catchConductableError(() => session.register('provider', badSession.spec))
        expect(err.code).toBe('UNSUPPORTED')
        expect(err.message).toContain(badRange)
        expect(badSession.subscribeCalls()).toBe(0)

        const badDirect = makeTrackedProviderSpec(reusedId, badRange)
        const errDirect = catchConductableError(() => directRegistry.register(badDirect.spec, () => {}))
        expect(errDirect.code).toBe('UNSUPPORTED')
        expect(badDirect.subscribeCalls()).toBe(0)
        expect(directRegistry.getEpoch(asProviderInstanceId(reusedId))).toBe(0)
      }

      // Now register compatible ranges cleanly on the exact same ID (proving zero partial state).
      for (let i = 0; i < COMPATIBLE_RANGES.length; i += 1) {
        const range = COMPATIBLE_RANGES[i]!
        const okSession = makeTrackedProviderSpec(reusedId, range)
        const disposeSession = session.register('provider', okSession.spec)
        expect(okSession.subscribeCalls()).toBe(1)
        disposeSession()

        const okDirect = makeTrackedProviderSpec(reusedId, range)
        const disposeDirect = directRegistry.register(okDirect.spec, () => {})
        expect(okDirect.subscribeCalls()).toBe(1)
        expect(directRegistry.get(asProviderInstanceId(reusedId))?.epoch).toBe(i + 1)
        disposeDirect()
        expect(directRegistry.get(asProviderInstanceId(reusedId))).toBeUndefined()
      }

      providerCompatibleRegistered = true
      providerNoPartialRegistration = true
      passedCases += 1
    } finally {
      directRegistry.disposeAll()
      session.dispose()
    }
  })

  it('COMP-03.policy-too-old-refused: rejects too-old policy apiRange with UNSUPPORTED naming the range and zero partial registration', async () => {
    const db = openOrganizationDb(':memory:')
    const repo = new OrganizationRepository(db)
    repo.ensureDefaultPersonalOrg()
    const org = createOrganizationRuntime({ repository: repo })
    const host = makePolicyPluginContext(org)

    try {
      const subject = await resolveDefaultParticipantSubject(org)
      for (const range of TOO_OLD_RANGES) {
        const err = catchConductableError(() =>
          applyExamplePolicy(host.ctx, {
            id: `policy-old-${range}`,
            deniedScopes: [DEFAULT_PERSONAL_SCOPE_ID],
            apiRange: range,
          }),
        )
        expect(err.code).toBe('UNSUPPORTED')
        expect(err.message).toContain(range)
      }
      expect(host.effectCalls()).toBe(0)

      // Prove rejected policies were NOT partially registered into the organization authority.
      const decision = await org.authority.authorize(subject, {
        action: 'session.read',
        scopeId: DEFAULT_PERSONAL_SCOPE_ID,
      })
      expect(decision.ok).toBe(true)

      policyTooOldRejected = true
      passedCases += 1
    } finally {
      host.disposeAll()
      db.close()
    }
  })

  it('COMP-03.policy-too-new-refused: rejects too-new policy apiRange with UNSUPPORTED naming the range and zero partial registration', async () => {
    const db = openOrganizationDb(':memory:')
    const repo = new OrganizationRepository(db)
    repo.ensureDefaultPersonalOrg()
    const org = createOrganizationRuntime({ repository: repo })
    const host = makePolicyPluginContext(org)

    try {
      const subject = await resolveDefaultParticipantSubject(org)
      for (const range of TOO_NEW_RANGES) {
        const err = catchConductableError(() =>
          applyExamplePolicy(host.ctx, {
            id: `policy-new-${range}`,
            deniedScopes: [DEFAULT_PERSONAL_SCOPE_ID],
            apiRange: range,
          }),
        )
        expect(err.code).toBe('UNSUPPORTED')
        expect(err.message).toContain(range)
      }
      expect(host.effectCalls()).toBe(0)

      const decision = await org.authority.authorize(subject, {
        action: 'session.read',
        scopeId: DEFAULT_PERSONAL_SCOPE_ID,
      })
      expect(decision.ok).toBe(true)

      policyTooNewRejected = true
      passedCases += 1
    } finally {
      host.disposeAll()
      db.close()
    }
  })

  it('COMP-03.policy-compatible-and-atomic: accepts compatible policy ranges after prior refusal on the same ID and unloads cleanly', async () => {
    const db = openOrganizationDb(':memory:')
    const repo = new OrganizationRepository(db)
    repo.ensureDefaultPersonalOrg()
    const org = createOrganizationRuntime({ repository: repo })

    try {
      const subject = await resolveDefaultParticipantSubject(org)
      const reusedPolicyId = 'policy-reused-after-refusal'

      // First refuse both too-old and too-new ranges on the exact same policy ID.
      const badHost = makePolicyPluginContext(org)
      for (const badRange of ['^0.9.0', '^2.0.0'] as const) {
        const err = catchConductableError(() =>
          applyExamplePolicy(badHost.ctx, {
            id: reusedPolicyId,
            deniedScopes: [DEFAULT_PERSONAL_SCOPE_ID],
            apiRange: badRange,
          }),
        )
        expect(err.code).toBe('UNSUPPORTED')
        expect(err.message).toContain(badRange)
      }
      expect(badHost.effectCalls()).toBe(0)

      // Now register each compatible range on the exact same policy ID and verify enforce + unload.
      for (const range of COMPATIBLE_RANGES) {
        const okHost = makePolicyPluginContext(org)
        applyExamplePolicy(okHost.ctx, {
          id: reusedPolicyId,
          deniedScopes: [DEFAULT_PERSONAL_SCOPE_ID],
          apiRange: range,
        })
        expect(okHost.effectCalls()).toBe(1)

        // Policy is active and restricts the configured scope for a bound participant.
        const denied = await org.authority.authorize(subject, {
          action: 'session.read',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
        })
        expect(denied.ok).toBe(false)
        if (!denied.ok) {
          expect(denied.error.code).toBe('FORBIDDEN')
          expect(denied.error.message).toContain(reusedPolicyId)
        }

        // Disposing the plugin cleanly removes the policy so authority returns to allow.
        okHost.disposeAll()
        const restored = await org.authority.authorize(subject, {
          action: 'session.read',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
        })
        expect(restored.ok).toBe(true)
      }

      policyCompatibleRegistered = true
      policyNoPartialRegistration = true
      passedCases += 1
    } finally {
      db.close()
    }
  })

  it('COMP-03 evidence isolation: a passing COMP-01 host-matrix run cannot supersede a failing COMP-03 negotiation run in either order', () => {
    const baseManifest = {
      requirement: 'R07',
      mode: 'deterministic',
      conductableCommit: '1d35cedab1ec8e8b6ecdd24e77e3eaa5a5ac1b5f',
      versions: { node: process.versions.node, pnpm: '11.28.5' },
      environment: { os: process.platform, arch: process.arch, node: process.version },
      command: 'corepack pnpm test:compat',
    }

    for (const order of ['comp03-then-host', 'host-then-comp03'] as const) {
      const evidenceDir = mkdtempSync(join(tmpdir(), `comp03-order-${order}-`))
      try {
        const comp03RunId = order === 'comp03-then-host' ? '2027-01-01T22-00-01-000Z' : '2027-01-01T22-00-02-000Z'
        const hostRunId = order === 'comp03-then-host' ? '2027-01-01T22-00-02-000Z' : '2027-01-01T22-00-01-000Z'

        mkdirSync(join(evidenceDir, 'COMP-03', comp03RunId), { recursive: true })
        writeFileSync(
          join(evidenceDir, 'COMP-03', comp03RunId, 'manifest.json'),
          JSON.stringify({
            ...baseManifest,
            test: 'COMP-03',
            status: 'FAIL',
            actual: { apiRangeRefused: false, policyTooNewRejected: false },
          }),
          'utf8',
        )

        mkdirSync(join(evidenceDir, 'COMP-01', hostRunId), { recursive: true })
        writeFileSync(
          join(evidenceDir, 'COMP-01', hostRunId, 'manifest.json'),
          JSON.stringify({
            ...baseManifest,
            test: 'COMP-01',
            status: 'PASS',
            actual: { passedCases: 15, dshCliChecked: true },
          }),
          'utf8',
        )

        const { entries, violations } = scanEvidenceDir(evidenceDir)
        expect(violations).toEqual([])
        const byId = new Map(entries.map(e => [e['testId'], e]))
        expect(byId.get('COMP-03')?.['status']).toBe('FAIL')
        expect(byId.get('COMP-01')?.['status']).toBe('PASS')
      } finally {
        rmSync(evidenceDir, { recursive: true, force: true })
      }
    }
  })
})
