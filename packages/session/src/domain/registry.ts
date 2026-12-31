/**
 * Runtime provider registry with API range negotiation, duplicate rejection, and generation fencing.
 * Unloading/disposing a provider fences its generation and stops callbacks without deleting sessions (spec p.24).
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

/** Active provider registration entry bound to a monotonic generation. */
export interface ActiveProviderEntry {
  /** Provider instance identifier. */
  readonly id: ProviderInstanceId
  /** Monotonic generation assigned to this registration (incremented on reload). */
  readonly generation: number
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

/** Tracks active providers and fences stale-generation callbacks across reloads. */
export class ProviderRegistry {
  private readonly active = new Map<ProviderInstanceId, { entry: ActiveProviderEntry; disposeSub: Disposer }>()
  private readonly generations = new Map<ProviderInstanceId, number>()

  constructor(
    private readonly apiVersion: string,
    private readonly repo?: SessionRepository,
  ) {}

  /** Returns the current monotonic generation for `id` (0 if never registered). */
  getGeneration(id: ProviderInstanceId): number {
    return this.generations.get(id) ?? this.repo?.getProviderGeneration(id) ?? 0
  }

  /** Returns the currently active registration entry for `id`, or `undefined` if unloaded. */
  get(id: ProviderInstanceId): ActiveProviderEntry | undefined {
    return this.active.get(id)?.entry
  }

  /** Returns all currently active provider entries. */
  list(): ActiveProviderEntry[] {
    return Array.from(this.active.values(), v => v.entry)
  }

  /** Validates and registers `spec`, returning an idempotent disposer that fences its generation. */
  register(
    spec: ProviderRegistrationV1,
    onEvent: (event: RuntimeEventV1, generation: number) => void,
    onDispose?: (id: ProviderInstanceId, generation: number) => void,
  ): Disposer {
    validateRegistrationSpec(spec, this.apiVersion)
    if (this.active.has(spec.id)) {
      throw conductableError('CONFLICT', `Provider '${spec.id}' is already registered`)
    }

    const generation = this.getGeneration(spec.id) + 1
    this.generations.set(spec.id, generation)
    this.repo?.setProviderGeneration(spec.id, generation)

    let disposed = false
    const entry: ActiveProviderEntry = {
      id: spec.id,
      generation,
      capabilities: [...spec.capabilities],
      implementation: spec.implementation,
      ...(spec.namespace !== undefined ? { namespace: spec.namespace } : {}),
    }

    const disposeSub = spec.implementation.subscribe(event => {
      if (disposed) return
      const current = this.active.get(spec.id)
      if (!current || current.entry.generation !== generation) return
      onEvent(event, generation)
    })

    this.active.set(spec.id, { entry, disposeSub })

    return () => {
      if (disposed) return
      disposed = true
      const current = this.active.get(spec.id)
      if (current && current.entry.generation === generation) {
        this.active.delete(spec.id)
      }
      disposeSub()
      onDispose?.(spec.id, generation)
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
