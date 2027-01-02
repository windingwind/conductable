import { ACCESS_SERVICE_KEY, type BoundClientV1 } from '../../packages/api-v1/src/access/index.js'
import { asRequestId, type IsoTimestamp } from '../../packages/api-v1/src/common/index.js'
import {
  COORDINATION_SERVICE_KEY,
  type DecisionEventV1,
  type EscalationPolicyId,
} from '../../packages/api-v1/src/coordination/index.js'
import type { EndpointRef, ParticipantId, ScopeId } from '../../packages/api-v1/src/organization/index.js'
import {
  RECOVERY_GATE_SERVICE_KEY,
  asNativeSessionId,
  hasStrictStageOrdering,
  toSessionId,
  type ProviderInstanceId,
  type SessionRef,
} from '../../packages/api-v1/src/session/index.js'
import * as conductorPlugin from '../../packages/conductor/src/index.js'
import {
  CoordinationRepository,
  SqliteDecisionRepository,
  createCoordinationRuntime,
  createDecisionService,
  openCoordinationDb,
} from '../../packages/coordination/src/index.js'
import {
  OrganizationRepository,
  createOrganizationRuntime,
  openOrganizationDb,
} from '../../packages/organization/src/index.js'
import { createAccessService, createRecoveryGate } from '../../packages/session/src/index.js'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'

const { apply: applyConductor, CONDUCTOR_STATUS_SERVICE_KEY } = conductorPlugin

const REPORTER_REGISTRY_KEY = '__conductableRecoveryGateReporterRegistry'
const DSH_PID = 'provider-dsh:local' as ProviderInstanceId
const LEAD_P = 'p_conductor_contract_lead' as ParticipantId

function makeSubscribingClient() {
  const listeners = new Set<(ev: DecisionEventV1) => void>()
  const client = {
    check: () => ({ ok: true, value: undefined }),
    onInvalidated: () => () => {},
    coordination: {
      subscribeDecisions: (_filter: unknown, cb: (ev: DecisionEventV1) => void): (() => void) => {
        listeners.add(cb)
        return () => {
          listeners.delete(cb)
        }
      },
    },
  } as unknown as BoundClientV1
  return { client, listeners }
}

function createFakeCtx(services: ReadonlyMap<string, unknown>) {
  const cleanups: Array<() => void> = []
  const warnings: string[] = []
  const ctx = {
    get: (key: string) => services.get(key),
    effect: (fn: () => () => void) => {
      cleanups.push(fn())
    },
    logger: {
      warn: (msg: string) => {
        warnings.push(msg)
      },
    },
  } as unknown as Context
  return {
    ctx,
    warnings,
    dispose: () => {
      for (const c of cleanups) c()
    },
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve()
  }
}

describe('@conductable/conductor + @conductable/session RecoveryGate contract (ADR-0012)', () => {
  it('enforces strict 6-stage non-overlapping order across multi-owner Stage 5 (messaging + coordination)', async () => {
    const gate = createRecoveryGate()
    const stage1to4 = gate.registerOwner('test-host-stages-1-4', [
      'migration-backup',
      'identity-grants',
      'provider-register-fence',
      'native-snapshot-reconcile',
    ])
    const messagingStage5 = gate.registerOwner('conductable-messaging', ['outbox'])
    const coordinationStage5 = gate.registerOwner('conductable-coordination', ['outbox'])

    const { client, listeners } = makeSubscribingClient()
    const { ctx, warnings, dispose } = createFakeCtx(
      new Map<string, unknown>([
        [RECOVERY_GATE_SERVICE_KEY, gate.observer],
        [REPORTER_REGISTRY_KEY, Object.freeze({ registerOwner: gate.registerOwner })],
      ]),
    )

    try {
      applyConductor(ctx, {
        testBindings: [{ participantId: LEAD_P, client, providerInstanceId: DSH_PID }],
      })

      for (const stage of [
        'migration-backup',
        'identity-grants',
        'provider-register-fence',
        'native-snapshot-reconcile',
      ] as const) {
        stage1to4.start(stage)
        stage1to4.complete(stage, 'ready')
      }

      // Messaging finishes Stage 5 first while coordination is still running Stage 5:
      // conductor MUST remain held and Stage 6 MUST stay pending.
      messagingStage5.start('outbox')
      messagingStage5.complete('outbox', 'ready')
      await flushMicrotasks()
      expect(listeners.size).toBe(0)
      expect(gate.observer.snapshot().stages.find(s => s.stage === 'automation')?.status).toBe('pending')

      // Coordination finishes Stage 5 -> aggregate Stage 5 becomes ready -> conductor starts Stage 6
      // and transitions automation to ready with strictly monotonic sequence numbers.
      coordinationStage5.start('outbox')
      coordinationStage5.complete('outbox', 'ready')
      await flushMicrotasks()

      expect(listeners.size).toBe(1)
      expect(warnings).toEqual([])
      const snap = gate.observer.snapshot()
      expect(hasStrictStageOrdering(snap)).toBe(true)
      const stage5 = snap.stages.find(s => s.stage === 'outbox')!
      const stage6 = snap.stages.find(s => s.stage === 'automation')!
      expect(stage5.status).toBe('ready')
      expect(stage6.status).toBe('ready')
      expect(stage6.startSeq!).toBeGreaterThan(stage5.completeSeq!)
      expect(stage6.completeSeq!).toBeGreaterThan(stage6.startSeq!)
    } finally {
      dispose()
      gate.dispose()
    }
  })

  it('fails closed when a Stage 5 owner fails outbox', async () => {
    const gate = createRecoveryGate()
    const stage1to4 = gate.registerOwner('test-host-stages-1-4', [
      'migration-backup',
      'identity-grants',
      'provider-register-fence',
      'native-snapshot-reconcile',
    ])
    const coordinationStage5 = gate.registerOwner('conductable-coordination', ['outbox'])

    const { client, listeners } = makeSubscribingClient()
    const { ctx, warnings, dispose } = createFakeCtx(
      new Map<string, unknown>([
        [RECOVERY_GATE_SERVICE_KEY, gate.observer],
        [REPORTER_REGISTRY_KEY, Object.freeze({ registerOwner: gate.registerOwner })],
      ]),
    )

    try {
      applyConductor(ctx, {
        testBindings: [{ participantId: LEAD_P, client, providerInstanceId: DSH_PID }],
      })

      for (const stage of [
        'migration-backup',
        'identity-grants',
        'provider-register-fence',
        'native-snapshot-reconcile',
      ] as const) {
        stage1to4.start(stage)
        stage1to4.complete(stage, 'ready')
      }

      coordinationStage5.start('outbox')
      coordinationStage5.complete('outbox', 'failed', { reason: 'reconcile-error' })
      await flushMicrotasks()

      expect(listeners.size).toBe(0)
      expect(gate.observer.snapshot().stages.find(s => s.stage === 'automation')?.status).toBe('pending')
      expect(warnings.some(w => w.includes('failed closed'))).toBe(true)
    } finally {
      dispose()
      gate.dispose()
    }
  })

  it('cancels waitFor cleanly on plugin dispose and on gate dispose without unhandled rejections', async () => {
    const gate1 = createRecoveryGate()
    const stage1to5 = gate1.registerOwner('test-host-stages-1-5', [
      'migration-backup',
      'identity-grants',
      'provider-register-fence',
      'native-snapshot-reconcile',
      'outbox',
    ])
    const { client: c1, listeners: l1 } = makeSubscribingClient()
    const host1 = createFakeCtx(
      new Map<string, unknown>([
        [RECOVERY_GATE_SERVICE_KEY, gate1.observer],
        [REPORTER_REGISTRY_KEY, Object.freeze({ registerOwner: gate1.registerOwner })],
      ]),
    )
    applyConductor(host1.ctx, {
      testBindings: [{ participantId: LEAD_P, client: c1, providerInstanceId: DSH_PID }],
    })
    host1.dispose()
    for (const stage of [
      'migration-backup',
      'identity-grants',
      'provider-register-fence',
      'native-snapshot-reconcile',
      'outbox',
    ] as const) {
      stage1to5.start(stage)
      stage1to5.complete(stage, 'ready')
    }
    await flushMicrotasks()
    expect(l1.size).toBe(0)
    expect(gate1.observer.snapshot().stages.find(s => s.stage === 'automation')?.status).toBe('pending')
    gate1.dispose()

    const gate2 = createRecoveryGate()
    const { client: c2, listeners: l2 } = makeSubscribingClient()
    const host2 = createFakeCtx(
      new Map<string, unknown>([
        [RECOVERY_GATE_SERVICE_KEY, gate2.observer],
        [REPORTER_REGISTRY_KEY, Object.freeze({ registerOwner: gate2.registerOwner })],
      ]),
    )
    applyConductor(host2.ctx, {
      testBindings: [{ participantId: LEAD_P, client: c2, providerInstanceId: DSH_PID }],
    })
    gate2.dispose()
    await flushMicrotasks()
    expect(l2.size).toBe(0)
    host2.dispose()
  })

  it('wires RECOVERY_GATE_SERVICE_KEY and reporter registry through a real Cordis Context', async () => {
    const root = new Context()
    const gate = createRecoveryGate()
    const stage1to5 = gate.registerOwner('test-cordis-stages-1-5', [
      'migration-backup',
      'identity-grants',
      'provider-register-fence',
      'native-snapshot-reconcile',
      'outbox',
    ])
    const { client, listeners } = makeSubscribingClient()

    let fork: { dispose(): void | Promise<void> } | undefined
    try {
      const scRoot = root as unknown as { provide(k: string): void; set(k: string, v: unknown): void }
      scRoot.provide(RECOVERY_GATE_SERVICE_KEY)
      scRoot.set(RECOVERY_GATE_SERVICE_KEY, gate.observer)
      scRoot.provide(REPORTER_REGISTRY_KEY)
      scRoot.set(REPORTER_REGISTRY_KEY, Object.freeze({ registerOwner: gate.registerOwner }))

      fork = root.plugin(conductorPlugin, {
        testBindings: [{ participantId: LEAD_P, client, providerInstanceId: DSH_PID }],
      })
      await flushMicrotasks()

      expect(listeners.size).toBe(0)
      expect(gate.observer.snapshot().stages.find(s => s.stage === 'automation')?.status).toBe('pending')

      for (const stage of [
        'migration-backup',
        'identity-grants',
        'provider-register-fence',
        'native-snapshot-reconcile',
        'outbox',
      ] as const) {
        stage1to5.start(stage)
        stage1to5.complete(stage, 'ready')
      }
      await flushMicrotasks()

      expect(listeners.size).toBe(1)
      expect(hasStrictStageOrdering(gate.observer.snapshot())).toBe(true)
    } finally {
      await fork?.dispose()
      gate.dispose()
      expect(listeners.size).toBe(0)
    }
  })

  it('runs with ZERO injected callbacks (serializable bindings minted via AccessServiceV1) and re-wires cleanly after Cordis service reload', async () => {
    const db = openOrganizationDb(':memory:')
    const orgRepo = new OrganizationRepository(db)
    orgRepo.ensureDefaultPersonalOrg()
    const orgRuntime = createOrganizationRuntime({ repository: orgRepo })
    const access1 = createAccessService()
    let disposeAuthority = access1.register('authority', orgRuntime.authority)
    access1.register('view', orgRuntime.viewProvider)

    const subscribedParticipants: string[] = []
    const activeListeners = new Set<(ev: DecisionEventV1) => void>()

    // Seed conductor participant + active primary binding through real organization commands.
    const ownerAuth = await access1.authenticate({ kind: 'localOwner', secret: access1.getOwnerSecret() })
    expect(ownerAuth.ok).toBe(true)
    if (!ownerAuth.ok) return
    const commitRes = await ownerAuth.value.organization.command('commit', {
      requestId: asRequestId('pi01-seed-lead'),
      changes: [
        { kind: 'createParticipant', id: LEAD_P, participantKind: 'agent', name: 'Lead Conductor' },
        { kind: 'addMember', memberId: LEAD_P, scopeId: 'personal' as ScopeId },
        {
          kind: 'grantCapability',
          principalId: LEAD_P,
          capability: 'coordination.decision.read',
          scopeId: 'personal' as ScopeId,
          effect: 'allow',
        },
        {
          kind: 'grantCapability',
          principalId: LEAD_P,
          capability: 'coordination.decision.respond',
          scopeId: 'personal' as ScopeId,
          effect: 'allow',
        },
      ],
    })
    expect(commitRes.ok).toBe(true)
    const bindRes = await ownerAuth.value.organization.command('bindEndpoint', {
      requestId: asRequestId('pi01-bind-lead'),
      participantId: LEAD_P,
      endpointRef: 'provider-dsh:local:lead-session-1' as EndpointRef,
      primary: true,
    })
    expect(bindRes.ok).toBe(true)

    const root = new Context()
    const warnings: string[] = []
    ;(root as unknown as { logger: { warn: (m: string) => void } }).logger = {
      warn: (m: string) => warnings.push(m),
    }

    const serializableConfig: conductorPlugin.ConductorPluginConfig = JSON.parse(
      JSON.stringify({
        bindings: [
          {
            participantId: LEAD_P,
            providerInstanceId: DSH_PID,
            scopeId: 'personal',
          },
        ],
      }),
    ) as conductorPlugin.ConductorPluginConfig

    const gate1 = createRecoveryGate()
    const gate2 = createRecoveryGate()
    let accessProviderFork: { dispose(): void | Promise<void> } | undefined
    let coordProviderFork: { dispose(): void | Promise<void> } | undefined
    let gateProviderFork: { dispose(): void | Promise<void> } | undefined
    let conductorFork: { dispose(): void | Promise<void> } | undefined

    try {
      // 1. Mount conductor with serializable config ONLY before access/coordination/gate exist -> loud UNAVAILABLE.
      conductorFork = root.plugin(conductorPlugin, serializableConfig)
      await flushMicrotasks()
      const statusBefore = (
        root.get(CONDUCTOR_STATUS_SERVICE_KEY) as conductorPlugin.ConductorStatusHandle | undefined
      )?.getStatus()
      expect(statusBefore).toMatchObject({
        state: 'unavailable',
        reason: 'missing_access_service',
        missingDependencies: [ACCESS_SERVICE_KEY, COORDINATION_SERVICE_KEY, RECOVERY_GATE_SERVICE_KEY],
        bindingCount: 1,
        activeBindingCount: 0,
      })
      expect(warnings.some(w => w.includes('UNAVAILABLE'))).toBe(true)
      expect(activeListeners.size).toBe(0)

      // 2. Provide AccessServiceV1 + RecoveryGate WITHOUT coordination yet -> stays unavailable (no false active).
      accessProviderFork = root.plugin((c) => {
        const sc = c as unknown as { provide(k: string): void; set(k: string, v: unknown): void }
        sc.provide(ACCESS_SERVICE_KEY)
        sc.set(ACCESS_SERVICE_KEY, access1)
      })
      gateProviderFork = root.plugin((c) => {
        const sc = c as unknown as { provide(k: string): void; set(k: string, v: unknown): void }
        sc.provide(RECOVERY_GATE_SERVICE_KEY)
        sc.set(RECOVERY_GATE_SERVICE_KEY, gate1.observer)
        sc.provide(REPORTER_REGISTRY_KEY)
        sc.set(REPORTER_REGISTRY_KEY, Object.freeze({ registerOwner: gate1.registerOwner }))
      })
      await flushMicrotasks()
      const g1Stages = gate1.registerOwner('test-pi01-g1', [
        'migration-backup',
        'identity-grants',
        'provider-register-fence',
        'native-snapshot-reconcile',
        'outbox',
      ])
      for (const stage of [
        'migration-backup',
        'identity-grants',
        'provider-register-fence',
        'native-snapshot-reconcile',
        'outbox',
      ] as const) {
        g1Stages.start(stage)
        g1Stages.complete(stage, 'ready')
      }
      await new Promise(r => setTimeout(r, 20))
      expect(activeListeners.size).toBe(0)
      expect(
        (root.get(CONDUCTOR_STATUS_SERVICE_KEY) as conductorPlugin.ConductorStatusHandle | undefined)?.getStatus()
          ?.state,
      ).toBe('unavailable')

      // 3. Late-register coordination view + provide conductableCoordinationV1 WITHOUT replacing access or gate ->
      //    conductor automatically wires, mints BoundClientV1, and transitions to active/1.
      const provideCoord = () =>
        root.plugin((c) => {
          const disposeView = access1.register('view', {
            kind: 'coordination',
            open: (principal) =>
              ({
                subscribeDecisions: (_filter: unknown, cb: (ev: DecisionEventV1) => void) => {
                  if (principal.subject.kind === 'participant') {
                    subscribedParticipants.push(principal.subject.participantId)
                  }
                  activeListeners.add(cb)
                  return () => {
                    activeListeners.delete(cb)
                  }
                },
              }) as never,
          })
          const sc = c as unknown as { provide(k: string): void; set(k: string, v: unknown): void }
          sc.provide(COORDINATION_SERVICE_KEY)
          sc.set(COORDINATION_SERVICE_KEY, { kind: 'test-coordination' })
          c.effect(() => () => disposeView())
        })
      coordProviderFork = provideCoord()
      await new Promise(r => setTimeout(r, 30))

      expect(activeListeners.size).toBe(1)
      expect(subscribedParticipants).toEqual([LEAD_P])
      expect(hasStrictStageOrdering(gate1.observer.snapshot())).toBe(true)
      expect(
        (root.get(CONDUCTOR_STATUS_SERVICE_KEY) as conductorPlugin.ConductorStatusHandle | undefined)?.getStatus(),
      ).toMatchObject({
        state: 'active',
        bindingCount: 1,
        activeBindingCount: 1,
      })

      // 4. Invalidate authority while keeping access and gate mounted -> listeners drop to 0 AND status
      //    immediately reports unavailable(bindings_invalidated, activeBindingCount: 0).
      disposeAuthority()
      await flushMicrotasks()
      expect(activeListeners.size).toBe(0)
      expect(
        (root.get(CONDUCTOR_STATUS_SERVICE_KEY) as conductorPlugin.ConductorStatusHandle | undefined)?.getStatus(),
      ).toMatchObject({
        state: 'unavailable',
        reason: 'bindings_invalidated',
        bindingCount: 1,
        activeBindingCount: 0,
      })

      // Re-register authority and reload coordination -> recovers cleanly to active/1 with zero double subscription.
      disposeAuthority = access1.register('authority', orgRuntime.authority)
      await coordProviderFork.dispose()
      await flushMicrotasks()
      coordProviderFork = provideCoord()
      await new Promise(r => setTimeout(r, 30))
      expect(activeListeners.size).toBe(1)
      expect(
        (root.get(CONDUCTOR_STATUS_SERVICE_KEY) as conductorPlugin.ConductorStatusHandle | undefined)?.getStatus(),
      ).toMatchObject({
        state: 'active',
        bindingCount: 1,
        activeBindingCount: 1,
      })

      // 5. Reload the recovery gate service -> old conductor runtime disposes (0 leaked listeners)
      //    and re-wires cleanly onto gate2.
      await gateProviderFork.dispose()
      gate1.dispose()
      await flushMicrotasks()
      expect(activeListeners.size).toBe(0)

      gateProviderFork = root.plugin((c) => {
        const sc = c as unknown as { provide(k: string): void; set(k: string, v: unknown): void }
        sc.provide(RECOVERY_GATE_SERVICE_KEY)
        sc.set(RECOVERY_GATE_SERVICE_KEY, gate2.observer)
        sc.provide(REPORTER_REGISTRY_KEY)
        sc.set(REPORTER_REGISTRY_KEY, Object.freeze({ registerOwner: gate2.registerOwner }))
      })
      await flushMicrotasks()

      const g2Stages = gate2.registerOwner('test-pi01-g2', [
        'migration-backup',
        'identity-grants',
        'provider-register-fence',
        'native-snapshot-reconcile',
        'outbox',
      ])
      for (const stage of [
        'migration-backup',
        'identity-grants',
        'provider-register-fence',
        'native-snapshot-reconcile',
        'outbox',
      ] as const) {
        g2Stages.start(stage)
        g2Stages.complete(stage, 'ready')
      }
      await new Promise(r => setTimeout(r, 30))

      expect(activeListeners.size).toBe(1)
      expect(hasStrictStageOrdering(gate2.observer.snapshot())).toBe(true)
    } finally {
      await conductorFork?.dispose()
      await coordProviderFork?.dispose()
      await gateProviderFork?.dispose()
      await accessProviderFork?.dispose()
      gate1.dispose()
      gate2.dispose()
      access1.dispose()
      db.close()
      expect(activeListeners.size).toBe(0)
    }
  })

  it('fails closed with FORBIDDEN + loud status for human participants, foreign/channel bindings, missing grants, non-primary/ambiguous bindings, and unknown/client keys in bindings[]', async () => {
    const db = openOrganizationDb(':memory:')
    const orgRepo = new OrganizationRepository(db)
    orgRepo.ensureDefaultPersonalOrg()
    const orgRuntime = createOrganizationRuntime({ repository: orgRepo })
    const access = createAccessService()
    access.register('authority', orgRuntime.authority)
    access.register('view', orgRuntime.viewProvider)
    let subscribeCount = 0
    access.register('view', {
      kind: 'coordination',
      open: () =>
        ({
          subscribeDecisions: () => {
            subscribeCount += 1
            return () => {}
          },
        }) as never,
    })

    const ownerAuth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
    expect(ownerAuth.ok).toBe(true)
    if (!ownerAuth.ok) return

    const HUMAN_P = 'p_human_sec' as ParticipantId
    const AGENT_NO_GRANT = 'p_agent_no_grant' as ParticipantId
    const AGENT_WILDCARD = 'p_agent_wildcard' as ParticipantId
    const AGENT_RES_SCOPED = 'p_agent_res_scoped' as ParticipantId
    const AGENT_RESPOND_ONLY = 'p_agent_respond_only' as ParticipantId
    const AGENT_VALID = 'p_agent_valid_for_field_checks' as ParticipantId
    const AGENT_FOREIGN = 'p_agent_foreign' as ParticipantId
    const AGENT_CH = 'p_agent_channel' as ParticipantId
    const AGENT_NON_PRIMARY = 'p_agent_non_primary' as ParticipantId
    const AGENT_AMBIG = 'p_agent_ambig' as ParticipantId

    await ownerAuth.value.organization.command('commit', {
      requestId: asRequestId('pi01-sec-seed'),
      changes: [
        { kind: 'createParticipant', id: HUMAN_P, participantKind: 'human', name: 'Human Sec' },
        { kind: 'createParticipant', id: AGENT_NO_GRANT, participantKind: 'agent', name: 'Agent NoGrant' },
        { kind: 'createParticipant', id: AGENT_WILDCARD, participantKind: 'agent', name: 'Agent Wildcard' },
        { kind: 'createParticipant', id: AGENT_RES_SCOPED, participantKind: 'agent', name: 'Agent ResScoped' },
        { kind: 'createParticipant', id: AGENT_RESPOND_ONLY, participantKind: 'agent', name: 'Agent RespondOnly' },
        { kind: 'createParticipant', id: AGENT_VALID, participantKind: 'agent', name: 'Agent Valid' },
        { kind: 'createParticipant', id: AGENT_FOREIGN, participantKind: 'agent', name: 'Agent Foreign' },
        { kind: 'createParticipant', id: AGENT_CH, participantKind: 'agent', name: 'Agent Channel' },
        { kind: 'createParticipant', id: AGENT_NON_PRIMARY, participantKind: 'agent', name: 'Agent NonPrimary' },
        { kind: 'createParticipant', id: AGENT_AMBIG, participantKind: 'agent', name: 'Agent Ambig' },
        // Grant read + respond to participants testing non-grant gates; grant defective patterns to grant-gate negatives.
        { kind: 'grantCapability', principalId: HUMAN_P, capability: 'coordination.decision.read', scopeId: 'personal' as ScopeId },
        { kind: 'grantCapability', principalId: HUMAN_P, capability: 'coordination.decision.respond', scopeId: 'personal' as ScopeId },
        { kind: 'grantCapability', principalId: AGENT_WILDCARD, capability: 'coordination.decision.read', scopeId: 'personal' as ScopeId },
        { kind: 'grantCapability', principalId: AGENT_WILDCARD, capability: 'coordination.*', scopeId: 'personal' as ScopeId },
        { kind: 'grantCapability', principalId: AGENT_RES_SCOPED, capability: 'coordination.decision.read', scopeId: 'personal' as ScopeId },
        { kind: 'grantCapability', principalId: AGENT_RES_SCOPED, capability: 'coordination.decision.respond', scopeId: 'personal' as ScopeId, resourceRef: 'task:unrelated' },
        { kind: 'grantCapability', principalId: AGENT_RESPOND_ONLY, capability: 'coordination.decision.respond', scopeId: 'personal' as ScopeId },
        { kind: 'grantCapability', principalId: AGENT_VALID, capability: 'coordination.decision.read', scopeId: 'personal' as ScopeId },
        { kind: 'grantCapability', principalId: AGENT_VALID, capability: 'coordination.decision.respond', scopeId: 'personal' as ScopeId },
        { kind: 'grantCapability', principalId: AGENT_FOREIGN, capability: 'coordination.decision.read', scopeId: 'personal' as ScopeId },
        { kind: 'grantCapability', principalId: AGENT_FOREIGN, capability: 'coordination.decision.respond', scopeId: 'personal' as ScopeId },
        { kind: 'grantCapability', principalId: AGENT_CH, capability: 'coordination.decision.read', scopeId: 'personal' as ScopeId },
        { kind: 'grantCapability', principalId: AGENT_CH, capability: 'coordination.decision.respond', scopeId: 'personal' as ScopeId },
        { kind: 'grantCapability', principalId: AGENT_NON_PRIMARY, capability: 'coordination.decision.read', scopeId: 'personal' as ScopeId },
        { kind: 'grantCapability', principalId: AGENT_NON_PRIMARY, capability: 'coordination.decision.respond', scopeId: 'personal' as ScopeId },
        { kind: 'grantCapability', principalId: AGENT_AMBIG, capability: 'coordination.decision.read', scopeId: 'personal' as ScopeId },
        { kind: 'grantCapability', principalId: AGENT_AMBIG, capability: 'coordination.decision.respond', scopeId: 'personal' as ScopeId },
      ],
    })
    await ownerAuth.value.organization.command('bindEndpoint', {
      requestId: asRequestId('pi01-sec-b1'),
      participantId: HUMAN_P,
      endpointRef: 'telegram:bot1:10001' as EndpointRef,
      primary: true,
    })
    await ownerAuth.value.organization.command('bindEndpoint', {
      requestId: asRequestId('pi01-sec-b1b'),
      participantId: AGENT_NO_GRANT,
      endpointRef: 'provider-dsh:local:nogrant-1' as EndpointRef,
      primary: true,
    })
    await ownerAuth.value.organization.command('bindEndpoint', {
      requestId: asRequestId('pi01-sec-b1w'),
      participantId: AGENT_WILDCARD,
      endpointRef: 'provider-dsh:local:wildcard-1' as EndpointRef,
      primary: true,
    })
    await ownerAuth.value.organization.command('bindEndpoint', {
      requestId: asRequestId('pi01-sec-b1r'),
      participantId: AGENT_RES_SCOPED,
      endpointRef: 'provider-dsh:local:resscoped-1' as EndpointRef,
      primary: true,
    })
    await ownerAuth.value.organization.command('bindEndpoint', {
      requestId: asRequestId('pi01-sec-b1ro'),
      participantId: AGENT_RESPOND_ONLY,
      endpointRef: 'provider-dsh:local:respondonly-1' as EndpointRef,
      primary: true,
    })
    await ownerAuth.value.organization.command('bindEndpoint', {
      requestId: asRequestId('pi01-sec-b1v'),
      participantId: AGENT_VALID,
      endpointRef: 'provider-dsh:local:valid-1' as EndpointRef,
      primary: true,
    })
    await ownerAuth.value.organization.command('bindEndpoint', {
      requestId: asRequestId('pi01-sec-b1c'),
      participantId: AGENT_FOREIGN,
      endpointRef: 'provider-codex:local:foreign-1' as EndpointRef,
      primary: true,
    })
    await ownerAuth.value.organization.command('bindEndpoint', {
      requestId: asRequestId('pi01-sec-b2'),
      participantId: AGENT_CH,
      endpointRef: 'telegram:bot1:10002' as EndpointRef,
      primary: true,
    })
    await ownerAuth.value.organization.command('bindEndpoint', {
      requestId: asRequestId('pi01-sec-b3'),
      participantId: AGENT_NON_PRIMARY,
      endpointRef: 'provider-dsh:local:non-primary-1' as EndpointRef,
      primary: false,
    })
    await ownerAuth.value.organization.command('bindEndpoint', {
      requestId: asRequestId('pi01-sec-b4'),
      participantId: AGENT_AMBIG,
      endpointRef: 'provider-dsh:local:ambig-1' as EndpointRef,
      primary: true,
    })
    await ownerAuth.value.organization.command('bindEndpoint', {
      requestId: asRequestId('pi01-sec-b5'),
      participantId: AGENT_AMBIG,
      endpointRef: 'provider-dsh:local:ambig-2' as EndpointRef,
      primary: true,
    })

    const badConfigs: readonly conductorPlugin.ConductorPluginConfig[] = [
      { bindings: [{ participantId: HUMAN_P, providerInstanceId: DSH_PID, scopeId: 'personal' as ScopeId }] },
      { bindings: [{ participantId: AGENT_NO_GRANT, providerInstanceId: DSH_PID, scopeId: 'personal' as ScopeId }] },
      { bindings: [{ participantId: AGENT_WILDCARD, providerInstanceId: DSH_PID, scopeId: 'personal' as ScopeId }] },
      { bindings: [{ participantId: AGENT_RES_SCOPED, providerInstanceId: DSH_PID, scopeId: 'personal' as ScopeId }] },
      { bindings: [{ participantId: AGENT_RESPOND_ONLY, providerInstanceId: DSH_PID, scopeId: 'personal' as ScopeId }] },
      { bindings: [{ participantId: AGENT_FOREIGN, providerInstanceId: DSH_PID, scopeId: 'personal' as ScopeId }] },
      { bindings: [{ participantId: AGENT_CH, providerInstanceId: DSH_PID, scopeId: 'personal' as ScopeId, endpointRef: 'telegram:bot1:10002' as EndpointRef }] },
      { bindings: [{ participantId: AGENT_NON_PRIMARY, providerInstanceId: DSH_PID, scopeId: 'personal' as ScopeId, endpointRef: 'provider-dsh:local:non-primary-1' as EndpointRef }] },
      { bindings: [{ participantId: AGENT_AMBIG, providerInstanceId: DSH_PID, scopeId: 'personal' as ScopeId, endpointRef: 'provider-dsh:local:ambig-1' as EndpointRef }] },
      {
        bindings: [
          {
            participantId: AGENT_VALID,
            providerInstanceId: DSH_PID,
            scopeId: 'personal' as ScopeId,
            client: { check: () => ({ ok: true, value: undefined }) },
          } as unknown as conductorPlugin.ConductorSerializableBindingConfig,
        ],
      },
      // Single-field optional shape validation negatives on an otherwise valid agent.
      {
        bindings: [
          {
            participantId: AGENT_VALID,
            providerInstanceId: DSH_PID,
            scopeId: 'personal' as ScopeId,
            sessionId: 42,
          } as unknown as conductorPlugin.ConductorSerializableBindingConfig,
        ],
      },
      {
        bindings: [
          {
            participantId: AGENT_VALID,
            providerInstanceId: DSH_PID,
            scopeId: 'personal' as ScopeId,
            adopt: 'false',
          } as unknown as conductorPlugin.ConductorSerializableBindingConfig,
        ],
      },
      {
        bindings: [
          {
            participantId: AGENT_VALID,
            providerInstanceId: DSH_PID,
            scopeId: 'personal' as ScopeId,
            toolAttachmentRef: '',
          } as unknown as conductorPlugin.ConductorSerializableBindingConfig,
        ],
      },
      {
        bindings: [
          {
            participantId: AGENT_VALID,
            providerInstanceId: DSH_PID,
            scopeId: 'personal' as ScopeId,
            title: 123,
          } as unknown as conductorPlugin.ConductorSerializableBindingConfig,
        ],
      },
      {
        bindings: [
          {
            participantId: AGENT_VALID,
            providerInstanceId: DSH_PID,
            scopeId: 'personal' as ScopeId,
            workspace: { rootPath: '' },
          } as unknown as conductorPlugin.ConductorSerializableBindingConfig,
        ],
      },
    ]

    try {
      for (const cfg of badConfigs) {
        const gate = createRecoveryGate()
        const stages = gate.registerOwner('sec-test-1-5', [
          'migration-backup',
          'identity-grants',
          'provider-register-fence',
          'native-snapshot-reconcile',
          'outbox',
        ])
        const host = createFakeCtx(
          new Map<string, unknown>([
            [ACCESS_SERVICE_KEY, access],
            [COORDINATION_SERVICE_KEY, { kind: 'test-coordination' }],
            [RECOVERY_GATE_SERVICE_KEY, gate.observer],
            [REPORTER_REGISTRY_KEY, Object.freeze({ registerOwner: gate.registerOwner })],
          ]),
        )
        applyConductor(host.ctx, cfg)
        for (const s of [
          'migration-backup',
          'identity-grants',
          'provider-register-fence',
          'native-snapshot-reconcile',
          'outbox',
        ] as const) {
          stages.start(s)
          stages.complete(s, 'ready')
        }
        await new Promise(r => setTimeout(r, 20))
        expect(subscribeCount).toBe(0)
        expect(gate.observer.snapshot().stages.find(s => s.stage === 'automation')?.status).toBe('failed')
        expect(host.warnings.some(w => w.includes('FORBIDDEN'))).toBe(true)
        host.dispose()
        gate.dispose()
      }
    } finally {
      access.dispose()
      db.close()
    }
  })

  it('observes a real decision.opened through production DecisionService after Cordis service reload when granted read+respond', async () => {
    const orgDb = openOrganizationDb(':memory:')
    const orgRepo = new OrganizationRepository(orgDb)
    orgRepo.ensureDefaultPersonalOrg()
    const orgRuntime = createOrganizationRuntime({ repository: orgRepo })

    const coordDb = openCoordinationDb(':memory:')
    const coordRepo = new CoordinationRepository(coordDb)
    const decisionRepo = new SqliteDecisionRepository({ dbPath: ':memory:' })
    const decisionService = createDecisionService({
      repository: decisionRepo,
      verifyNativeRequest: async () => ({ ok: true, value: undefined }),
    })
    const coordRuntime = createCoordinationRuntime({
      repository: coordRepo,
      decisionService,
    })
    coordRuntime.registry.register('escalationPolicy', {
      id: 'pi01-real-decision-policy' as EscalationPolicyId,
      evaluate: () => ({
        route: [
          { stageIndex: 0, kind: 'conductor', approverId: LEAD_P },
          { stageIndex: 1, kind: 'human', approverId: 'owner' as ParticipantId },
        ],
        reason: 'pi01 real decision route',
      }),
    })

    const access = createAccessService()
    access.register('authority', orgRuntime.authority)
    access.register('view', orgRuntime.viewProvider)
    const wakes: Array<{ readonly to: ParticipantId; readonly requestId: string }> = []
    access.register('view', {
      kind: 'messaging',
      open: () =>
        ({
          command: async (name: string, input: { to: ParticipantId; requestId: string }) => {
            if (name === 'send') wakes.push({ to: input.to, requestId: input.requestId })
            return { ok: true, value: { id: 'msg_1', replayed: false } }
          },
        }) as never,
    })
    const leadRef: SessionRef = {
      id: toSessionId(DSH_PID, asNativeSessionId('lead-session-real')),
      providerInstanceId: DSH_PID,
      nativeId: asNativeSessionId('lead-session-real'),
    }
    access.register('view', {
      kind: 'session',
      open: () =>
        ({
          query: async () => ({ ok: true, value: { ref: leadRef } }),
          command: async () => ({ ok: true, value: { state: 'completed', sessionId: leadRef.id, created: { sessionRef: leadRef } } }),
          subscribe: () => () => {},
        }) as never,
    })

    const ownerAuth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
    expect(ownerAuth.ok).toBe(true)
    if (!ownerAuth.ok) return
    await ownerAuth.value.organization.command('commit', {
      requestId: asRequestId('pi01-real-seed'),
      changes: [
        { kind: 'createParticipant', id: LEAD_P, participantKind: 'agent', name: 'Lead Real' },
        { kind: 'addMember', memberId: LEAD_P, scopeId: 'personal' as ScopeId },
        { kind: 'grantCapability', principalId: LEAD_P, capability: 'coordination.decision.read', scopeId: 'personal' as ScopeId },
        { kind: 'grantCapability', principalId: LEAD_P, capability: 'coordination.decision.respond', scopeId: 'personal' as ScopeId },
      ],
    })
    await ownerAuth.value.organization.command('bindEndpoint', {
      requestId: asRequestId('pi01-real-bind'),
      participantId: LEAD_P,
      endpointRef: 'provider-dsh:local:lead-session-real' as EndpointRef,
      primary: true,
    })

    const root = new Context()
    const gate = createRecoveryGate()
    const stages = gate.registerOwner('pi01-real-1-5', [
      'migration-backup',
      'identity-grants',
      'provider-register-fence',
      'native-snapshot-reconcile',
      'outbox',
    ])
    for (const s of [
      'migration-backup',
      'identity-grants',
      'provider-register-fence',
      'native-snapshot-reconcile',
      'outbox',
    ] as const) {
      stages.start(s)
      stages.complete(s, 'ready')
    }

    const mountCoord = () =>
      root.plugin((c) => {
        const disposeView = access.register('view', coordRuntime.viewProvider)
        const sc = c as unknown as { provide(k: string): void; set(k: string, v: unknown): void }
        sc.provide(COORDINATION_SERVICE_KEY)
        sc.set(COORDINATION_SERVICE_KEY, coordRuntime.registry)
        c.effect(() => () => disposeView())
      })

    const accessFork = root.plugin((c) => {
      const sc = c as unknown as { provide(k: string): void; set(k: string, v: unknown): void }
      sc.provide(ACCESS_SERVICE_KEY)
      sc.set(ACCESS_SERVICE_KEY, access)
    })
    const gateFork = root.plugin((c) => {
      const sc = c as unknown as { provide(k: string): void; set(k: string, v: unknown): void }
      sc.provide(RECOVERY_GATE_SERVICE_KEY)
      sc.set(RECOVERY_GATE_SERVICE_KEY, gate.observer)
      sc.provide(REPORTER_REGISTRY_KEY)
      sc.set(REPORTER_REGISTRY_KEY, Object.freeze({ registerOwner: gate.registerOwner }))
    })
    let coordFork = mountCoord()
    const conductorFork = root.plugin(conductorPlugin, {
      bindings: [{ participantId: LEAD_P, providerInstanceId: DSH_PID, scopeId: 'personal' as ScopeId }],
    })

    try {
      await new Promise(r => setTimeout(r, 40))
      expect(
        (root.get(CONDUCTOR_STATUS_SERVICE_KEY) as conductorPlugin.ConductorStatusHandle | undefined)?.getStatus(),
      ).toMatchObject({ state: 'active', activeBindingCount: 1 })

      // Reload coordination service, then open a real Decision through production DecisionService.
      await coordFork.dispose()
      await flushMicrotasks()
      coordFork = mountCoord()
      await new Promise(r => setTimeout(r, 40))

      const ownerFresh = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
      expect(ownerFresh.ok).toBe(true)
      if (!ownerFresh.ok) return
      const opened = await ownerFresh.value.coordination!.command('requestDecision', {
        requestId: asRequestId('pi01-real-dec-1'),
        target: {
          id: toSessionId(DSH_PID, asNativeSessionId('worker-real-1')),
          providerInstanceId: DSH_PID,
          nativeId: asNativeSessionId('worker-real-1'),
        },
        nativeRequestId: 'nr_pi01_real_1',
        actionDigest: 'sha256:pi01real1',
        sessionGeneration: 1,
        scopeId: 'personal' as ScopeId,
        expiresAt: new Date(Date.now() + 600_000).toISOString() as IsoTimestamp,
      })
      expect(opened.ok).toBe(true)
      await new Promise(r => setTimeout(r, 50))
      expect(wakes.length).toBe(1)
      expect(wakes[0]!.to).toBe(LEAD_P)
    } finally {
      await conductorFork.dispose()
      await coordFork.dispose()
      await gateFork.dispose()
      await accessFork.dispose()
      gate.dispose()
      access.dispose()
      decisionRepo.close()
      coordDb.close()
      orgDb.close()
    }
  })
})
