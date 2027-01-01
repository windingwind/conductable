/**
 * R08 session-side startup/restart order coordinator (spec p.32):
 * `identity` -> `providers` -> `reconcile` -> `outbox`.
 * Guarantees outbox/restored-command side effects never run before identity/grants, provider
 * registration/fencing, and native snapshot + pending-request reconciliation complete, and re-checks
 * expiry, revocation, binding epoch, and `in-doubt` status immediately before any recovery side effect.
 */
import type { AccessPrincipalV1, AuthorityRequestV1 } from '@conductable/api-v1/access'
import {
  conductableError,
  fail,
  nowIsoTimestamp,
  ok,
  type ConductableErrorV1,
  type IsoTimestamp,
  type RequestId,
  type ResultV1,
} from '@conductable/api-v1/common'
import type { ProviderInstanceId, SessionId } from '@conductable/api-v1/session'
import type { SessionProjectionState } from './reducer.js'
import type { CommandLedger } from './ledger.js'
import type { ProviderRegistry } from './registry.js'

/** Normative R08 startup/restart phases on the session side (spec p.32). */
export const SESSION_STARTUP_PHASES = ['identity', 'providers', 'reconcile', 'outbox'] as const

/** Union of session-side startup phases. */
export type SessionStartupPhase = (typeof SESSION_STARTUP_PHASES)[number]

/** Hooks executed in strict R08 order by `runSessionStartup`. */
export interface SessionStartupHooks {
  /** Phase 1: load owner secret, restore identity/grants, and attach authority/ingresses. */
  readonly restoreIdentity: () => Promise<void> | void
  /** Phase 2: register providers and fence stale generations/pending requests. */
  readonly registerProviders: () => Promise<void> | void
  /** Phase 3: restore persisted ownership and reconcile native snapshots + pending requests. */
  readonly reconcileSnapshots: () => Promise<void> | void
  /** Phase 4: drain restored outbox work only after phases 1-3 succeed. */
  readonly drainOutbox: () => Promise<void> | void
}

/** Snapshot of completed startup phases and ordered execution trace. */
export interface SessionStartupReport {
  /** Phases that completed successfully in order. */
  readonly completed: readonly SessionStartupPhase[]
  /** Phase that failed, if startup aborted early. */
  readonly failedPhase?: SessionStartupPhase
  /** Structured error if startup aborted early. */
  readonly error?: ConductableErrorV1
}

/**
 * Tracks and enforces the strict R08 session startup order (`identity -> providers -> reconcile -> outbox`).
 * Attempting to advance a phase before its predecessor completes throws a `CONFLICT` `ConductableErrorV1`.
 */
export class SessionStartupGate {
  private completedCount = 0

  /** Returns the phases completed so far, in strict order. */
  completedPhases(): readonly SessionStartupPhase[] {
    return SESSION_STARTUP_PHASES.slice(0, this.completedCount)
  }

  /** Returns true iff `phase` has already completed. */
  isCompleted(phase: SessionStartupPhase): boolean {
    const idx = SESSION_STARTUP_PHASES.indexOf(phase)
    return idx >= 0 && idx < this.completedCount
  }

  /**
   * Asserts that all prerequisites of `phase` have completed before executing `phase`.
   * Throws `CONFLICT` if invoked out of order or if `phase` already completed.
   */
  assertReadyFor(phase: SessionStartupPhase): void {
    const idx = SESSION_STARTUP_PHASES.indexOf(phase)
    if (idx !== this.completedCount) {
      const expected = SESSION_STARTUP_PHASES[this.completedCount] ?? 'done'
      throw conductableError(
        'CONFLICT',
        `R08 startup order violation: cannot run '${phase}' before '${expected}' completes`,
      )
    }
  }

  /** Marks `phase` as completed after verifying strict ordering. */
  markCompleted(phase: SessionStartupPhase): void {
    this.assertReadyFor(phase)
    this.completedCount += 1
  }
}

/**
 * Executes the four R08 session-side startup phases strictly in order:
 * `identity` -> `providers` -> `reconcile` -> `outbox`.
 * If any phase fails, later phases (including `outbox`) are never invoked.
 */
export async function runSessionStartup(
  hooks: SessionStartupHooks,
  gate: SessionStartupGate = new SessionStartupGate(),
): Promise<SessionStartupReport> {
  const steps: ReadonlyArray<readonly [SessionStartupPhase, () => Promise<void> | void]> = [
    ['identity', hooks.restoreIdentity],
    ['providers', hooks.registerProviders],
    ['reconcile', hooks.reconcileSnapshots],
    ['outbox', hooks.drainOutbox],
  ]

  for (const [phase, run] of steps) {
    gate.assertReadyFor(phase)
    try {
      await run()
    } catch (err) {
      const error =
        err && typeof err === 'object' && 'code' in err && 'message' in err
          ? (err as ConductableErrorV1)
          : conductableError('UNAVAILABLE', `Startup phase '${phase}' failed`)
      return { completed: gate.completedPhases(), failedPhase: phase, error }
    }
    gate.markCompleted(phase)
  }

  return { completed: gate.completedPhases() }
}

/** Restored or queued command candidate evaluated before any side effect during recovery. */
export interface RecoverySideEffectCheckInput {
  /** Principal on whose behalf the restored command would act. */
  readonly principal: AccessPrincipalV1
  /** Authorization request to re-evaluate against live authority/grants. */
  readonly authorityRequest: AuthorityRequestV1
  /** Command idempotency key to check for recovered `in-doubt` status. */
  readonly requestId: RequestId
  /** Optional wall-clock expiry deadline for the restored command or pending request. */
  readonly expiresAt?: IsoTimestamp
  /** Optional target session that must be confirmed in the current provider epoch. */
  readonly sessionId?: SessionId
  /** Optional target provider that must be active and reconciled. */
  readonly providerInstanceId?: ProviderInstanceId
}

/** Live runtime dependencies required to validate a recovery side effect. */
export interface RecoveryGuardContext {
  /** Startup gate ensuring `reconcile` completed before any outbox side effect. */
  readonly gate: SessionStartupGate
  /** Session command ledger for checking recovered `in-doubt` entries. */
  readonly ledger: CommandLedger
  /** Provider registry for verifying active provider epoch. */
  readonly registry: ProviderRegistry
  /** Returns the latest reconciled session projection state. */
  readonly getState: () => SessionProjectionState
  /** Returns true iff `providerId` is active and reconciled in its current epoch. */
  readonly isProviderReconciled: (providerId: ProviderInstanceId) => boolean
  /** Wall-clock timestamp source; defaults to `nowIsoTimestamp`. */
  readonly clock?: () => IsoTimestamp
}

/**
 * Re-checks R08 recovery invariants immediately before any side effect of a restored or `in-doubt`
 * command (spec p.32):
 * 1. `reconcile` phase has completed (outbox never runs early).
 * 2. Principal binding is not revoked and its binding epoch is still active (`principal.check()`).
 * 3. Command has not expired (`expiresAt` vs `clock()`).
 * 4. Existing ledger entry is not `in-doubt` (never blindly retry uncertain external effects).
 * 5. Live authorization succeeds (`principal.authorize(...)`).
 * 6. Target provider/session (when specified) is reconciled and confirmed in the current epoch.
 */
export async function checkRecoverySideEffect(
  ctx: RecoveryGuardContext,
  input: RecoverySideEffectCheckInput,
): Promise<ResultV1<void>> {
  if (!ctx.gate.isCompleted('reconcile')) {
    return fail(conductableError('CONFLICT', 'Cannot execute recovery side effect before reconcile phase completes'))
  }

  // 1. Revocation & binding epoch check (fail closed).
  const active = input.principal.check()
  if (!active.ok) return active

  // 2. Expiry check via injected clock.
  const now = (ctx.clock ?? nowIsoTimestamp)()
  if (input.expiresAt !== undefined && Date.parse(input.expiresAt) <= Date.parse(now)) {
    return fail(conductableError('EXPIRED', 'Restored command or request has expired'))
  }

  // 3. Never blindly retry an IN_DOUBT ledger record (spec p.32).
  const existing = ctx.ledger.getRecord(input.principal.namespace, input.requestId)
  if (existing?.state === 'in-doubt') {
    return fail(conductableError('IN_DOUBT', 'Command is in-doubt after restart; reconcile via snapshot before retrying'))
  }

  // 4. Re-authorize against live restored grants/authority, then re-verify binding synchronously.
  const authorized = await input.principal.authorize(input.authorityRequest)
  if (!authorized.ok) return authorized
  const stillActive = input.principal.check()
  if (!stillActive.ok) return stillActive

  // 5. Verify provider & session confirmation in current reconciled epoch.
  if (input.providerInstanceId !== undefined) {
    const provider = ctx.registry.get(input.providerInstanceId)
    if (!provider || !ctx.isProviderReconciled(input.providerInstanceId)) {
      return fail(conductableError('UNAVAILABLE', `Provider '${input.providerInstanceId}' is not reconciled`))
    }
    if (input.sessionId !== undefined && ctx.getState().confirmedEpochs.get(input.sessionId) !== provider.epoch) {
      return fail(conductableError('UNAVAILABLE', `Session '${input.sessionId}' is not confirmed in current epoch`))
    }
  }

  return ok(undefined)
}
