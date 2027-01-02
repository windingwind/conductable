/**
 * Organization/template -> conductor binding resolver (`@conductable/conductor`, PI-06).
 *
 * Automatically derives `ConductorSerializableBindingConfig` entries from `@conductable/organization`
 * state (for example organizations provisioned with `TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_V1`),
 * enforcing the same security invariants as manual bindings:
 * - participant `kind === 'agent'` (never `'human'`),
 * - active non-revoked non-denied conductor grant (`coordination.decision.respond`/`escalate`/`*`)
 *   in an explicit `scopeId`,
 * - sole active `primary: true`, non-channel `endpointRef` whose prefix yields `providerInstanceId`.
 */
import type { BoundClientV1 } from '@conductable/api-v1/access'
import type { Cursor, ResultV1 } from '@conductable/api-v1/common'
import type { ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import {
  deriveProviderInstanceIdFromEndpointRef,
  hasActiveConductorGrant,
  isForbiddenChannelEndpoint,
  type ConductorActiveBindingRow,
  type ConductorGrantRow,
  type ConductorParticipantRow,
  type ConductorSerializableBindingConfig,
} from './binding-policy.js'

/** Resolution result returned by `resolveOrgConductorBindings`. */
export interface OrgConductorResolutionResult {
  readonly ok: boolean
  readonly bindings: readonly ConductorSerializableBindingConfig[]
  readonly errorCode?: string
}

async function listAllParticipants(
  ownerClient: BoundClientV1,
): Promise<ResultV1<readonly ConductorParticipantRow[]>> {
  const items: ConductorParticipantRow[] = []
  let cursor: Cursor | undefined
  for (;;) {
    const res = (await ownerClient.organization.query('participants', {
      ...(cursor !== undefined ? { cursor } : {}),
    })) as ResultV1<{ readonly items: readonly ConductorParticipantRow[]; readonly nextCursor?: Cursor }>
    if (!res.ok) return res
    items.push(...res.value.items)
    if (!res.value.nextCursor) break
    cursor = res.value.nextCursor
  }
  return { ok: true, value: items }
}

async function listAllGrants(
  ownerClient: BoundClientV1,
  principalId: ParticipantId,
): Promise<ResultV1<readonly ConductorGrantRow[]>> {
  const items: ConductorGrantRow[] = []
  let cursor: Cursor | undefined
  for (;;) {
    const res = (await ownerClient.organization.query('grants', {
      principalId,
      includeExpired: false,
      ...(cursor !== undefined ? { cursor } : {}),
    })) as ResultV1<{ readonly items: readonly ConductorGrantRow[]; readonly nextCursor?: Cursor }>
    if (!res.ok) return res
    items.push(...res.value.items)
    if (!res.value.nextCursor) break
    cursor = res.value.nextCursor
  }
  return { ok: true, value: items }
}

async function listAllActiveBindings(
  ownerClient: BoundClientV1,
  participantId: ParticipantId,
): Promise<ResultV1<readonly ConductorActiveBindingRow[]>> {
  const items: ConductorActiveBindingRow[] = []
  let cursor: Cursor | undefined
  for (;;) {
    const res = (await ownerClient.organization.query('bindings', {
      participantId,
      status: 'active',
      ...(cursor !== undefined ? { cursor } : {}),
    })) as ResultV1<{ readonly items: readonly ConductorActiveBindingRow[]; readonly nextCursor?: Cursor }>
    if (!res.ok) return res
    items.push(...res.value.items)
    if (!res.value.nextCursor) break
    cursor = res.value.nextCursor
  }
  return { ok: true, value: items }
}

/**
 * Derives serializable conductor bindings from the current `@conductable/organization` directory.
 * Returns one binding per qualifying `(participantId, scopeId)` pair sorted deterministically.
 */
export async function resolveOrgConductorBindings(
  ownerClient: BoundClientV1,
  options?: { readonly warn?: (msg: string) => void },
): Promise<OrgConductorResolutionResult> {
  const participantsRes = await listAllParticipants(ownerClient)
  if (!participantsRes.ok) {
    options?.warn?.(
      `conductable-conductor: org binding resolver failed to list participants (${participantsRes.error.code})`,
    )
    return { ok: false, bindings: [], errorCode: participantsRes.error.code }
  }

  const derived: ConductorSerializableBindingConfig[] = []
  const agents = participantsRes.value
    .filter(p => p.kind === 'agent')
    .sort((a, b) => a.id.localeCompare(b.id))

  for (const agent of agents) {
    const grantsRes = await listAllGrants(ownerClient, agent.id)
    if (!grantsRes.ok) {
      options?.warn?.(
        `conductable-conductor: org binding resolver failed to list grants for '${agent.id}' (${grantsRes.error.code})`,
      )
      return { ok: false, bindings: [], errorCode: grantsRes.error.code }
    }
    const candidateScopes = Array.from(new Set(grantsRes.value.map(g => g.scopeId))).sort((a, b) =>
      a.localeCompare(b),
    )
    const authorizedScopes: ScopeId[] = candidateScopes.filter(scopeId =>
      hasActiveConductorGrant(grantsRes.value, scopeId),
    )
    if (authorizedScopes.length === 0) continue

    const bindingsRes = await listAllActiveBindings(ownerClient, agent.id)
    if (!bindingsRes.ok) {
      options?.warn?.(
        `conductable-conductor: org binding resolver failed to list bindings for '${agent.id}' (${bindingsRes.error.code})`,
      )
      return { ok: false, bindings: [], errorCode: bindingsRes.error.code }
    }
    const primaries = bindingsRes.value.filter(b => b.primary)
    if (primaries.length !== 1) continue
    const primary = primaries[0]!
    if (isForbiddenChannelEndpoint(primary.endpointRef)) continue
    const providerInstanceId = deriveProviderInstanceIdFromEndpointRef(primary.endpointRef)
    if (!providerInstanceId) continue

    for (const scopeId of authorizedScopes) {
      derived.push({
        participantId: agent.id,
        providerInstanceId,
        endpointRef: primary.endpointRef,
        scopeId,
      })
    }
  }

  return { ok: true, bindings: derived }
}

/**
 * Merges org-derived bindings, static config bindings, and persisted manual overrides/exclusions
 * deterministically (keyed by `participantId`; persisted manual entries override org/static entries,
 * and excluded participants are omitted).
 */
export function mergeConductorBindings(input: {
  readonly orgDerived: readonly ConductorSerializableBindingConfig[]
  readonly staticBindings: readonly ConductorSerializableBindingConfig[]
  readonly persistedBindings: readonly ConductorSerializableBindingConfig[]
  readonly excludedParticipantIds: readonly ParticipantId[]
}): readonly ConductorSerializableBindingConfig[] {
  const excluded = new Set<ParticipantId>(input.excludedParticipantIds)
  const byParticipant = new Map<ParticipantId, ConductorSerializableBindingConfig>()

  for (const b of input.orgDerived) {
    if (excluded.has(b.participantId)) continue
    if (!byParticipant.has(b.participantId)) byParticipant.set(b.participantId, b)
  }
  for (const b of input.staticBindings) {
    if (excluded.has(b.participantId)) continue
    byParticipant.set(b.participantId, b)
  }
  for (const b of input.persistedBindings) {
    if (excluded.has(b.participantId)) continue
    byParticipant.set(b.participantId, b)
  }

  return Array.from(byParticipant.values())
}
