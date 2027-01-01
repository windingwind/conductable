/**
 * Runtime provider registry with API range negotiation, duplicate rejection, and registration-epoch fencing.
 * Registration epochs are tracked independently from each provider instance's internal event generation
 * so a fresh provider instance starting at generation 1 after reload is accepted cleanly (spec p.24).
 */
import {
  conductableError,
  isNonEmptyString,
  satisfiesApiRange,
  type Disposer,
} from '@conductable/api-v1/common'
import type {
  ProviderInstanceId,
  ProviderRegistrationV1,
  RuntimeEventV1,
  RuntimeProviderV1,
} from '@conductable/api-v1/session'
import type { SessionRepository } from '../infra/repository.js'

/** Active provider registration entry bound to a monotonic registration epoch. */
export interface ActiveProviderEntry {
  /** Provider instance identifier. */
  readonly id: ProviderInstanceId
  /** Monotonic registration epoch assigned by this registry (incremented on reload). */
  readonly epoch: number
  /** Declared registration capabilities. */
  readonly capabilities: readonly string[]
  /** Optional owner namespace. */
  readonly namespace?: string
  /** Underlying provider implementation. */
  readonly implementation: RuntimeProviderV1
}

function validateRegistrationSpec(spec: ProviderRegistrationV1, apiVersion: string): void {
  if (!isNonEmptyString(spec.id)) {
    throw conductableError('INVALID', 'ProviderRegistrationV1.id must be a non-empty string')
  }
  if (!isNonEmptyString(spec.apiRange) || !satisfiesApiRange(apiVersion, spec.apiRange)) {
    throw conductableError(
      'UNSUPPORTED',
      `Provider '${spec.id}' apiRange '${spec.apiRange}' is incompatible with session API ${apiVersion}`,
    )
  }
  if (!Array.isArray(spec.capabilities) || spec.capabilities.some(c => !isNonEmptyString(c))) {
    throw conductableError('INVALID', 'ProviderRegistrationV1.capabilities must be non-empty strings')
  }
  if (spec.namespace !== undefined && !isNonEmptyString(spec.namespace)) {
    throw conductableError('INVALID', 'ProviderRegistrationV1.namespace must be a non-empty string when provided')
  }
  const impl = spec.implementation
  if (
    !impl ||
    typeof impl.describe !== 'function' ||
    typeof impl.discover !== 'function' ||
    typeof impl.snapshot !== 'function' ||
    typeof impl.capabilities !== 'function' ||
    typeof impl.create !== 'function' ||
    typeof impl.execute !== 'function' ||
    typeof impl.subscribe !== 'function'
  ) {
    throw conductableError('INVALID', 'ProviderRegistrationV1.implementation must implement RuntimeProviderV1')
  }
}

function eventBelongsToProvider(event: RuntimeEventV1, providerId: ProviderInstanceId): boolean {
  if (event.providerInstanceId !== providerId) return false
  if (event.sessionRef && event.sessionRef.providerInstanceId !== providerId) return false
  if (event.kind === 'session.observed' && event.observation.ref.providerInstanceId !== providerId) return false
  if (
    (event.kind === 'request.opened' || event.kind === 'request.updated') &&
    event.request.sessionRef.providerInstanceId !== providerId
  ) {
    return false
  }
  return true
}

/** Tracks active providers and fences stale-registration callbacks across reloads. */
export class ProviderRegistry {
  private readonly active = new Map<ProviderInstanceId, { entry: ActiveProviderEntry; disposeSub: Disposer }>()
  private readonly epochs = new Map<ProviderInstanceId, number>()

  constructor(
    private readonly apiVersion: string,
    private readonly repo?: SessionRepository,
  ) {}

  /** Returns the current monotonic registration epoch for `id` (0 if never registered). */
  getEpoch(id: ProviderInstanceId): number {
    return this.epochs.get(id) ?? this.repo?.getProviderGeneration(id) ?? 0
  }

  /** Returns the currently active registration entry for `id`, or `undefined` if unloaded. */
  get(id: ProviderInstanceId): ActiveProviderEntry | undefined {
    return this.active.get(id)?.entry
  }

  /** Returns all currently active provider entries. */
  list(): ActiveProviderEntry[] {
    return Array.from(this.active.values(), v => v.entry)
  }

  /** Validates and registers `spec`, returning an idempotent disposer that fences its registration epoch. */
  register(
    spec: ProviderRegistrationV1,
    onEvent: (event: RuntimeEventV1, registrationEpoch: number) => void,
    onDispose?: (id: ProviderInstanceId, registrationEpoch: number) => void,
  ): Disposer {
    validateRegistrationSpec(spec, this.apiVersion)
    if (this.active.has(spec.id)) {
      throw conductableError('CONFLICT', `Provider '${spec.id}' is already registered`)
    }

    const epoch = this.getEpoch(spec.id) + 1
    this.epochs.set(spec.id, epoch)
    this.repo?.setProviderGeneration(spec.id, epoch)

    let disposed = false
    const entry: ActiveProviderEntry = {
      id: spec.id,
      epoch,
      capabilities: [...spec.capabilities],
      implementation: spec.implementation,
      ...(spec.namespace !== undefined ? { namespace: spec.namespace } : {}),
    }

    const disposeSub = spec.implementation.subscribe(event => {
      if (disposed) return
      const current = this.active.get(spec.id)
      if (!current || current.entry.epoch !== epoch) return
      if (!eventBelongsToProvider(event, spec.id)) return
      onEvent(event, epoch)
    })

    this.active.set(spec.id, { entry, disposeSub })

    return () => {
      if (disposed) return
      disposed = true
      const current = this.active.get(spec.id)
      const wasActive = current !== undefined && current.entry.epoch === epoch
      if (wasActive) {
        this.active.delete(spec.id)
      }
      disposeSub()
      if (wasActive) onDispose?.(spec.id, epoch)
    }
  }

  /** Disposes all active provider subscriptions (e.g. on plugin unload) without deleting sessions. */
  disposeAll(): void {
    for (const [id, record] of Array.from(this.active.entries())) {
      this.active.delete(id)
      record.disposeSub()
    }
  }
}
