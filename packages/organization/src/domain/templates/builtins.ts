/**
 * Built-in R1 declarative organization templates (`personal-default` and
 * `team-two-level-conductor`; ADR-0015 §2; R06, R07, E06; spec pp.25, 36).
 *
 * Pure declarative data: zero credentials, zero scripts, zero endpoint bindings,
 * least-privilege scoped grants (never wildcard `*` for agents).
 */
import {
  PERSONAL_DEFAULT_TEMPLATE_ID,
  TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
  type OrganizationTemplateV1,
  type TemplateId,
  type TemplateSummaryV1,
} from '@conductable/api-v1/organization'
import { DEFAULT_OWNER_PARTICIPANT_ID, DEFAULT_PERSONAL_SCOPE_ID } from '../repository.js'

/** Built-in `personal-default` template (revision 1): single-owner personal mode with a default assistant. */
export const PERSONAL_DEFAULT_TEMPLATE_V1: OrganizationTemplateV1 = Object.freeze<OrganizationTemplateV1>({
  id: PERSONAL_DEFAULT_TEMPLATE_ID,
  revision: 1,
  name: 'Personal default',
  description: 'Single-owner personal organization with a scoped assistant reporting to the owner.',
  scopes: [
    { scopeId: DEFAULT_PERSONAL_SCOPE_ID, name: 'Personal' },
  ],
  roles: [
    {
      roleKey: 'owner',
      participantKind: 'human',
      displayName: 'Owner',
      defaultParticipantId: DEFAULT_OWNER_PARTICIPANT_ID,
    },
    {
      roleKey: 'assistant',
      participantKind: 'agent',
      displayName: 'Personal Assistant',
      defaultParticipantId: 'tpl:personal-default:assistant',
      runtimeDefaults: { providerInstanceId: 'provider-dsh:local' },
    },
  ],
  memberships: [
    { roleKey: 'assistant', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
  ],
  managementEdges: [
    { memberRoleKey: 'assistant', managerRoleKey: 'owner', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
  ],
  reportRoutes: [
    { fromRoleKey: 'assistant', toRoleKey: 'owner', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
  ],
  grants: [
    { roleKey: 'assistant', capability: 'messaging.send', scopeId: DEFAULT_PERSONAL_SCOPE_ID, effect: 'allow' },
    { roleKey: 'assistant', capability: 'messaging.read', scopeId: DEFAULT_PERSONAL_SCOPE_ID, effect: 'allow' },
    { roleKey: 'assistant', capability: 'session.read', scopeId: DEFAULT_PERSONAL_SCOPE_ID, effect: 'allow' },
  ],
})

/** Built-in `team-two-level-conductor` template (revision 1): two-level nested conductor team with independent report routes. */
export const TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_V1: OrganizationTemplateV1 = Object.freeze<OrganizationTemplateV1>({
  id: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
  revision: 1,
  name: 'Two-level conductor team',
  description: 'Owner-governed team with top and sub-level DSH conductors, two workers, independent report routes, and scoped grants.',
  scopes: [
    { scopeId: DEFAULT_PERSONAL_SCOPE_ID, name: 'Personal' },
    { scopeId: 'team', name: 'Team', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
    { scopeId: 'delivery', name: 'Delivery', parentUnitId: 'team' },
  ],
  roles: [
    {
      roleKey: 'owner',
      participantKind: 'human',
      displayName: 'Owner',
      defaultParticipantId: DEFAULT_OWNER_PARTICIPANT_ID,
    },
    {
      roleKey: 'top_conductor',
      participantKind: 'agent',
      displayName: 'Top Conductor',
      defaultParticipantId: 'tpl:team-two-level-conductor:top_conductor',
      runtimeDefaults: { providerInstanceId: 'provider-dsh:local' },
    },
    {
      roleKey: 'sub_conductor',
      participantKind: 'agent',
      displayName: 'Delivery Conductor',
      defaultParticipantId: 'tpl:team-two-level-conductor:sub_conductor',
      runtimeDefaults: { providerInstanceId: 'provider-dsh:local' },
    },
    {
      roleKey: 'worker_a',
      participantKind: 'agent',
      displayName: 'Worker A',
      defaultParticipantId: 'tpl:team-two-level-conductor:worker_a',
    },
    {
      roleKey: 'worker_b',
      participantKind: 'agent',
      displayName: 'Worker B',
      defaultParticipantId: 'tpl:team-two-level-conductor:worker_b',
    },
  ],
  memberships: [
    { roleKey: 'top_conductor', scopeId: 'team' },
    { roleKey: 'sub_conductor', scopeId: 'team' },
    { roleKey: 'sub_conductor', scopeId: 'delivery' },
    { roleKey: 'worker_a', scopeId: 'delivery' },
    { roleKey: 'worker_b', scopeId: 'delivery' },
  ],
  managementEdges: [
    { memberRoleKey: 'top_conductor', managerRoleKey: 'owner', scopeId: 'team' },
    { memberRoleKey: 'sub_conductor', managerRoleKey: 'top_conductor', scopeId: 'team' },
    { memberRoleKey: 'worker_a', managerRoleKey: 'sub_conductor', scopeId: 'delivery' },
    { memberRoleKey: 'worker_b', managerRoleKey: 'sub_conductor', scopeId: 'delivery' },
  ],
  reportRoutes: [
    { fromRoleKey: 'worker_a', toRoleKey: 'sub_conductor', scopeId: 'delivery' },
    { fromRoleKey: 'worker_b', toRoleKey: 'sub_conductor', scopeId: 'delivery' },
    { fromRoleKey: 'sub_conductor', toRoleKey: 'top_conductor', scopeId: 'team' },
    { fromRoleKey: 'top_conductor', toRoleKey: 'owner', scopeId: 'team', mandatoryHumanReview: true },
  ],
  grants: [
    { roleKey: 'top_conductor', capability: 'messaging.send', scopeId: 'team', effect: 'allow' },
    { roleKey: 'top_conductor', capability: 'messaging.read', scopeId: 'team', effect: 'allow' },
    { roleKey: 'top_conductor', capability: 'session.read', scopeId: 'team', effect: 'allow' },
    { roleKey: 'top_conductor', capability: 'coordination.task.read', scopeId: 'team', effect: 'allow' },
    { roleKey: 'top_conductor', capability: 'coordination.task.create', scopeId: 'team', effect: 'allow' },
    { roleKey: 'top_conductor', capability: 'coordination.task.delegate', scopeId: 'team', effect: 'allow' },
    { roleKey: 'top_conductor', capability: 'coordination.decision.read', scopeId: 'team', effect: 'allow' },
    { roleKey: 'top_conductor', capability: 'coordination.decision.respond', scopeId: 'team', effect: 'allow' },
    { roleKey: 'top_conductor', capability: 'coordination.decision.escalate', scopeId: 'team', effect: 'allow' },
    { roleKey: 'sub_conductor', capability: 'messaging.send', scopeId: 'delivery', effect: 'allow' },
    { roleKey: 'sub_conductor', capability: 'messaging.read', scopeId: 'delivery', effect: 'allow' },
    { roleKey: 'sub_conductor', capability: 'session.read', scopeId: 'delivery', effect: 'allow' },
    { roleKey: 'sub_conductor', capability: 'coordination.task.read', scopeId: 'delivery', effect: 'allow' },
    { roleKey: 'sub_conductor', capability: 'coordination.task.delegate', scopeId: 'delivery', effect: 'allow' },
    { roleKey: 'sub_conductor', capability: 'coordination.decision.read', scopeId: 'delivery', effect: 'allow' },
    { roleKey: 'sub_conductor', capability: 'coordination.decision.escalate', scopeId: 'delivery', effect: 'allow' },
    { roleKey: 'worker_a', capability: 'messaging.send', scopeId: 'delivery', effect: 'allow' },
    { roleKey: 'worker_a', capability: 'messaging.read', scopeId: 'delivery', effect: 'allow' },
    { roleKey: 'worker_a', capability: 'coordination.task.read', scopeId: 'delivery', effect: 'allow' },
    { roleKey: 'worker_a', capability: 'coordination.report.submit', scopeId: 'delivery', effect: 'allow' },
    { roleKey: 'worker_b', capability: 'messaging.send', scopeId: 'delivery', effect: 'allow' },
    { roleKey: 'worker_b', capability: 'messaging.read', scopeId: 'delivery', effect: 'allow' },
    { roleKey: 'worker_b', capability: 'coordination.task.read', scopeId: 'delivery', effect: 'allow' },
    { roleKey: 'worker_b', capability: 'coordination.report.submit', scopeId: 'delivery', effect: 'allow' },
  ],
})

const BUILTIN_MAP: ReadonlyMap<TemplateId, OrganizationTemplateV1> = new Map([
  [PERSONAL_DEFAULT_TEMPLATE_ID, PERSONAL_DEFAULT_TEMPLATE_V1],
  [TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID, TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_V1],
])

/** Look up a built-in R1 template by its `TemplateId`. */
export function getBuiltinTemplate(templateId: TemplateId): OrganizationTemplateV1 | undefined {
  return BUILTIN_MAP.get(templateId)
}

/** Return metadata summaries of all R1 built-in templates. */
export function listBuiltinTemplateSummaries(): readonly TemplateSummaryV1[] {
  return [
    {
      id: PERSONAL_DEFAULT_TEMPLATE_V1.id,
      revision: PERSONAL_DEFAULT_TEMPLATE_V1.revision,
      name: PERSONAL_DEFAULT_TEMPLATE_V1.name,
      description: PERSONAL_DEFAULT_TEMPLATE_V1.description,
    },
    {
      id: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_V1.id,
      revision: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_V1.revision,
      name: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_V1.name,
      description: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_V1.description,
    },
  ]
}
