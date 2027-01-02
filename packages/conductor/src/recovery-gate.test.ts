import { ACCESS_SERVICE_KEY, type BoundClientV1 } from '@conductable/api-v1/access'
import { COORDINATION_SERVICE_KEY, type DecisionEventV1 } from '@conductable/api-v1/coordination'
import type { ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import {
  RECOVERY_GATE_SERVICE_KEY,
  RESTART_RECOVERY_STAGES,
  type ProviderInstanceId,
  type RecoveryGateObserverV1,
  type RecoveryStageRecordV1,
  type RecoveryStageStatusV1,
  type RestartRecoveryStageV1,
} from '@conductable/api-v1/session'
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import {
  CONDUCTOR_STATUS_SERVICE_KEY,
  REQUIRED_PRODUCTION_SERVICES,
  apply,
  name,
  type ConductorStatusHandle,
} from './index.js'

const REPORTER_REGISTRY_KEY = '__conductableRecoveryGateReporterRegistry'
const DSH_PID = 'provider-dsh:local' as ProviderInstanceId
const LEAD_P = 'p_conductor_lead' as ParticipantId

function makeSubscribingClient(options?: {
  readonly throwOnSubscribe?: Error
  readonly throwOnInvalidated?: Error
  readonly throwOnInvalidatedDispose?: Error
  readonly onSubscribe?: () => void
}) {
  const listeners = new Set<(ev: DecisionEventV1) => void>()
  const client = {
    check: () => ({ ok: true, value: undefined }),
    onInvalidated: () => {
      if (options?.throwOnInvalidated) throw options.throwOnInvalidated
      return () => {
        if (options?.throwOnInvalidatedDispose) throw options.throwOnInvalidatedDispose
      }
    },
    coordination: {
      subscribeDecisions: (
        _filter: unknown,
        cb: (ev: DecisionEventV1) => void,
      ): (() => void) => {
        if (options?.throwOnSubscribe) throw options.throwOnSubscribe
        options?.onSubscribe?.()
        listeners.add(cb)
        return () => {
          listeners.delete(cb)
        }
      },
    },
  } as unknown as BoundClientV1
  return { client, listeners }
}

interface FakeGateController {
  readonly observer: RecoveryGateObserverV1
  readonly registry: {
    registerOwner(
      ownerId: string,
      stages: readonly RestartRecoveryStageV1[],
    ): {
      start(stage: RestartRecoveryStageV1, detail?: Readonly<Record<string, unknown>>): void
      complete(
        stage: RestartRecoveryStageV1,
        outcome: 'ready' | 'degraded' | 'failed',
        detail?: Readonly<Record<string, unknown>>,
      ): void
    }
  }
  readonly events: string[]
  readonly registeredOwners: Array<{ readonly ownerId: string; readonly stages: readonly RestartRecoveryStageV1[] }>
  readonly waitAborted: () => boolean
  setStageStatus(stage: RestartRecoveryStageV1, status: RecoveryStageStatusV1): void
  releaseOutbox(status: 'ready' | 'failed'): void
  disposeGate(): void
}

function createFakeGate(): FakeGateController {
  const statuses = new Map<RestartRecoveryStageV1, RecoveryStageStatusV1>(
    RESTART_RECOVERY_STAGES.map(s => [s, 'pending']),
  )
  const events: string[] = []
  const registeredOwners: Array<{ readonly ownerId: string; readonly stages: readonly RestartRecoveryStageV1[] }> = []
  let outboxResolve: ((rec: RecoveryStageRecordV1) => void) | undefined
  let outboxReject: ((err: unknown) => void) | undefined
  let aborted = false
  let seq = 0

  const makeRecord = (stage: RestartRecoveryStageV1, status: RecoveryStageStatusV1): RecoveryStageRecordV1 => ({
    stage,
    status,
    startSeq: status === 'pending' ? null : ++seq,
    completeSeq: status === 'pending' || status === 'running' ? null : ++seq,
    startedAt: status === 'pending' ? null : ('2027-01-01T00:00:00.000Z' as RecoveryStageRecordV1['startedAt']),
    completedAt:
      status === 'pending' || status === 'running'
        ? null
        : ('2027-01-01T00:00:00.000Z' as RecoveryStageRecordV1['completedAt']),
  })

  const observer: RecoveryGateObserverV1 = {
    snapshot: () => ({
      stages: RESTART_RECOVERY_STAGES.map(stage => makeRecord(stage, statuses.get(stage) ?? 'pending')),
      transitions: [],
    }),
    waitFor: (stage, options) => {
      const current = statuses.get(stage) ?? 'pending'
      if (current === 'ready' || current === 'degraded' || current === 'failed') {
        return Promise.resolve(makeRecord(stage, current))
      }
      if (options?.signal?.aborted) {
        aborted = true
        return Promise.reject({ code: 'UNAVAILABLE', message: 'aborted' })
      }
      return new Promise<RecoveryStageRecordV1>((resolve, reject) => {
        const onAbort = () => {
          aborted = true
          reject({ code: 'UNAVAILABLE', message: 'aborted' })
        }
        options?.signal?.addEventListener('abort', onAbort, { once: true })
        outboxResolve = rec => {
          options?.signal?.removeEventListener('abort', onAbort)
          resolve(rec)
        }
        outboxReject = err => {
          options?.signal?.removeEventListener('abort', onAbort)
          reject(err)
        }
      })
    },
    subscribe: () => () => {},
  }

  const registry = {
    registerOwner(ownerId: string, stages: readonly RestartRecoveryStageV1[]) {
      for (const stage of stages) {
        const s = statuses.get(stage)
        if (s === 'ready' || s === 'degraded' || s === 'failed') {
          throw { code: 'CONFLICT', message: `stage ${stage} already terminal` }
        }
      }
      registeredOwners.push({ ownerId, stages: [...stages] })
      events.push(`register:${ownerId}:${stages.join(',')}`)
      return {
        start(stage: RestartRecoveryStageV1) {
          statuses.set(stage, 'running')
          events.push(`start:${stage}`)
        },
        complete(stage: RestartRecoveryStageV1, outcome: 'ready' | 'degraded' | 'failed') {
          statuses.set(stage, outcome)
          events.push(`complete:${stage}:${outcome}`)
        },
      }
    },
  }

  return {
    observer,
    registry,
    events,
    registeredOwners,
    waitAborted: () => aborted,
    setStageStatus: (stage, status) => {
      statuses.set(stage, status)
    },
    releaseOutbox: status => {
      statuses.set('outbox', status)
      outboxResolve?.(makeRecord('outbox', status))
    },
    disposeGate: () => {
      outboxReject?.({ code: 'UNAVAILABLE', message: 'Recovery gate disposed' })
    },
  }
}

function createFakeCtx(
  services: ReadonlyMap<string, unknown>,
  options?: { readonly throwOnWarn?: boolean },
) {
  const cleanups: Array<() => void> = []
  const warnings: string[] = []
  const provided = new Map<string, unknown>()
  const ctx = {
    get: (key: string) => services.get(key) ?? provided.get(key),
    provide: (key: string, value: unknown) => {
      provided.set(key, value)
    },
    effect: (fn: () => () => void) => {
      cleanups.push(fn())
    },
    logger: {
      warn: (msg: string) => {
        warnings.push(msg)
        if (options?.throwOnWarn) throw new Error('logger warn boom')
      },
    },
  } as unknown as Context
  return {
    ctx,
    warnings,
    getStatus: () => (provided.get(CONDUCTOR_STATUS_SERVICE_KEY) as ConductorStatusHandle | undefined)?.getStatus(),
    dispose: () => {
      for (const c of cleanups) c()
    },
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve()
  }
}

describe('@conductable/conductor Stage 6 recovery gate (ADR-0012)', () => {
  it('declares reactive ctx.inject dependencies for ACCESS_SERVICE_KEY, COORDINATION_SERVICE_KEY, and RECOVERY_GATE_SERVICE_KEY', () => {
    expect(REQUIRED_PRODUCTION_SERVICES).toEqual([
      ACCESS_SERVICE_KEY,
      COORDINATION_SERVICE_KEY,
      RECOVERY_GATE_SERVICE_KEY,
    ])
    const injectedDeps: Array<readonly string[]> = []
    const fakeCtx = {
      get: () => undefined,
      provide: () => {},
      effect: () => {},
      inject: (deps: readonly string[]) => {
        injectedDeps.push([...deps])
      },
      logger: { warn: () => {} },
    } as unknown as Context
    apply(fakeCtx, { bindings: [{ participantId: LEAD_P, providerInstanceId: DSH_PID, scopeId: 'personal' as ScopeId }] })
    expect(injectedDeps).toEqual([[ACCESS_SERVICE_KEY, COORDINATION_SERVICE_KEY, RECOVERY_GATE_SERVICE_KEY]])
  })

  it('registers Stage 6 owner, awaits outbox ready, then runs start(automation) -> runtime.start() -> complete(automation, ready)', async () => {
    const gate = createFakeGate()
    const { client, listeners } = makeSubscribingClient({
      onSubscribe: () => {
        gate.events.push('runtime:start')
      },
    })
    const { ctx, warnings, dispose } = createFakeCtx(
      new Map<string, unknown>([
        [RECOVERY_GATE_SERVICE_KEY, gate.observer],
        [REPORTER_REGISTRY_KEY, gate.registry],
      ]),
    )

    apply(ctx, {
      testBindings: [{ participantId: LEAD_P, client, providerInstanceId: DSH_PID }],
    })

    // Registered synchronously during apply(), but automation stays inactive while outbox is pending.
    expect(gate.registeredOwners).toEqual([{ ownerId: name, stages: ['automation'] }])
    expect(listeners.size).toBe(0)
    expect(gate.events).toEqual([`register:${name}:automation`])

    // Release Stage 5 ('outbox') as ready.
    gate.releaseOutbox('ready')
    await flushMicrotasks()

    expect(listeners.size).toBe(1)
    expect(gate.events).toEqual([
      `register:${name}:automation`,
      'start:automation',
      'runtime:start',
      'complete:automation:ready',
    ])
    expect(warnings).toEqual([])

    dispose()
    expect(listeners.size).toBe(0)
  })

  it('fails closed when Stage 5 (outbox) completes failed', async () => {
    const gate = createFakeGate()
    const { client, listeners } = makeSubscribingClient()
    const { ctx, warnings, dispose } = createFakeCtx(
      new Map<string, unknown>([
        [RECOVERY_GATE_SERVICE_KEY, gate.observer],
        [REPORTER_REGISTRY_KEY, gate.registry],
      ]),
    )

    apply(ctx, {
      testBindings: [{ participantId: LEAD_P, client, providerInstanceId: DSH_PID }],
    })

    gate.releaseOutbox('failed')
    await flushMicrotasks()

    expect(listeners.size).toBe(0)
    expect(gate.events).toEqual([`register:${name}:automation`])
    expect(warnings.some(w => w.includes('failed closed'))).toBe(true)

    dispose()
  })

  it('fails closed when conductableRecoveryGateV1 is absent without awaitOutboxReady', async () => {
    const { client, listeners } = makeSubscribingClient()
    const { ctx, warnings, dispose } = createFakeCtx(new Map())

    apply(ctx, {
      testBindings: [{ participantId: LEAD_P, client, providerInstanceId: DSH_PID }],
    })
    await flushMicrotasks()

    expect(listeners.size).toBe(0)
    expect(warnings.some(w => w.includes('conductableRecoveryGateV1 is absent'))).toBe(true)

    dispose()
  })

  it('fails closed when conductableRecoveryGateV1 is present without reporter registry (even if awaitOutboxReady is passed)', async () => {
    const gate = createFakeGate()
    const { client, listeners } = makeSubscribingClient()
    const { ctx, warnings, dispose } = createFakeCtx(
      new Map<string, unknown>([[RECOVERY_GATE_SERVICE_KEY, gate.observer]]),
    )

    apply(ctx, {
      testBindings: [{ participantId: LEAD_P, client, providerInstanceId: DSH_PID }],
      awaitOutboxReady: () => Promise.resolve(),
    })
    gate.releaseOutbox('ready')
    await flushMicrotasks()

    expect(listeners.size).toBe(0)
    expect(warnings.some(w => w.includes('failed closed'))).toBe(true)

    dispose()
  })

  it('supports hot-reload when both outbox and automation are already ready, and fails closed if automation or outbox is already failed', async () => {
    const readyGate = createFakeGate()
    readyGate.setStageStatus('outbox', 'ready')
    readyGate.setStageStatus('automation', 'ready')
    const { client: c1, listeners: l1 } = makeSubscribingClient()
    const host1 = createFakeCtx(
      new Map<string, unknown>([
        [RECOVERY_GATE_SERVICE_KEY, readyGate.observer],
        [REPORTER_REGISTRY_KEY, readyGate.registry],
      ]),
    )
    apply(host1.ctx, {
      testBindings: [{ participantId: LEAD_P, client: c1, providerInstanceId: DSH_PID }],
    })
    await flushMicrotasks()
    expect(l1.size).toBe(1)
    expect(readyGate.registeredOwners).toEqual([])
    expect(host1.warnings).toEqual([])
    host1.dispose()

    const failedGate = createFakeGate()
    failedGate.setStageStatus('outbox', 'failed')
    const { client: c2, listeners: l2 } = makeSubscribingClient()
    const host2 = createFakeCtx(
      new Map<string, unknown>([
        [RECOVERY_GATE_SERVICE_KEY, failedGate.observer],
        [REPORTER_REGISTRY_KEY, failedGate.registry],
      ]),
    )
    apply(host2.ctx, {
      testBindings: [{ participantId: LEAD_P, client: c2, providerInstanceId: DSH_PID }],
    })
    await flushMicrotasks()
    expect(l2.size).toBe(0)
    expect(host2.warnings.some(w => w.includes('failed closed'))).toBe(true)
    host2.dispose()
  })

  it('reports complete(automation, failed) and cleans up partial subscriptions if runtime.start() throws after Stage 6 starts (including UNAVAILABLE and AbortError)', async () => {
    const errors: Error[] = [
      new Error('subscribe boom'),
      Object.assign(new Error('coordination unavailable'), { code: 'UNAVAILABLE' }),
      Object.assign(new Error('subscribe aborted'), { name: 'AbortError' }),
    ]

    for (const throwOnSubscribe of errors) {
      const gate = createFakeGate()
      const first = makeSubscribingClient()
      const second = makeSubscribingClient({ throwOnSubscribe })
      const { ctx, warnings, dispose } = createFakeCtx(
        new Map<string, unknown>([
          [RECOVERY_GATE_SERVICE_KEY, gate.observer],
          [REPORTER_REGISTRY_KEY, gate.registry],
        ]),
      )

      apply(ctx, {
        testBindings: [
          { participantId: LEAD_P, client: first.client, providerInstanceId: DSH_PID },
          { participantId: 'p_conductor_dir' as ParticipantId, client: second.client, providerInstanceId: DSH_PID },
        ],
      })
      gate.releaseOutbox('ready')
      await flushMicrotasks()

      expect(first.listeners.size).toBe(0)
      expect(second.listeners.size).toBe(0)
      expect(gate.events).toEqual([
        `register:${name}:automation`,
        'start:automation',
        'complete:automation:failed',
      ])
      expect(warnings.some(w => w.includes('Stage 6 startup gate aborted'))).toBe(true)

      dispose()
    }
  })

  it('isolates throwing subscription cleanups (including hostile name getters and throwing warn) during rollback so remaining subscriptions unwind and Stage 6 completes failed', async () => {
    const hostileDisposeError = Object.defineProperty(new Error('cleanup boom'), 'name', {
      get() {
        throw new Error('name getter')
      },
    })
    const cases = [
      { error: new Error('cleanup boom'), throwOnWarn: false },
      { error: hostileDisposeError, throwOnWarn: false },
      { error: hostileDisposeError, throwOnWarn: true },
    ]

    for (const c of cases) {
      const gate = createFakeGate()
      const first = makeSubscribingClient({
        throwOnInvalidatedDispose: c.error,
      })
      const second = makeSubscribingClient()
      const third = makeSubscribingClient({
        throwOnSubscribe: new Error('subscribe boom'),
      })
      const { ctx, warnings, dispose } = createFakeCtx(
        new Map<string, unknown>([
          [RECOVERY_GATE_SERVICE_KEY, gate.observer],
          [REPORTER_REGISTRY_KEY, gate.registry],
        ]),
        { throwOnWarn: c.throwOnWarn },
      )

      apply(ctx, {
        testBindings: [
          { participantId: LEAD_P, client: first.client, providerInstanceId: DSH_PID },
          { participantId: 'p_conductor_mid' as ParticipantId, client: second.client, providerInstanceId: DSH_PID },
          { participantId: 'p_conductor_dir' as ParticipantId, client: third.client, providerInstanceId: DSH_PID },
        ],
      })
      gate.releaseOutbox('ready')
      await flushMicrotasks()

      expect(first.listeners.size).toBe(0)
      expect(second.listeners.size).toBe(0)
      expect(third.listeners.size).toBe(0)
      expect(gate.events).toEqual([
        `register:${name}:automation`,
        'start:automation',
        'complete:automation:failed',
      ])
      expect(warnings.some(w => w.includes('Stage 6 startup gate aborted'))).toBe(true)

      dispose()
    }
  })

  it('unwinds an in-progress binding subscription when onInvalidated throws during registration (including hostile name getters and throwing warn)', async () => {
    const hostileRegError = Object.defineProperty(new Error('registration'), 'name', {
      get() {
        throw new Error('name getter')
      },
    })
    const cases = [
      { error: new Error('onInvalidated boom'), throwOnWarn: false },
      { error: hostileRegError, throwOnWarn: false },
      { error: hostileRegError, throwOnWarn: true },
    ]

    for (const c of cases) {
      const gate = createFakeGate()
      const first = makeSubscribingClient({
        throwOnInvalidated: c.error,
      })
      const { ctx, warnings, dispose } = createFakeCtx(
        new Map<string, unknown>([
          [RECOVERY_GATE_SERVICE_KEY, gate.observer],
          [REPORTER_REGISTRY_KEY, gate.registry],
        ]),
        { throwOnWarn: c.throwOnWarn },
      )

      apply(ctx, {
        testBindings: [{ participantId: LEAD_P, client: first.client, providerInstanceId: DSH_PID }],
      })
      gate.releaseOutbox('ready')
      await flushMicrotasks()

      expect(first.listeners.size).toBe(0)
      expect(gate.events).toEqual([
        `register:${name}:automation`,
        'start:automation',
        'complete:automation:failed',
      ])
      expect(warnings.some(w => w.includes('Stage 6 startup gate aborted'))).toBe(true)

      dispose()
      expect(first.listeners.size).toBe(0)
    }
  })

  it('cancels cleanly on dispose before Stage 5 completes and on external gate disposal', async () => {
    const gate1 = createFakeGate()
    const { client: c1, listeners: l1 } = makeSubscribingClient()
    const host1 = createFakeCtx(
      new Map<string, unknown>([
        [RECOVERY_GATE_SERVICE_KEY, gate1.observer],
        [REPORTER_REGISTRY_KEY, gate1.registry],
      ]),
    )
    apply(host1.ctx, {
      testBindings: [{ participantId: LEAD_P, client: c1, providerInstanceId: DSH_PID }],
    })
    host1.dispose()
    expect(gate1.waitAborted()).toBe(true)
    gate1.releaseOutbox('ready')
    await flushMicrotasks()
    expect(l1.size).toBe(0)
    expect(gate1.events).toEqual([`register:${name}:automation`])
    expect(host1.warnings).toEqual([])

    const gate2 = createFakeGate()
    const { client: c2, listeners: l2 } = makeSubscribingClient()
    const host2 = createFakeCtx(
      new Map<string, unknown>([
        [RECOVERY_GATE_SERVICE_KEY, gate2.observer],
        [REPORTER_REGISTRY_KEY, gate2.registry],
      ]),
    )
    apply(host2.ctx, {
      testBindings: [{ participantId: LEAD_P, client: c2, providerInstanceId: DSH_PID }],
    })
    gate2.disposeGate()
    await flushMicrotasks()
    expect(l2.size).toBe(0)
    expect(gate2.events).toEqual([`register:${name}:automation`])
    expect(host2.warnings).toEqual([])
    host2.dispose()
  })

  it('does not register or start when enabled is false', async () => {
    const gate = createFakeGate()
    const { client, listeners } = makeSubscribingClient()
    const { ctx, warnings, dispose } = createFakeCtx(
      new Map<string, unknown>([
        [RECOVERY_GATE_SERVICE_KEY, gate.observer],
        [REPORTER_REGISTRY_KEY, gate.registry],
      ]),
    )

    apply(ctx, {
      enabled: false,
      testBindings: [{ participantId: LEAD_P, client, providerInstanceId: DSH_PID }],
    })
    gate.releaseOutbox('ready')
    await flushMicrotasks()

    expect(gate.registeredOwners).toEqual([])
    expect(listeners.size).toBe(0)
    expect(warnings).toEqual([])

    dispose()
  })

  it('warns loudly and reports UNAVAILABLE status when zero bindings are configured or conductableAccessV1 is absent for serializable bindings', async () => {
    // 1. Zero bindings with recovery gate present: warns loudly, status=unavailable(no_bindings_configured),
    //    and still completes Stage 6 ready so host boot does not deadlock on personal installs.
    const gate1 = createFakeGate()
    const host1 = createFakeCtx(
      new Map<string, unknown>([
        [RECOVERY_GATE_SERVICE_KEY, gate1.observer],
        [REPORTER_REGISTRY_KEY, gate1.registry],
      ]),
    )
    apply(host1.ctx, {})
    gate1.releaseOutbox('ready')
    await flushMicrotasks()
    expect(host1.warnings.some(w => w.includes('zero bindings'))).toBe(true)
    expect(host1.getStatus()).toMatchObject({
      state: 'unavailable',
      reason: 'no_bindings_configured',
      bindingCount: 0,
      activeBindingCount: 0,
    })
    expect(gate1.events).toEqual([
      `register:${name}:automation`,
      'start:automation',
      'complete:automation:ready',
    ])
    host1.dispose()

    // 2. Serializable bindings configured without conductableAccessV1: loud UNAVAILABLE log + status.
    const gate2 = createFakeGate()
    const host2 = createFakeCtx(
      new Map<string, unknown>([
        [RECOVERY_GATE_SERVICE_KEY, gate2.observer],
        [REPORTER_REGISTRY_KEY, gate2.registry],
      ]),
    )
    apply(host2.ctx, {
      bindings: [{ participantId: LEAD_P, providerInstanceId: DSH_PID, scopeId: 'personal' as ScopeId }],
    })
    await flushMicrotasks()
    expect(host2.warnings.some(w => w.includes('UNAVAILABLE') && w.includes('conductableAccessV1'))).toBe(true)
    expect(host2.getStatus()).toMatchObject({
      state: 'unavailable',
      reason: 'missing_access_service',
      missingDependencies: [ACCESS_SERVICE_KEY, COORDINATION_SERVICE_KEY],
      bindingCount: 1,
      activeBindingCount: 0,
    })
    host2.dispose()
  })
})
