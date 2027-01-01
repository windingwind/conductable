/**
 * Single-use, short-lived, memory-only `channelIdentity` assertion store and `IngressVerifierV1`
 * for `@conductable/channel-discord` (ADR-0007 §3, ADR-0013 §4).
 *
 * Scoped strictly to canonical `discord:<appId>:<verifiedUserId>` endpointRefs matching this
 * adapter's `appId` so this ingress can never vouch for foreign endpoints.
 */
import { randomBytes } from 'node:crypto'
import type {
  IngressCredentialV1,
  IngressId,
  IngressVerifierV1,
  VerifiedEndpointV1,
} from '@conductable/api-v1/access'
import { conductableError } from '@conductable/api-v1/common'
import type { EndpointRef } from '@conductable/api-v1/organization'
import { parseDiscordEndpointRef } from './endpoint-ref.js'

interface PendingAssertion {
  readonly endpointRef: EndpointRef
  readonly expiresAt: number
}

const DEFAULT_ASSERTION_TTL_MS = 10_000

/** Options for `DiscordAssertionStore`. */
export interface DiscordAssertionStoreOptions {
  readonly appId: string
  readonly clock?: () => number
  readonly ttlMs?: number
}

/** Memory-only single-use assertion store backing `IngressVerifierV1`. */
export class DiscordAssertionStore {
  private readonly entries = new Map<string, PendingAssertion>()
  private readonly appId: string
  private readonly clock: () => number
  private readonly ttlMs: number
  private disposed = false

  constructor(options: DiscordAssertionStoreOptions) {
    this.appId = options.appId
    this.clock = options.clock ?? (() => Date.now())
    this.ttlMs = options.ttlMs ?? DEFAULT_ASSERTION_TTL_MS
  }

  /** Mint a single-use opaque assertion for a canonical `discord:<appId>:<userId>` endpointRef. */
  mint(endpointRef: EndpointRef): string {
    if (this.disposed) {
      throw conductableError('UNAVAILABLE', 'DiscordAssertionStore is disposed')
    }
    const parsed = parseDiscordEndpointRef(endpointRef)
    if (!parsed || parsed.appId !== this.appId) {
      throw conductableError('INVALID', 'DiscordAssertionStore only accepts canonical endpointRefs for its appId')
    }
    this.pruneExpired()
    const assertion = randomBytes(24).toString('base64url')
    this.entries.set(assertion, { endpointRef, expiresAt: this.clock() + this.ttlMs })
    return assertion
  }

  /** Consume and verify an assertion once; returns `undefined` if unknown, foreign, consumed, or expired. */
  consume(assertion: string): VerifiedEndpointV1 | undefined {
    if (this.disposed) return undefined
    const entry = this.entries.get(assertion)
    if (!entry) return undefined
    this.entries.delete(assertion)
    if (this.clock() > entry.expiresAt) return undefined
    const parsed = parseDiscordEndpointRef(entry.endpointRef)
    if (!parsed || parsed.appId !== this.appId) return undefined
    return { endpointRef: entry.endpointRef }
  }

  /** Create the `IngressVerifierV1` bound to this assertion store. */
  createVerifier(ingressId: IngressId): IngressVerifierV1 {
    return {
      id: ingressId,
      accepts: ['channelIdentity'],
      verify: async (credential: IngressCredentialV1): Promise<VerifiedEndpointV1 | undefined> => {
        if (credential.kind !== 'channelIdentity') return undefined
        if (credential.ingressId !== ingressId) return undefined
        return this.consume(credential.assertion)
      },
    }
  }

  /** Clear all pending assertions on plugin disposal. */
  dispose(): void {
    this.disposed = true
    this.entries.clear()
  }

  private pruneExpired(): void {
    const now = this.clock()
    for (const [key, entry] of this.entries) {
      if (now > entry.expiresAt) this.entries.delete(key)
    }
  }
}
