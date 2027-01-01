/**
 * Session tool binding (ADR-0006, directive §5): a logical, non-secret binding of a session to a
 * participant's toolset, resolved by the trusted host into launch material that only the provider
 * sees. Launch material is never a DTO: it redacts itself on `JSON.stringify` and is passed to
 * providers as an execution option, never inside commands, ledgers, events or traces.
 * Only the `mcp-stdio` shape exists; DSH uses native host tools and needs no attachment.
 */
import type { Brand, IdentityNamespace } from '../common/index.js'
import type { BindingId, ParticipantId } from '../organization/types.js'
import type { SessionRef } from './ids.js'

/**
 * Opaque, non-secret handle (ADR-0006 §2). agent-tools issues a ref only to a bound principal for which
 * `authorize({ action: 'session.attachTools', targetParticipantId })` succeeded, and records that
 * principal's namespace; the issuing API stays agent-tools-private. Knowing a ref grants nothing:
 * every ref lookup and confirm carries the presenting `requester`, which must equal the issuee.
 */
export type ToolAttachmentRef = Brand<string, 'ToolAttachmentRef'>

/** Opaque reference to a named logical toolset (e.g. the five conductable collaboration tools). */
export type ToolsetRef = Brand<string, 'ToolsetRef'>

/** Opaque reference to the capability profile limiting what the toolset may do for this binding. */
export type CapabilityProfileRef = Brand<string, 'CapabilityProfileRef'>

/** Logical, JSON-safe binding of one session endpoint to a participant's toolset (directive §5). */
export interface SessionToolBindingV1 {
  /** Organization endpoint binding that backs the attachment (ADR-0007 §6). */
  readonly bindingId: BindingId
  /** Participant whose identity the session's tool calls carry. */
  readonly participantId: ParticipantId
  /** Logical toolset exposed to the session. */
  readonly toolsetRef: ToolsetRef
  /** Capability profile bounding the toolset. */
  readonly capabilityProfileRef: CapabilityProfileRef
  /** Binding epoch; a replaced binding invalidates launch material of older epochs (ADR-0006 §6). */
  readonly epoch: number
}

/** Launch material for a scoped stdio MCP bridge; `env` carries the ephemeral bearer credential. */
export interface McpStdioLaunchV1 {
  /** Launch shape discriminant; the only shape in v1. */
  readonly kind: 'mcp-stdio'
  /** MCP server name the provider registers the bridge under. */
  readonly serverName: 'conductable'
  /** Executable for the bridge process. */
  readonly command: string
  /** Arguments for the bridge process. */
  readonly args: readonly string[]
  /** Environment for the bridge process; secret, never logged or persisted. */
  readonly env: Readonly<Record<string, string>>
}

/** JSON form of a resolved attachment: the logical binding only, launch material removed. */
export interface RedactedToolAttachmentV1 {
  /** Launch shape that was redacted. */
  readonly kind: 'mcp-stdio'
  /** Logical binding (non-secret). */
  readonly binding: SessionToolBindingV1
  /** Always true; marks that launch material was removed. */
  readonly redacted: true
}

/** In-memory attachment handed to a provider for one dispatch; serializes to `RedactedToolAttachmentV1`. */
export interface ResolvedToolAttachmentV1 {
  /** Logical binding this launch material belongs to. */
  readonly binding: SessionToolBindingV1
  /** Launch material for the provider's MCP configuration. */
  readonly launch: McpStdioLaunchV1
  /** Returns the redacted form so accidental serialization never leaks `launch.env`. */
  toJSON(): RedactedToolAttachmentV1
}

/** Lookup for `ToolAttachmentResolverV1.resolve`: by ref before a session exists, by session afterwards. */
export type ToolAttachmentLookupV1 =
  | {
      readonly kind: 'attachmentRef'
      readonly attachmentRef: ToolAttachmentRef
      /** Namespace of the bound principal presenting the ref, filled by the session service, never the payload. */
      readonly requester: IdentityNamespace
    }
  | { readonly kind: 'sessionRef'; readonly sessionRef: SessionRef }

/**
 * Host-local resolver registered by agent-tools on `SessionRegistryV1` (ADR-0006 §3).
 * Methods reject with a `ConductableErrorV1`; session maps rejections into results.
 */
export interface ToolAttachmentResolverV1 {
  /**
   * Resolves launch material immediately before a provider dispatch. For `sessionRef`, `undefined`
   * means no conductable binding ever existed (an ordinary session); a revoked or ambiguous binding
   * rejects with `FORBIDDEN`. For `attachmentRef`, an unknown, consumed or revoked ref, or a `requester`
   * other than the namespace the ref was issued to, rejects with `FORBIDDEN`.
   */
  resolve(lookup: ToolAttachmentLookupV1): Promise<ResolvedToolAttachmentV1 | undefined>
  /**
   * Confirms the one-shot association of a pending ref with the session the provider returned,
   * after `create` (or adopting `resume`) succeeds and before any held initial prompt is dispatched.
   * An accepted attached create always has a `SessionRef` for this call: providers pre-allocate the native
   * id (`nativeState: 'reserved'`) or reject the prompt-less create with `UNSUPPORTED` before acceptance.
   * `requester` is the presenting principal's namespace; a mismatch with the issuee rejects with `FORBIDDEN`.
   * Creates the execution endpoint binding as the controlling ingress, activates the credential and
   * resolves to the binding; a second confirm rejects with `CONFLICT`. A failed confirm releases the ref.
   */
  confirm(attachmentRef: ToolAttachmentRef, sessionRef: SessionRef, requester: IdentityNamespace): Promise<SessionToolBindingV1>
  /** Releases a pending ref after a failed create or confirm; idempotent. */
  release(attachmentRef: ToolAttachmentRef): Promise<void>
}

/**
 * Builds a frozen `ResolvedToolAttachmentV1` whose `toJSON` drops launch material.
 * Resolvers use it so every provider receives the same redacting shape.
 */
export function createResolvedToolAttachment(
  binding: SessionToolBindingV1,
  launch: McpStdioLaunchV1,
): ResolvedToolAttachmentV1 {
  const frozenLaunch = Object.freeze({ ...launch, args: Object.freeze([...launch.args]), env: Object.freeze({ ...launch.env }) })
  const frozenBinding = Object.freeze({ ...binding })
  return Object.freeze({
    binding: frozenBinding,
    launch: frozenLaunch,
    toJSON: (): RedactedToolAttachmentV1 => ({ kind: launch.kind, binding: frozenBinding, redacted: true }),
  })
}
