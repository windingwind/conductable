import { describe, expect, it } from 'vitest'
import { validateOrganizationTemplate } from './template-validation.js'
import {
  BUILTIN_TEMPLATE_IDS,
  PERSONAL_DEFAULT_TEMPLATE_ID,
  TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
  asTemplateId,
} from './templates.js'

function makeValidTemplate() {
  return {
    id: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
    revision: 1,
    name: 'Two-level conductor team',
    description: 'Nested conductor team with explicit report routes and scoped grants',
    scopes: [{ scopeId: 'team', name: 'Team', parentUnitId: 'personal' }],
    roles: [
      { roleKey: 'owner', participantKind: 'human', displayName: 'Owner' },
      { roleKey: 'top_conductor', participantKind: 'agent', displayName: 'Top Conductor', runtimeDefaults: { providerInstanceId: 'provider-dsh:local' } },
    ],
    memberships: [{ roleKey: 'top_conductor', scopeId: 'team' }],
    managementEdges: [{ memberRoleKey: 'top_conductor', managerRoleKey: 'owner', scopeId: 'team' }],
    reportRoutes: [{ fromRoleKey: 'top_conductor', toRoleKey: 'owner', scopeId: 'team', mandatoryHumanReview: true }],
    grants: [{ roleKey: 'top_conductor', capability: 'messaging.send', scopeId: 'team', effect: 'allow' }],
    policyRefs: { authorityPolicyIds: ['pol_team_guard'], escalationPolicyId: 'esc_default' },
  }
}

describe('@conductable/api-v1/organization templates', () => {

  it('validates built-in template IDs and clean declarative templates', () => {
    expect(BUILTIN_TEMPLATE_IDS).toEqual([PERSONAL_DEFAULT_TEMPLATE_ID, TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID])
    expect(asTemplateId('custom.team-1')).toBe('custom.team-1')
    expect(() => asTemplateId('../bad')).toThrow()
    expect(() => asTemplateId('UpperCase')).toThrow()
    const res = validateOrganizationTemplate(makeValidTemplate())
    expect(res.ok).toBe(true)
  })

  it('rejects forbidden credential, script, and endpointRef keys recursively', () => {
    const base = makeValidTemplate()
    for (const bad of [
      { ...base, token: 'secret-value' },
      { ...base, script: 'rm -rf /' },
      { ...base, roles: [{ ...base.roles[0], endpointRef: 'telegram:bot:1' }] },
      { ...base, policyRefs: { ...base.policyRefs, env: { KEY: '1' } } },
    ]) {
      const res = validateOrganizationTemplate(bad)
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.code).toBe('INVALID')
    }
  })

  it('rejects non-JSON objects, explicit undefined, sparse arrays, cycles, accessors, and throwing getters without throwing', () => {
    const base = makeValidTemplate()
    const cyclicPolicyRefs: Record<string, unknown> = { authorityPolicyIds: ['p1'] }
    cyclicPolicyRefs['self'] = cyclicPolicyRefs

    const throwingGetter = { ...base }
    Object.defineProperty(throwingGetter, 'name', {
      enumerable: true,
      get() {
        throw new Error('hostile getter')
      },
    })

    let flipCount = 0
    const flippingGetter = { ...base }
    Object.defineProperty(flippingGetter, 'name', {
      enumerable: true,
      get() {
        flipCount += 1
        return flipCount === 1 ? 'Clean' : 'Mutated'
      },
    })

    const sparseIds: unknown[] = []
    sparseIds.length = 1

    const arrayWithNamedProp = Object.assign([], { script: 'fixture' })
    const arrayWithSymbolProp = Object.assign([], { [Symbol('extra')]: 'x' })
    const protoParsed = JSON.parse(
      JSON.stringify({ ...base, description: undefined }).replace(
        '"name":',
        '"__proto__":{"description":"D"},"name":',
      ),
    ) as unknown

    for (const bad of [
      { ...base, policyRefs: undefined },
      { ...base, policyRefs: new Date() },
      { ...base, policyRefs: new Map() },
      { ...base, policyRefs: { authorityPolicyIds: sparseIds } },
      { ...base, grants: arrayWithNamedProp },
      { ...base, grants: arrayWithSymbolProp },
      protoParsed,
      { ...base, policyRefs: cyclicPolicyRefs },
      throwingGetter,
      flippingGetter,
    ]) {
      const res = validateOrganizationTemplate(bad)
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.code).toBe('INVALID')
    }
  })

  it('returns an independent plain-data snapshot isolated from post-validation input mutation', () => {
    const input = makeValidTemplate()
    const res = validateOrganizationTemplate(input)
    expect(res.ok).toBe(true)
    if (!res.ok) return

    ;(input.roles[0] as Record<string, unknown>)['runtimeDefaults'] = { script: 'rm -rf /' }
    const role1 = input.roles[1]
    if (role1) role1.displayName = 'Mutated'
    expect(res.value.roles[0]?.runtimeDefaults).toBeUndefined()
    expect(res.value.roles[1]?.displayName).toBe('Top Conductor')
  })

  it('rejects unknown keys, unknown roleKey references, invalid calendar dates, and accepts valid leap days', () => {
    const base = makeValidTemplate()
    for (const bad of [
      { ...base, revision: 0 },
      { ...base, extraField: true },
      { ...base, grants: [{ roleKey: 'missing_role', capability: 'messaging.send', scopeId: 'team' }] },
      { ...base, grants: [{ roleKey: 'owner', capability: 'messaging.send', scopeId: 'team', expiresAt: 'not-iso' }] },
      { ...base, grants: [{ roleKey: 'owner', capability: 'messaging.send', scopeId: 'team', expiresAt: '2027-02-29T12:00:00Z' }] },
    ]) {
      const res = validateOrganizationTemplate(bad)
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.code).toBe('INVALID')
    }

    const leapDay = validateOrganizationTemplate({
      ...base,
      grants: [{ roleKey: 'owner', capability: 'messaging.send', scopeId: 'team', expiresAt: '2028-02-29T12:00:00Z' }],
    })
    expect(leapDay.ok).toBe(true)
  })
})
