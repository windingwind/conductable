/**
 * Fault-injection harness for the R08 crash matrix (`tests/e2e/runtime/crash-matrix/`).
 *
 * Wraps real `SessionRepository`, `EndpointTransportV1`, and fake `RuntimeProviderV1`
 * boundaries to inject deterministic host crashes before/after durable commits, around
 * external messaging delivery, and around native approval answers, then restarts over the
 * exact same persisted storage (`artifacts/tmp/` + `SessionRepository`).
 */
import type { IdentityNamespace, RequestId } from '../../../../packages/api-v1/src/common/index.js'
import type {
  ProviderInstanceId,
  SessionId,
  SessionObservation,
} from '../../../../packages/api-v1/src/session/index.js'
import {
  InMemorySessionRepository,
  type LedgerRecord,
  type SessionRepository,
} from '../../../../packages/session/src/infra/repository.js'

/** Sentinel error thrown by fault injectors to simulate an abrupt host crash. */
export class SimulatedCrashError extends Error {
  constructor(readonly crashPoint: string) {
    super(`Simulated host crash at '${crashPoint}'`)
    this.name = 'SimulatedCrashError'
  }
}

/** Predicate matching a ledger write at which the fault-injecting repository should crash. */
export type LedgerCrashTrigger = (record: LedgerRecord) => boolean

/**
 * Delegating `SessionRepository` that persists to an inner `InMemorySessionRepository` and
 * optionally aborts (throws `SimulatedCrashError`) immediately BEFORE writing a matching
 * ledger state transition — simulating a crash after the prior durable write succeeded.
 */
export class FaultInjectingSessionRepository implements SessionRepository {
  private readonly inner: InMemorySessionRepository
  private crashTrigger: LedgerCrashTrigger | undefined
  private crashPointLabel = 'ledger-write'

  constructor(inner = new InMemorySessionRepository()) {
    this.inner = inner
  }

  /** Arm a one-shot crash immediately before `putLedger` persists a record matching `trigger`. */
  armCrashBeforeWrite(label: string, trigger: LedgerCrashTrigger): void {
    this.crashPointLabel = label
    this.crashTrigger = trigger
  }

  /** Disarm any pending crash trigger (used before restarting the host cleanly). */
  disarm(): void {
    this.crashTrigger = undefined
  }

  getSession(sessionId: SessionId): SessionObservation | undefined {
    return this.inner.getSession(sessionId)
  }

  listSessions(): SessionObservation[] {
    return this.inner.listSessions()
  }

  putSession(observation: SessionObservation): void {
    this.inner.putSession(observation)
  }

  deleteSession(sessionId: SessionId): void {
    this.inner.deleteSession(sessionId)
  }

  getLedger(namespace: IdentityNamespace, requestId: RequestId): LedgerRecord | undefined {
    return this.inner.getLedger(namespace, requestId)
  }

  listLedger(): LedgerRecord[] {
    return this.inner.listLedger()
  }

  putLedger(record: LedgerRecord): void {
    if (this.crashTrigger?.(record)) {
      const label = this.crashPointLabel
      this.crashTrigger = undefined
      throw new SimulatedCrashError(label)
    }
    this.inner.putLedger(record)
  }

  getProviderGeneration(providerId: ProviderInstanceId): number {
    return this.inner.getProviderGeneration(providerId)
  }

  setProviderGeneration(providerId: ProviderInstanceId, generation: number): void {
    this.inner.setProviderGeneration(providerId, generation)
  }
}

import {
  composeM2Stack,
  type ComposedM2Stack,
} from '../../support/compose.js'

/** Deferred promise helper for pausing an in-flight provider call at a deterministic crash point. */
export interface Deferred<T = void> {
  readonly promise: Promise<T>
  readonly resolve: (value: T | PromiseLike<T>) => void
}

/** Create a typed `Deferred<T>` for deterministic crash synchronization. */
export function makeDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>(r => {
    resolve = r
  })
  return { promise, resolve }
}

/**
 * Snapshot `source` into an independent `InMemorySessionRepository` at the exact fault boundary
 * so subsequent disposal of the crashed stack cannot mutate the recovered storage state.
 */
export function snapshotCrashRepository(
  source: SessionRepository,
  providerIds: readonly ProviderInstanceId[],
): InMemorySessionRepository {
  const snapshot = new InMemorySessionRepository()
  for (const session of source.listSessions()) {
    snapshot.putSession(structuredClone(session))
  }
  for (const ledger of source.listLedger()) {
    snapshot.putLedger(structuredClone(ledger))
  }
  for (const pid of providerIds) {
    const gen = source.getProviderGeneration(pid)
    if (gen > 0) snapshot.setProviderGeneration(pid, gen)
  }
  return snapshot
}

/**
 * Simulate an abrupt host crash at the current boundary: freeze a repository snapshot first,
 * tear down the old stack (keeping `dataDir`), and boot a fresh stack from that snapshot.
 */
export async function restartFromCrashSnapshot(
  crashed: ComposedM2Stack,
  providerIds: readonly ProviderInstanceId[],
): Promise<ComposedM2Stack> {
  const snapshot = snapshotCrashRepository(crashed.sessionRepo, providerIds)
  await crashed.dispose({ removeDataDir: false })
  return composeM2Stack({
    dataDir: crashed.dataDir,
    clock: crashed.clock,
    sessionRepository: snapshot,
  })
}
