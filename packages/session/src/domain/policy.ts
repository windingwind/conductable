/**
 * Session ownership enforcement (spec p.24).
 * Caller identity and authorization moved to `AccessPrincipalV1` / `AuthorityAdapterV1` in
 * `@conductable/api-v1/access` (ADR-0007 §9); this module enforces managed/adopted/observed rules.
 */
import { conductableError, type ConductableErrorV1 } from '@conductable/api-v1/common'
import type { RuntimeCommandKind, SessionOwnership } from '@conductable/api-v1/session'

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
