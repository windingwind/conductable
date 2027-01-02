/**
 * Idempotency-history keys shared by every command ledger (ADR-0007 §7, directive §4).
 * History is keyed by identity namespace + requestId; the payload digest decides replay vs CONFLICT.
 * Only the key semantics are shared; each service keeps its own ledger and transaction.
 */
import { conductableError, type ConductableErrorV1 } from './errors.js'
import { payloadDigest, type PayloadDigest } from './digest.js'
import type { IdentityNamespace, RequestId } from './primitives.js'
import type { JsonValue } from './validation.js'

/** Lookup key of one command in a ledger; `namespace` comes from the authenticated client, never the payload. */
export interface LedgerKeyV1 {
  /** Identity namespace of the authenticated caller (ADR-0007 §7 step 2). */
  readonly namespace: IdentityNamespace
  /** Caller-supplied idempotency key. */
  readonly requestId: RequestId
  /** Digest of the canonical command payload (`commandPayloadDigest`). */
  readonly payloadDigest: PayloadDigest
}

/** How an incoming command relates to a stored ledger entry. */
export type LedgerMatch = 'unrelated' | 'replay' | 'conflict'

/**
 * Computes the payload digest of a command: canonical JSON of `{ command, input }` with
 * `input.requestId` removed, so the idempotency key itself never changes the digest.
 * Accepts any command DTO; rejects with `RangeError` when the input is not a JSON value.
 */
export function commandPayloadDigest<T extends { readonly requestId: string }>(command: string, input: T): Promise<PayloadDigest> {
  const { requestId: _requestId, ...payload } = input
  // Command DTO interfaces carry no index signature; canonicalJson re-validates the value at runtime.
  return payloadDigest({ command, input: payload as JsonValue })
}

/**
 * Classifies `incoming` against `stored`: a different namespace or requestId is `unrelated`
 * (never visible to the caller), the same key and digest is a `replay`, a different digest is a `conflict`.
 */
export function matchLedgerKey(stored: LedgerKeyV1, incoming: LedgerKeyV1): LedgerMatch {
  if (stored.namespace !== incoming.namespace || stored.requestId !== incoming.requestId) return 'unrelated'
  return stored.payloadDigest === incoming.payloadDigest ? 'replay' : 'conflict'
}

/** Builds the `CONFLICT` error for a reused requestId with a different payload; echoes no payload data. */
export function ledgerConflictError(requestId: RequestId): ConductableErrorV1 {
  return conductableError('CONFLICT', 'requestId was already used with a different payload', { requestId })
}
