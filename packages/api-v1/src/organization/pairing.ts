/**
 * Owner-issued one-time channel pairing contracts for `@conductable/api-v1/organization`
 * (owner decision D325; ADR-0013 Open Question 3).
 *
 * Plaintext pairing codes are returned ONLY on initial issuance (`replayed === false`) and MUST
 * never be stored at rest, persisted in idempotency receipts, or emitted in audit entries, events,
 * logs, or error messages. Redemption accepts only a platform-verified `ChannelIdentityCredentialV1`
 * whose `EndpointRef` is derived from a registered `pairingIngress` verifier, never caller-supplied.
 *
 * Browser-safe: zero Node imports.
 */
import type { ChannelIdentityCredentialV1 } from '../access/credentials.js'
import type { IsoTimestamp, RequestId } from '../common/index.js'
import type { ChannelEndpointPlatform } from './endpoint-ref.js'
import type { BindingId, EndpointRef, ParticipantId } from './types.js'

/** Stable identifier of an issued one-time channel pairing code. */
export type PairingCodeId = string

/** Maximum allowed time-to-live for an owner-issued pairing code (15 minutes). */
export const MAX_PAIRING_CODE_TTL_MS = 15 * 60 * 1000

/** Returns `true` when `ttlMs` is a positive safe integer within `MAX_PAIRING_CODE_TTL_MS`. */
export function isValidPairingCodeTtlMs(ttlMs: number): boolean {
  return Number.isSafeInteger(ttlMs) && ttlMs > 0 && ttlMs <= MAX_PAIRING_CODE_TTL_MS
}

/** Input of `issuePairingCode`: issues a single-use, expiring code scoped to one participant and channel. */
export interface IssuePairingCodeInputV1 {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** Participant that will be bound when the pairing code is redeemed. */
  readonly participantId: ParticipantId
  /** Channel platform the code is valid on (`telegram`, `discord`, or `feishu`). */
  readonly channel: ChannelEndpointPlatform
  /** Time-to-live in milliseconds (`1 <= ttlMs <= MAX_PAIRING_CODE_TTL_MS`); defaults to `MAX_PAIRING_CODE_TTL_MS`. */
  readonly ttlMs?: number
  /** Marks the resulting binding as the participant's primary endpoint when redeemed. */
  readonly primary?: boolean
}

/**
 * Receipt of `issuePairingCode`.
 *
 * Plaintext `code` is present ONLY on initial issuance (`replayed === false`) and MUST be omitted
 * on idempotent replay (`replayed === true`) so plaintext codes are never persisted at rest.
 */
export interface IssuePairingCodeReceiptV1 {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** Stable id of the issued pairing code (safe to log and pass to `revokePairingCode`). */
  readonly pairingCodeId: PairingCodeId
  /**
   * High-entropy single-use plaintext code.
   * Present ONLY when `replayed === false`; MUST be `undefined` when `replayed === true`.
   */
  readonly code?: string
  /** Target participant the code is scoped to. */
  readonly participantId: ParticipantId
  /** Channel platform the code is scoped to. */
  readonly channel: ChannelEndpointPlatform
  /** ISO-8601 expiration timestamp. */
  readonly expiresAt: IsoTimestamp
  /** True when an identical earlier request answered this call (`code` is omitted). */
  readonly replayed: boolean
}

/** Input of `revokePairingCode`: revokes an unredeemed pairing code before expiry. */
export interface RevokePairingCodeInputV1 {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** Pairing code id to revoke. */
  readonly pairingCodeId: PairingCodeId
}

/** Receipt of `revokePairingCode`. */
export interface RevokePairingCodeReceiptV1 {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** Pairing code id. */
  readonly pairingCodeId: PairingCodeId
  /** False when the code was already revoked, redeemed, expired, or unknown. */
  readonly revoked: boolean
  /** True when an identical earlier request answered this call. */
  readonly replayed: boolean
}

/**
 * Input of `OrganizationRegistryV1.redeemPairingCode`.
 *
 * Redeems an owner-issued one-time pairing code using a platform-verified `channelIdentity`
 * credential. The bound `EndpointRef` is derived exclusively from the registered `pairingIngress`
 * verifier, never from caller-supplied fields.
 */
export interface RedeemPairingCodeInputV1 {
  /** Single-use plaintext pairing code submitted by the human in a DM. */
  readonly code: string
  /** Platform-verified channel identity credential minted by the channel adapter ingress. */
  readonly credential: ChannelIdentityCredentialV1
}

/** Receipt of `OrganizationRegistryV1.redeemPairingCode`. */
export interface RedeemPairingCodeReceiptV1 {
  /** Id of the resulting active binding. */
  readonly bindingId: BindingId
  /** Participant bound to the verified channel endpoint. */
  readonly participantId: ParticipantId
  /** Canonical channel `EndpointRef` verified by the channel ingress. */
  readonly endpointRef: EndpointRef
  /** Epoch of the active binding. */
  readonly epoch: number
}
