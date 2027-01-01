/**
 * Memory-only ephemeral credential store for `@conductable/agent-tools` (ADR-0006 §5–6).
 *
 * Never persists bearer tokens to SQLite or logs; maintains strict one-credential-per-binding
 * isolation, pending -> active one-shot promotion on `confirm`, and per-binding invalidation.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import type { VerifiedEndpointV1 } from '@conductable/api-v1/access'
import type { IdentityNamespace } from '@conductable/api-v1/common'
import type { BindingId, EndpointRef, ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import type { CapabilityProfileRef, ToolAttachmentRef, ToolsetRef } from '@conductable/api-v1/session'

/** Pending attachment issued before `provider.create` returns a `SessionRef`. */
export interface PendingAttachmentRecord {
  readonly attachmentRef: ToolAttachmentRef
  readonly participantId: ParticipantId
  readonly scopeId: ScopeId
  readonly requester: IdentityNamespace
  readonly toolsetRef: ToolsetRef
  readonly capabilityProfileRef: CapabilityProfileRef
  readonly token: string
  status: 'pending' | 'confirming' | 'confirmed' | 'released'
}

/** Active in-memory credential bound to one confirmed organization endpoint binding. */
export interface ActiveCredentialRecord {
  readonly token: string
  readonly bindingId: BindingId
  readonly participantId: ParticipantId
  readonly endpointRef: EndpointRef
  readonly epoch: number
  status: 'active' | 'revoked'
}

/** Memory-only store for pending attachment refs and active bearer credentials. */
export class EphemeralCredentialStore {
  private readonly pendingByRef = new Map<ToolAttachmentRef, PendingAttachmentRecord>()
  private readonly credentialsByToken = new Map<string, ActiveCredentialRecord>()
  private readonly tokensByBindingId = new Map<BindingId, Set<string>>()
  private readonly activeByBindingEpoch = new Map<string, ActiveCredentialRecord>()

  /** Mint a cryptographically random 256-bit opaque bearer token. */
  mintToken(): string {
    return randomBytes(32).toString('hex')
  }

  /** Create a pending attachment record (its token is unusable until confirmed). */
  createPending(params: {
    readonly participantId: ParticipantId
    readonly scopeId: ScopeId
    readonly requester: IdentityNamespace
    readonly toolsetRef: ToolsetRef
    readonly capabilityProfileRef: CapabilityProfileRef
  }): PendingAttachmentRecord {
    const attachmentRef = `att_${randomUUID()}` as ToolAttachmentRef
    const record: PendingAttachmentRecord = {
      attachmentRef,
      participantId: params.participantId,
      scopeId: params.scopeId,
      requester: params.requester,
      toolsetRef: params.toolsetRef,
      capabilityProfileRef: params.capabilityProfileRef,
      token: this.mintToken(),
      status: 'pending',
    }
    this.pendingByRef.set(attachmentRef, record)
    return record
  }

  /** Look up a pending attachment record by ref. */
  getPending(attachmentRef: ToolAttachmentRef): PendingAttachmentRecord | undefined {
    return this.pendingByRef.get(attachmentRef)
  }

  /** Release a pending attachment ref idempotently so its token can never activate. */
  releasePending(attachmentRef: ToolAttachmentRef): void {
    const rec = this.pendingByRef.get(attachmentRef)
    if (rec && (rec.status === 'pending' || rec.status === 'confirming')) rec.status = 'released'
  }

  /** Activate a credential for a confirmed `(bindingId, participantId, endpointRef, epoch)`. */
  activateToken(params: {
    readonly token: string
    readonly bindingId: BindingId
    readonly participantId: ParticipantId
    readonly endpointRef: EndpointRef
    readonly epoch: number
  }): ActiveCredentialRecord {
    const key = `${params.bindingId}:${params.epoch}`
    const rec: ActiveCredentialRecord = {
      token: params.token,
      bindingId: params.bindingId,
      participantId: params.participantId,
      endpointRef: params.endpointRef,
      epoch: params.epoch,
      status: 'active',
    }
    this.credentialsByToken.set(params.token, rec)
    this.activeByBindingEpoch.set(key, rec)
    let set = this.tokensByBindingId.get(params.bindingId)
    if (!set) {
      set = new Set()
      this.tokensByBindingId.set(params.bindingId, set)
    }
    set.add(params.token)
    return rec
  }

  /**
   * Return the existing active credential for `(bindingId, epoch)` if one already exists,
   * otherwise mint and activate a single credential for that binding+epoch (no token pile-up).
   */
  getOrMintForBinding(params: {
    readonly bindingId: BindingId
    readonly participantId: ParticipantId
    readonly endpointRef: EndpointRef
    readonly epoch: number
  }): ActiveCredentialRecord {
    const key = `${params.bindingId}:${params.epoch}`
    const existing = this.activeByBindingEpoch.get(key)
    if (existing && existing.status === 'active') return existing
    return this.activateToken({ ...params, token: this.mintToken() })
  }

  /** Return the count of currently active in-memory credentials (for leak/pile-up verification). */
  activeTokenCount(): number {
    return this.credentialsByToken.size
  }

  /** Verify a presented bearer token; returns `undefined` for unknown, pending, or revoked tokens. */
  verifyActiveToken(token: string): VerifiedEndpointV1 | undefined {
    const rec = this.credentialsByToken.get(token)
    if (!rec || rec.status !== 'active') return undefined
    return { endpointRef: rec.endpointRef, epoch: rec.epoch }
  }

  /** Invalidate all credentials tied to `bindingId` (triggered by `onBindingInvalidated`). */
  invalidateBinding(bindingId: BindingId): void {
    const tokens = this.tokensByBindingId.get(bindingId)
    if (!tokens) return
    this.tokensByBindingId.delete(bindingId)
    for (const tok of tokens) {
      const rec = this.credentialsByToken.get(tok)
      if (rec) {
        rec.status = 'revoked'
        this.activeByBindingEpoch.delete(`${rec.bindingId}:${rec.epoch}`)
      }
      this.credentialsByToken.delete(tok)
    }
  }
}
