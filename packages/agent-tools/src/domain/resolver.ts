/**
 * `ToolAttachmentResolverV1` implementation for `@conductable/agent-tools` (ADR-0006 §2–6).
 *
 * Issues `ToolAttachmentRef`s only after `authorize({ action: 'session.attachTools' })`,
 * binds refs to the requester's `IdentityNamespace`, holds credentials pending until
 * one-shot `confirm(ref, sessionRef, requester)`, creates the execution endpoint binding
 * as the controlling ingress, and remints fresh ephemeral credentials on post-restart resume.
 */
import type { AccessPrincipalV1, AuthorityAdapterV1 } from '@conductable/api-v1/access'
import {
  conductableError,
  fail,
  ok,
  toConductableError,
  type IdentityNamespace,
  type ResultV1,
} from '@conductable/api-v1/common'
import type { BindingId, EndpointRef, ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import {
  createResolvedToolAttachment,
  type CapabilityProfileRef,
  type ResolvedToolAttachmentV1,
  type SessionRef,
  type SessionToolBindingV1,
  type ToolAttachmentLookupV1,
  type ToolAttachmentRef,
  type ToolAttachmentResolverV1,
  type ToolsetRef,
} from '@conductable/api-v1/session'
import type { EphemeralCredentialStore } from './credential-store.js'

/** Default logical toolset & capability profile refs for the minimal M2 collaboration tools. */
export const DEFAULT_TOOLSET_REF = 'conductable.messaging.v1' as ToolsetRef
export const DEFAULT_CAPABILITY_PROFILE_REF = 'conductable.participant.standard' as CapabilityProfileRef

/** Callback executed by `confirm` as the controlling ingress to bind the execution endpoint in organization. */
export type BindExecutionEndpointFn = (params: {
  readonly participantId: ParticipantId
  readonly endpointRef: EndpointRef
}) => Promise<ResultV1<{ readonly bindingId: BindingId; readonly epoch: number }>>

/** Options for constructing the `ToolAttachmentResolverV1` + attachment issuer. */
export interface AttachmentResolverOptions {
  readonly store: EphemeralCredentialStore
  readonly getAuthority: () => AuthorityAdapterV1 | undefined
  readonly getBrokerUrl: () => string
  readonly bridgeCommand: string
  readonly bridgeArgs: readonly string[]
  readonly bindExecutionEndpoint: BindExecutionEndpointFn
}

/** Deterministic `EndpointRef` encoding for a session (`<providerInstanceId>:<nativeId>`). */
export function endpointRefForSession(sessionRef: SessionRef): EndpointRef {
  return `${sessionRef.providerInstanceId}:${sessionRef.nativeId}`
}

/** Agent-tools attachment controller combining the session resolver and private ref issuer. */
export interface AttachmentController {
  readonly resolver: ToolAttachmentResolverV1
  /** Issue a `ToolAttachmentRef` bound to `principal.namespace` after `session.attachTools` authorization. */
  issueAttachmentRef(
    principal: AccessPrincipalV1,
    params: {
      readonly participantId: ParticipantId
      readonly scopeId?: ScopeId
      readonly toolsetRef?: ToolsetRef
      readonly capabilityProfileRef?: CapabilityProfileRef
    },
  ): Promise<ResultV1<ToolAttachmentRef>>
}

/** Create the ADR-0006 `ToolAttachmentResolverV1` and requester-bound ref issuer. */
export function createAttachmentController(options: AttachmentResolverOptions): AttachmentController {
  const seenSessionEndpoints = new Set<EndpointRef>()

  const buildResolved = (binding: SessionToolBindingV1, token: string): ResolvedToolAttachmentV1 =>
    createResolvedToolAttachment(binding, {
      kind: 'mcp-stdio',
      serverName: 'conductable',
      command: options.bridgeCommand,
      args: options.bridgeArgs,
      env: {
        CONDUCTABLE_BROKER_URL: options.getBrokerUrl(),
        CONDUCTABLE_BINDING_TOKEN: token,
      },
    })

  const resolver: ToolAttachmentResolverV1 = {
    async resolve(lookup: ToolAttachmentLookupV1): Promise<ResolvedToolAttachmentV1 | undefined> {
      if (lookup.kind === 'attachmentRef') {
        const pending = options.store.getPending(lookup.attachmentRef)
        if (!pending || pending.status !== 'pending' || pending.requester !== lookup.requester) {
          throw conductableError('FORBIDDEN', 'unknown, consumed, revoked, or requester-mismatched attachmentRef')
        }
        return buildResolved(
          {
            bindingId: `pending:${pending.attachmentRef}`,
            participantId: pending.participantId,
            toolsetRef: pending.toolsetRef,
            capabilityProfileRef: pending.capabilityProfileRef,
            epoch: 0,
          },
          pending.token,
        )
      }

      const endpointRef = endpointRefForSession(lookup.sessionRef)
      const authority = options.getAuthority()
      if (!authority) {
        if (seenSessionEndpoints.has(endpointRef)) {
          throw conductableError('UNAVAILABLE', 'authority adapter unavailable for attached session')
        }
        return undefined
      }

      const resolved = await authority.resolveBinding({ endpointRef })
      if (!resolved.ok) {
        // ADR-0006 §3: return undefined ONLY when no conductable binding ever existed for this session;
        // revoked or ambiguous bindings fail closed with FORBIDDEN.
        if (seenSessionEndpoints.has(endpointRef)) {
          throw conductableError('FORBIDDEN', 'session endpoint binding is revoked or ambiguous')
        }
        return undefined
      }

      seenSessionEndpoints.add(endpointRef)
      const token = options.store.mintToken()
      options.store.activateToken({
        token,
        bindingId: resolved.value.bindingId,
        participantId: resolved.value.participantId,
        endpointRef,
        epoch: resolved.value.epoch,
      })
      return buildResolved(
        {
          bindingId: resolved.value.bindingId,
          participantId: resolved.value.participantId,
          toolsetRef: DEFAULT_TOOLSET_REF,
          capabilityProfileRef: DEFAULT_CAPABILITY_PROFILE_REF,
          epoch: resolved.value.epoch,
        },
        token,
      )
    },

    async confirm(
      attachmentRef: ToolAttachmentRef,
      sessionRef: SessionRef,
      requester: IdentityNamespace,
    ): Promise<SessionToolBindingV1> {
      const pending = options.store.getPending(attachmentRef)
      if (!pending || pending.requester !== requester || pending.status === 'released') {
        throw conductableError('FORBIDDEN', 'unknown, released, or requester-mismatched attachmentRef')
      }
      if (pending.status === 'confirmed') {
        throw conductableError('CONFLICT', 'attachmentRef has already been confirmed')
      }

      const endpointRef = endpointRefForSession(sessionRef)
      let bound: ResultV1<{ readonly bindingId: BindingId; readonly epoch: number }>
      try {
        bound = await options.bindExecutionEndpoint({ participantId: pending.participantId, endpointRef })
      } catch (err) {
        options.store.releasePending(attachmentRef)
        throw toConductableError(err)
      }
      if (!bound.ok) {
        options.store.releasePending(attachmentRef)
        throw bound.error
      }

      pending.status = 'confirmed'
      seenSessionEndpoints.add(endpointRef)
      options.store.activateToken({
        token: pending.token,
        bindingId: bound.value.bindingId,
        participantId: pending.participantId,
        endpointRef,
        epoch: bound.value.epoch,
      })
      return {
        bindingId: bound.value.bindingId,
        participantId: pending.participantId,
        toolsetRef: pending.toolsetRef,
        capabilityProfileRef: pending.capabilityProfileRef,
        epoch: bound.value.epoch,
      }
    },

    async release(attachmentRef: ToolAttachmentRef): Promise<void> {
      options.store.releasePending(attachmentRef)
    },
  }

  return {
    resolver,
    async issueAttachmentRef(principal, params) {
      const chk = principal.check()
      if (!chk.ok) return chk
      const authority = options.getAuthority()
      if (!authority) {
        return fail(conductableError('UNAVAILABLE', 'organization authority unavailable; cannot issue tool attachment'))
      }
      const auth = await principal.authorize({
        action: 'session.attachTools',
        scopeId: params.scopeId ?? 'personal',
        targetParticipantId: params.participantId,
      })
      if (!auth.ok) return auth
      const pending = options.store.createPending({
        participantId: params.participantId,
        scopeId: params.scopeId ?? 'personal',
        requester: principal.namespace,
        toolsetRef: params.toolsetRef ?? DEFAULT_TOOLSET_REF,
        capabilityProfileRef: params.capabilityProfileRef ?? DEFAULT_CAPABILITY_PROFILE_REF,
      })
      return ok(pending.attachmentRef)
    },
  }
}
