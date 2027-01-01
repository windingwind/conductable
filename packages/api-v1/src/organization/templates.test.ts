import { describe, expect, it } from 'vitest'
import {
  BUILTIN_TEMPLATE_IDS,
  PERSONAL_DEFAULT_TEMPLATE_ID,
  TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
  asTemplateId,
  validateOrganizationTemplate,
} from './templates.js'

describe('@conductable/api-v1/organization templates', () => {
  const validTemplate = {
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

  it('validates built-in template IDs and clean declarative templates', () => {
    expect(BUILTIN_TEMPLATE_IDS).toEqual([PERSONAL_DEFAULT_TEMPLATE_ID, TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID])
    expect(asTemplateId('custom.team-1')).toBe('custom.team-1')
    expect(() => asTemplateId('../bad')).toThrow()
    expect(() => asTemplateId('UpperCase')).toThrow()
    const res = validateOrganizationTemplate(validTemplate)
    expect(res.ok).toBe(true)
  })

  it('rejects forbidden credential, script, and endpointRef keys recursively', () => {
    for (const bad of [
      { ...validTemplate, token: 'secret-value' },
      { ...validTemplate, script: 'rm -rf /' },
      { ...validTemplate, roles: [{ ...validTemplate.roles[0], endpointRef: 'telegram:bot:1' }] },
      { ...validTemplate, policyRefs: { ...validTemplate.policyRefs, env: { KEY: '1' } } },
    ]) {
      const res = validateOrganizationTemplate(bad)
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.code).toBe('INVALID')
    }
  })

  it('rejects unknown keys, unknown roleKey references, and invalid revision', () => {
    for (const bad of [
      { ...validTemplate, revision: 0 },
      { ...validTemplate, extraField: true },
      { ...validTemplate, grants: [{ roleKey: 'missing_role', capability: 'messaging.send', scopeId: 'team' }] },
      { ...validTemplate, grants: [{ roleKey: 'owner', capability: 'messaging.send', scopeId: 'team', expiresAt: 'not-iso' }] },
    ]) {
      const res = validateOrganizationTemplate(bad)
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.code).toBe('INVALID')
    }
  })
})
