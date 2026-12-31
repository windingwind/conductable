/**
 * Ownership enforcement and standalone/organization authorization policy for `@conductable/session`.
 * Standalone installs use an explicit owner-only policy; when an organization authority adapter is
 * attached it governs non-owner operations, and if it disappears the policy fails closed (spec p.24).
 */
import { conductableError, type ConductableErrorV1, type Disposer } from '@conductable/api-v1/common'
import type { RuntimeCommandKind, SessionId, SessionOwnership } from '@conductable/api-v1/session'

/** Host-bound caller identity; never populated from untrusted LLM-supplied fields. */
export interface CallerIdentity {
  /** Stable identifier of the invoking principal. */
  readonly callerId: string
  /** True only for the host owner principal. */
  readonly isOwner: boolean
}

/** Named session operations subject to authorization checks. */
export type SessionOperation = 'list' | 'get' | 'history' | 'capabilities' | 'commandStatus' | 'create' | RuntimeCommandKind

/** Decision returned by an organization authority adapter. */
export type AuthorityDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason?: string }

/** Pluggable authorization adapter provided by `@conductable/organization` when installed. */
export interface AuthorityAdapter {
  /** Evaluates whether `caller` may perform `operation` on optional `sessionId`. */
  authorize(caller: CallerIdentity, operation: SessionOperation, sessionId?: SessionId): AuthorityDecision
}

/** Result of evaluating authorization at the session service boundary. */
export type PolicyOutcome =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly error: ConductableErrorV1 }

/** Default host-owner caller identity used by local standalone calls. */
export const OWNER_CALLER: CallerIdentity = { callerId: 'owner', isOwner: true }

/** Manages standalone owner-only mode vs. an attached organization authority adapter. */
export class SessionPolicyController {
  private adapter: AuthorityAdapter | null = null

  /** Attaches an organization authority adapter; returns an idempotent disposer that fails closed. */
  attachAuthorityAdapter(adapter: AuthorityAdapter): Disposer {
    this.adapter = adapter
    let detached = false
    return () => {
      if (detached) return
      detached = true
      if (this.adapter === adapter) this.adapter = null
    }
  }

  /** Evaluates whether `caller` is permitted to execute `operation` on optional `sessionId`. */
  evaluate(caller: CallerIdentity, operation: SessionOperation, sessionId?: SessionId): PolicyOutcome {
    if (this.adapter) {
      const decision = this.adapter.authorize(caller, operation, sessionId)
      if (decision.allowed) return { allowed: true }
      return {
        allowed: false,
        error: conductableError('FORBIDDEN', decision.reason ?? `Caller denied for operation '${operation}'`),
      }
    }
    if (caller.isOwner) return { allowed: true }
    return {
      allowed: false,
      error: conductableError('FORBIDDEN', `Non-owner caller denied for operation '${operation}' (owner-only policy)`),
    }
  }
}

/** Evaluates `operation` for `caller` against `controller`. */
export function authorizeSessionOperation(
  controller: SessionPolicyController,
  caller: CallerIdentity,
  operation: SessionOperation,
  sessionId?: SessionId,
): PolicyOutcome {
  return controller.evaluate(caller, operation, sessionId)
}

/** Enforces managed/adopted/observed ownership rules before dispatching a command (spec p.24). */
export function checkOwnershipForCommand(
  ownership: SessionOwnership,
  commandKind: RuntimeCommandKind,
  options?: { readonly adopt?: boolean },
): ConductableErrorV1 | null {
  if (ownership === 'observed') {
    if (commandKind === 'resume' && options?.adopt === true) return null
    return conductableError('FORBIDDEN', `Observed session is read-only; '${commandKind}' is not permitted`)
  }
  if (ownership === 'adopted' && commandKind === 'resume' && options?.adopt === true) {
    return conductableError('CONFLICT', 'Session is already adopted by an active writer')
  }
  return null
}
