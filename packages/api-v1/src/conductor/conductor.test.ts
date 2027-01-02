import { describe, expect, it } from 'vitest'
import { toDecisionCursor, type DecisionEventFilterV1, type DecisionEventV1 } from '../coordination/decisions.js'
import { toOrganizationCursor, type OrganizationSubscriptionV1 } from '../organization/client.js'
import type { OrganizationChangeEventV1 } from '../organization/records.js'
import {
  validateConductorBindingDescriptor,
  validateRemoveConductorBindingInput,
  validateSetConductorEnabledInput,
  validateUpsertConductorBindingInput,
} from './validation.js'

describe('@conductable/api-v1/conductor validators', () => {
  it('accepts valid minimal and full WorkspaceRef descriptors via upsertBinding and rejects undeclared kind or missing scopeId', () => {
    // Minimal WorkspaceRef ({ rootPath })
    const minimal = validateUpsertConductorBindingInput({
      requestId: 'req_ws_min',
      binding: {
        participantId: 'p_lead',
        providerInstanceId: 'dsh:local',
        scopeId: 's_proj',
        workspace: { rootPath: '/workspace' },
      },
    })
    expect(minimal.ok).toBe(true)
    if (minimal.ok) {
      expect(minimal.value.binding.workspace).toEqual({ rootPath: '/workspace' })
    }

    // Full WorkspaceRef ({ rootPath, label, vcsRoot, branch })
    const full = validateUpsertConductorBindingInput({
      requestId: 'req_ws_full',
      binding: {
        participantId: 'p_lead',
        providerInstanceId: 'dsh:local',
        scopeId: 's_proj',
        endpointRef: 'dsh:local:lead',
        sessionId: 'sess_v1_abc',
        adopt: true,
        title: 'Lead Conductor',
        workspace: {
          rootPath: '/workspace/app',
          label: 'App Repo',
          vcsRoot: '/workspace',
          branch: 'main',
        },
      },
    })
    expect(full.ok).toBe(true)
    if (full.ok) {
      expect(full.value.binding.workspace).toEqual({
        rootPath: '/workspace/app',
        label: 'App Repo',
        vcsRoot: '/workspace',
        branch: 'main',
      })
    }

    // Undeclared `kind` on workspace is rejected
    const badWsKind = validateConductorBindingDescriptor({
      participantId: 'p_lead',
      providerInstanceId: 'dsh:local',
      scopeId: 's_proj',
      workspace: { kind: 'local', rootPath: '/workspace' },
    })
    expect(badWsKind.ok).toBe(false)

    // Missing required scopeId is rejected (aligned with #258)
    const missingScope = validateConductorBindingDescriptor({
      participantId: 'p_lead',
      providerInstanceId: 'dsh:local',
    })
    expect(missingScope.ok).toBe(false)

    // Live handles / secrets / adopt without sessionId rejected
    expect(
      validateConductorBindingDescriptor({
        participantId: 'p_lead',
        providerInstanceId: 'dsh:local',
        scopeId: 's_proj',
        client: { check: () => ({ ok: true }) },
      }).ok,
    ).toBe(false)
    expect(
      validateConductorBindingDescriptor({
        participantId: 'p_lead',
        providerInstanceId: 'dsh:local',
        scopeId: 's_proj',
        secret: 'top-secret',
      }).ok,
    ).toBe(false)
    expect(
      validateConductorBindingDescriptor({
        participantId: 'p_lead',
        providerInstanceId: 'dsh:local',
        scopeId: 's_proj',
        adopt: true,
      }).ok,
    ).toBe(false)
  })

  it('returns detached snapshots immune to post-validation mutation and rejects throwing/changing getters without invoking them', () => {
    const rawWorkspace: Record<string, unknown> = { rootPath: '/workspace', branch: 'main' }
    const rawBinding: Record<string, unknown> = {
      participantId: 'p_lead',
      providerInstanceId: 'dsh:local',
      scopeId: 's_proj',
      workspace: rawWorkspace,
    }
    const rawInput: Record<string, unknown> = {
      requestId: 'req_detach',
      binding: rawBinding,
      expectedRevision: 1,
    }

    const res = validateUpsertConductorBindingInput(rawInput)
    expect(res.ok).toBe(true)
    if (!res.ok) return

    // Mutate caller-owned objects after validation -> MUST NOT affect validated snapshot
    rawBinding['client'] = { live: true }
    rawWorkspace['rootPath'] = BigInt(42)
    rawInput['requestId'] = 'mutated'

    expect(res.value.requestId).toBe('req_detach')
    expect('client' in (res.value.binding as unknown as Record<string, unknown>)).toBe(false)
    expect(res.value.binding.workspace?.rootPath).toBe('/workspace')
    expect(() => JSON.stringify(res.value)).not.toThrow()

    // Throwing getter MUST NOT escape Result boundary and MUST NOT be invoked
    let getterCalls = 0
    const throwingBinding: Record<string, unknown> = {
      participantId: 'p_lead',
      providerInstanceId: 'dsh:local',
      scopeId: 's_proj',
    }
    Object.defineProperty(throwingBinding, 'title', {
      enumerable: true,
      get() {
        getterCalls += 1
        throw new Error('boom from getter')
      },
    })
    const throwingRes = validateUpsertConductorBindingInput({
      requestId: 'req_throw',
      binding: throwingBinding,
    })
    expect(throwingRes.ok).toBe(false)
    if (!throwingRes.ok) expect(throwingRes.error.code).toBe('INVALID')
    expect(getterCalls).toBe(0)

    // Changing getter on top-level command input MUST be rejected without invocation
    let flipCalls = 0
    const changingEnabled: Record<string, unknown> = { requestId: 'req_flip' }
    Object.defineProperty(changingEnabled, 'enabled', {
      enumerable: true,
      get() {
        flipCalls += 1
        return flipCalls === 1
      },
    })
    const flipRes = validateSetConductorEnabledInput(changingEnabled)
    expect(flipRes.ok).toBe(false)
    if (!flipRes.ok) expect(flipRes.error.code).toBe('INVALID')
    expect(flipCalls).toBe(0)
  })

  it('validates setEnabled and removeBinding strictly and rejects caller fields', () => {
    expect(
      validateSetConductorEnabledInput({ requestId: 'req_1', enabled: false, expectedRevision: 2 }).ok,
    ).toBe(true)
    expect(
      validateSetConductorEnabledInput({ requestId: 'req_1', enabled: true, caller: 'p_x' }).ok,
    ).toBe(false)
    expect(
      validateRemoveConductorBindingInput({
        requestId: 'req_3',
        participantId: 'p_lead',
        expectedRevision: 3,
      }).ok,
    ).toBe(true)
    expect(
      validateRemoveConductorBindingInput({ requestId: 'req_3', participantId: '' }).ok,
    ).toBe(false)
  })

  it('carries received decision and organization event positions into the next subscription filter via canonical cursors', () => {
    const decisionEvent = {
      kind: 'decision.expired',
      source: 'coordination',
      sequence: 17,
      occurredAt: '2027-01-02T00:00:00.000Z',
      decisionId: 'dec_1',
      revision: 2,
      reason: 'timed out',
    } as DecisionEventV1
    const nextDecisionFilter: DecisionEventFilterV1 = {
      after: decisionEvent.cursor ?? toDecisionCursor(decisionEvent.sequence),
    }
    expect(nextDecisionFilter.after).toBe('seq:17')

    const orgEvent = {
      kind: 'committed',
      sequence: 42,
      occurredAt: '2027-01-02T00:00:00.000Z',
      requestId: 'req_42',
    } as OrganizationChangeEventV1
    const nextOrgFilter: OrganizationSubscriptionV1 = {
      after: toOrganizationCursor(orgEvent.sequence),
    }
    expect(nextOrgFilter.after).toBe('seq:42')
  })
})
