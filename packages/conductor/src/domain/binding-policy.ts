/**
 * Shared serializable binding validation and conductor authorization policy helpers
 * (`@conductable/conductor`, PI-01 & PI-06).
 */
import {
  isChannelEndpointRef,
  parseChannelEndpointRef,
  type EndpointRef,
  type ParticipantId,
  type ParticipantKind,
  type ScopeId,
} from '@conductable/api-v1/organization'
import type {
  ProviderInstanceId,
  SessionId,
  ToolAttachmentRef,
  WorkspaceRef,
} from '@conductable/api-v1/session'

/**
 * Strictly JSON-serializable conductor level binding configuration (production YAML/Cordis config
 * and persisted SQLite store). The plugin mints each agent participant's `BoundClientV1` through
 * `conductableAccessV1` (`AccessServiceV1.authenticate`) using the participant's sole active
 * primary endpoint binding.
 */
export interface ConductorSerializableBindingConfig {
  /** Stable organization agent participant representing this conductor level (never `'human'`). */
  readonly participantId: ParticipantId
  /** Target provider instance (typically `'provider-dsh:local'`). */
  readonly providerInstanceId: ProviderInstanceId
  /** Optional expected active primary endpoint ref for this conductor participant (never a channel ref). */
  readonly endpointRef?: EndpointRef
  /** Optional existing session ID to resume/adopt instead of creating a new DSH session. */
  readonly sessionId?: SessionId
  /** When `true` with `sessionId`, passes `adopt: true` on `session.command('resume', ...)`. */
  readonly adopt?: boolean
  /** Optional ADR-0006 tool attachment ref granting scoped decision/session tools. */
  readonly toolAttachmentRef?: ToolAttachmentRef
  /** Optional workspace reference for newly created conductor sessions. */
  readonly workspace?: WorkspaceRef
  /** Optional human-readable session title. */
  readonly title?: string
  /** Required organization scope authorizing this conductor binding and filtering Decision events. */
  readonly scopeId: ScopeId
}

/** Minimal organization participant row shape required by conductor policy checks. */
export interface ConductorParticipantRow {
  readonly id: ParticipantId
  readonly kind: ParticipantKind
}

/** Minimal active binding row shape required by conductor policy checks. */
export interface ConductorActiveBindingRow {
  readonly id: string
  readonly participantId: ParticipantId
  readonly endpointRef: EndpointRef
  readonly primary: boolean
  readonly epoch: number
}

/** Minimal organization grant row shape required by conductor policy checks. */
export interface ConductorGrantRow {
  readonly id: string
  readonly principalId: ParticipantId
  readonly capability: string
  readonly scopeId: ScopeId
  readonly resourceRef?: string
  readonly effect: 'allow' | 'deny'
  readonly expiresAt?: string
  readonly revokedAt?: string
}

const SERIALIZABLE_BINDING_KEYS: ReadonlySet<string> = new Set([
  'participantId',
  'providerInstanceId',
  'endpointRef',
  'sessionId',
  'adopt',
  'toolAttachmentRef',
  'workspace',
  'title',
  'scopeId',
])

const WORKSPACE_REF_KEYS: ReadonlySet<string> = new Set(['rootPath', 'label', 'vcsRoot', 'branch'])

/** Action capabilities authorizing an agent participant to decide or escalate in a scope (exact or literal `'*'`). */
export const CONDUCTOR_GRANT_CAPABILITIES: ReadonlySet<string> = new Set([
  'coordination.decision.respond',
  'coordination.decision.escalate',
  '*',
])

const CONDUCTOR_READ_CAPABILITIES: ReadonlySet<string> = new Set([
  'coordination.decision.read',
  '*',
])

function hasActiveScopeWideGrant(
  grants: readonly ConductorGrantRow[],
  scopeId: ScopeId,
  allowedCapabilities: ReadonlySet<string>,
): boolean {
  let hasAllow = false
  for (const g of grants) {
    if (g.scopeId !== scopeId) continue
    if (g.revokedAt) continue
    if (g.resourceRef !== undefined && g.resourceRef.length > 0) continue
    if (!allowedCapabilities.has(g.capability)) continue
    if (g.effect === 'deny') return false
    if (g.effect === 'allow') hasAllow = true
  }
  return hasAllow
}

/**
 * Returns true when `grants` contain active, non-revoked, scope-wide (no `resourceRef`), non-denied
 * grants for BOTH `coordination.decision.read` AND (`respond` or `escalate` or `'*'`) in `scopeId`.
 */
export function hasActiveConductorGrant(grants: readonly ConductorGrantRow[], scopeId: ScopeId): boolean {
  return (
    hasActiveScopeWideGrant(grants, scopeId, CONDUCTOR_READ_CAPABILITIES) &&
    hasActiveScopeWideGrant(grants, scopeId, CONDUCTOR_GRANT_CAPABILITIES)
  )
}

/** Returns true when `endpointRef` is a channel endpoint ref (never allowed for conductor bindings). */
export function isForbiddenChannelEndpoint(endpointRef: EndpointRef): boolean {
  return isChannelEndpointRef(endpointRef) || parseChannelEndpointRef(endpointRef) !== undefined
}

/**
 * Derives `ProviderInstanceId` from a non-channel session `EndpointRef` formatted as
 * `<providerInstanceId>:<nativeId>` (for example `'provider-dsh:local:sess-1'` -> `'provider-dsh:local'`).
 */
export function deriveProviderInstanceIdFromEndpointRef(endpointRef: EndpointRef): ProviderInstanceId | undefined {
  if (isForbiddenChannelEndpoint(endpointRef)) return undefined
  const parts = endpointRef.split(':')
  if (parts.length >= 3 && parts[0]!.startsWith('provider-') && parts[1]!.length > 0 && parts[2]!.length > 0) {
    return `${parts[0]}:${parts[1]}` as ProviderInstanceId
  }
  const lastColon = endpointRef.lastIndexOf(':')
  if (lastColon <= 0 || lastColon >= endpointRef.length - 1) return undefined
  return endpointRef.slice(0, lastColon) as ProviderInstanceId
}

function isValidWorkspaceRef(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  for (const key of Object.keys(rec)) {
    if (!WORKSPACE_REF_KEYS.has(key)) return false
    const v = rec[key]
    if (v !== undefined && typeof v !== 'string') return false
  }
  return typeof rec['rootPath'] === 'string' && rec['rootPath'].trim().length > 0
}

/**
 * Validates that `entry` is a strictly JSON-serializable `ConductorSerializableBindingConfig` with
 * only allowlisted keys and valid optional field shapes, returning a clean shallow copy or `undefined`.
 */
export function validateSerializableBindingEntry(entry: unknown): ConductorSerializableBindingConfig | undefined {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined
  const rec = entry as Record<string, unknown>
  for (const key of Object.keys(rec)) {
    if (!SERIALIZABLE_BINDING_KEYS.has(key)) return undefined
    const val = rec[key]
    if (typeof val === 'function' || typeof val === 'symbol') return undefined
  }
  if (typeof rec['participantId'] !== 'string' || rec['participantId'].trim().length === 0) return undefined
  if (typeof rec['providerInstanceId'] !== 'string' || rec['providerInstanceId'].trim().length === 0) return undefined
  if (typeof rec['scopeId'] !== 'string' || rec['scopeId'].trim().length === 0) return undefined
  if (rec['endpointRef'] !== undefined && (typeof rec['endpointRef'] !== 'string' || rec['endpointRef'].trim().length === 0)) {
    return undefined
  }
  if (rec['sessionId'] !== undefined && (typeof rec['sessionId'] !== 'string' || rec['sessionId'].trim().length === 0)) {
    return undefined
  }
  if (rec['adopt'] !== undefined && typeof rec['adopt'] !== 'boolean') return undefined
  if (
    rec['toolAttachmentRef'] !== undefined &&
    (typeof rec['toolAttachmentRef'] !== 'string' || rec['toolAttachmentRef'].trim().length === 0)
  ) {
    return undefined
  }
  if (rec['title'] !== undefined && typeof rec['title'] !== 'string') return undefined
  if (rec['workspace'] !== undefined && !isValidWorkspaceRef(rec['workspace'])) return undefined
  const clean: Record<string, unknown> = {
    participantId: rec['participantId'],
    providerInstanceId: rec['providerInstanceId'],
    scopeId: rec['scopeId'],
  }
  for (const optKey of ['endpointRef', 'sessionId', 'adopt', 'toolAttachmentRef', 'workspace', 'title'] as const) {
    if (rec[optKey] !== undefined) clean[optKey] = rec[optKey]
  }
  return clean as unknown as ConductorSerializableBindingConfig
}
