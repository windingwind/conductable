# ADR-0015: Organization templates (`personal-default` and `team-two-level-conductor`)

Status: **Proposed** (Wave-2 design; no package code yet)  
Owner approval: required for `@conductable/api-v1/organization` contract additions  
Scope: `packages/organization`, `@conductable/api-v1/organization` — **R06**, **R07**, **E06** (`spec pp.25, 36`).

## Context

`spec p.25` (*organization templates and progressive user experience*) and `spec p.36` (`R06`, `R07`, `E06`) require conductable to offer zero-friction personal onboarding alongside structured multi-agent organization topologies without introducing a template pack loader, marketplace, scripting engine, or visual editor in R1:

1. A fresh user starts in **personal mode** (`personal-default`) without manually wiring scopes, relations, or grants.
2. When scaling up to a **team with nested conductors** (`team-two-level-conductor`), the user previews the exact diff and any conflicts before committing atomically through the versioned organization edit API.
3. Re-applying a template is **idempotent** and **preserves user edits**; structural or grant conflicts are reported explicitly and are never overwritten.
4. Templates are purely declarative data—never carrying credentials, tokens, or executable scripts—and respect the host-bound authorization model (ADR-0007).

Currently `@conductable/organization` provides `ensureDefaultPersonalOrg()` for initial bootstrap and `OrganizationClientV1.command('commit', ...)` for atomic `OrganizationEditV1[]` mutations, but has no declarative template DTO, preview/diff engine, conflict reporter, or built-in two-level conductor team template.

## Decision

### 1. Declarative template model (no credentials, no scripts)

An `OrganizationTemplateV1` is a pure, JSON-serializable declarative document identified by a stable `(id: TemplateId, revision: number)` pair:

- **Scopes (`scopes`)**: declarative unit hierarchy (`scopeId`, `name`, optional `parentUnitId`, optional `workspaceRef`). Must be acyclic.
- **Roles (`roles`)**: symbolic `roleKey` entries declaring `participantKind` (`'human' | 'agent' | 'service'`), `displayName`, optional `defaultParticipantId`, and optional `runtimeDefaults` (non-secret hints such as preferred `providerInstanceId` and `workspaceRef`).
- **Memberships (`memberships`)**: `(roleKey, scopeId)` edges mapping to `addMember` edits.
- **Management edges (`managementEdges`)**: `(memberRoleKey, managerRoleKey, scopeId)` edges mapping to `setManager` edits. Must be acyclic per scope.
- **Report routes (`reportRoutes`)**: `(fromRoleKey, toRoleKey, scopeId, eventCategory?, priority?, mandatoryHumanReview?)` entries mapping to `addReportRoute` edits (independent of management edges, `spec p.19`).
- **Default grants (`grants`)**: scoped `(roleKey, capability, scopeId, resourceRef?, effect?, expiresAt?)` entries mapping to `grantCapability` edits. Built-in templates grant least-privilege capabilities (never wildcard `*` for agents).
- **Policy refs (`policyRefs`)**: optional declarative IDs referencing registered policies (`authorityPolicyIds`, `escalationPolicyId`, `wakeupPolicyId`, `endpointPolicyId`). Templates reference policies by ID only; they never ship or execute policy code.
- **Forbidden content (fail closed)**:
  - Strict JSON schema (`additionalProperties: false` on every object).
  - Recursive validation rejects any credential, secret, or script key (`token`, `secret`, `password`, `apiKey`, `credential`, `privateKey`, `script`, `code`, `eval`, `command`, `hook`, `env`) and any non-JSON value with `INVALID` before preview or commit.

### 2. Two built-in R1 templates (and explicit non-goals)

R1 ships **exact two** built-in templates—no third-party pack loader, no template marketplace, and no visual editor:

1. **`personal-default` (revision `1`)**
   - Scope: root `personal` (`DEFAULT_PERSONAL_SCOPE_ID`).
   - Roles: `owner` (`human`, binds to the local owner participant), optional `assistant` (`agent`, `runtimeDefaults.providerInstanceId = 'provider-dsh:local'`).
   - Relations: `assistant` member of `personal`; `owner` manages `assistant` in `personal`.
   - Report routes: `assistant -> owner` in `personal`.
   - Grants: `assistant` receives `messaging.send`, `messaging.read`, `session.read` in `personal`.
   - Aligns with existing personal-mode bootstrap (`ensureDefaultPersonalOrg()`), so applying `personal-default` on a fresh personal org is a clean, idempotent overlay.

2. **`team-two-level-conductor` (revision `1`)**
   - Scopes: root `personal` + child scope `team` (`parentUnitId: 'personal'`) + child scope `delivery` (`parentUnitId: 'team'`).
   - Roles:
     - `owner` (`human`, root decision maker / final escalation target),
     - `top_conductor` (`agent`, `runtimeDefaults.providerInstanceId = 'provider-dsh:local'`),
     - `sub_conductor` (`agent`, `runtimeDefaults.providerInstanceId = 'provider-dsh:local'`),
     - `worker_a` (`agent`), `worker_b` (`agent`).
   - Relations:
     - Memberships in `team` / `delivery`;
     - Two-level acyclic management chain: `owner -> top_conductor -> sub_conductor -> {worker_a, worker_b}`.
   - Report routes (independent of management):
     - `{worker_a, worker_b} -> sub_conductor` in `delivery`,
     - `sub_conductor -> top_conductor` in `team`,
     - `top_conductor -> owner` in `team` (`mandatoryHumanReview: true` for escalation reports).
   - Grants: scoped non-wildcard capabilities (`messaging.send`, `messaging.read`, `session.read`, `coordination.task.*`, `coordination.decision.*` as appropriate per role; workers do not receive decision-approval capabilities).
   - Policy refs: optional declarative references to escalation/wakeup policy IDs resolved at preview.

Inline declarative `OrganizationTemplateV1` objects conforming to the same strict schema are also accepted by `previewTemplate` and `applyTemplate` so users and tests can apply custom declarative JSON templates without a pack loader.

### 3. Apply flow: `preview` → `validate` → authorized `commit`

1. **Resolve at preview (read-only, pure)**:
   - Caller invokes `previewTemplate` with a built-in `templateId` (or inline `OrganizationTemplateV1`), optional `participantBindings: Record<RoleKey, ParticipantId>`, optional `providerBindings: Record<RoleKey, ProviderInstanceId>`, and optional host-observed `availableProviders` / `availablePolicies` lists.
   - Each `roleKey` resolves either to the caller-supplied `ParticipantId` (validated to exist with matching `participantKind`) or to a deterministic template participant ID (e.g., `tpl:<templateId>:<roleKey>`, or `owner` for the `owner` role).
   - Provider hints (`providerBindings` or `runtimeDefaults.providerInstanceId`) are checked against `availableProviders` when supplied; missing providers are reported as explicit `unresolved-provider` diagnostics (never silently substituted or invented).
   - Declared `policyRefs` are checked against registered `AuthorityPolicyV1` IDs (known in-process by `@conductable/organization`) and any caller-supplied `availablePolicies`; missing policy refs are reported explicitly in `warnings` / `conflicts`.
   - `previewTemplate` never mutates SQLite, never wakes agents, and never mints credentials.
2. **Validate & diff**:
   - Validates schema, forbidden keys, acyclic scopes, acyclic management edges, and caller authorization over every generated edit.
   - Computes minimal `OrganizationEditV1[]` needed to reach the template state from the current organization snapshot (`baseOrganizationRevision`), plus a canonical SHA-256 `planDigest` over `(templateId, templateRevision, baseOrganizationRevision, resolvedParticipants, changes)`.
3. **Authorized atomic commit (`applyTemplate`)**:
   - Accepts `{ requestId, templateId | template, expectedRevision, planDigest, participantBindings?, providerBindings?, availableProviders?, availablePolicies? }`.
   - Re-runs preview/validation inside the organization boundary against the current state:
     - If `currentOrganizationRevision !== expectedRevision` or the recomputed `planDigest !== input.planDigest` → fails closed with `CONFLICT` (prevents TOCTOU drift between preview and apply).
     - If any blocking `TemplateConflictV1` exists → fails closed with `CONFLICT` (never overwrites).
   - Executes the exact same per-edit authorization and transactional commit pipeline as `OrganizationClientV1.command('commit', ...)` inside a single `BEGIN IMMEDIATE` SQLite transaction, and atomically records an `applied_templates` row (`template_id`, `template_revision`, `plan_digest`, `applied_at`, `applied_by`, `organization_revision`).
   - Idempotent by `(principalNamespace, requestId)` via the organization command ledger (same payload replays `ApplyTemplateReceiptV1` with `replayed: true`; different payload returns `CONFLICT`).

### 4. Idempotency, preserving user edits, and explicit conflicts

Re-applying a template never deletes or overwrites user customizations:

- **Already satisfied**: If every template scope, participant, membership, management edge, report route, and grant already exists in the organization, `previewTemplate` returns `status: 'already-applied'`, `changes: []`, `conflicts: []`. Calling `applyTemplate` commits zero mutations (`appliedCount: 0`, `alreadyApplied: true`) and leaves `organizationRevision` unchanged (or records idempotent receipt).
- **User additions preserved**: Extra participants, scopes, memberships, report routes, or grants added by the user after initial apply are untouched.
- **User renames preserved**: If a user renamed a template-created participant or scope (`updateParticipant` / scope name edit), `previewTemplate` records a `diff` entry with `action: 'keep-user-edit'` and does **not** emit an overwrite edit.
- **Explicit conflicts (never overwritten)**: Any structural or security contradiction between current organization state and the template produces an explicit `TemplateConflictV1` and blocks `applyTemplate` with `CONFLICT`:
  - `participant-kind-mismatch`: bound/existing participant has a different `ParticipantKind`.
  - `parent-scope-mismatch`: existing scope has a different `parentUnitId`.
  - `manager-mismatch`: existing `manages` edge in that scope assigns a different manager (user customized the hierarchy).
  - `grant-conflict`: an explicit `deny` grant (or conflicting effect) exists for a capability/scope the template wants to `allow`.
  - `unresolved-participant` / `unresolved-provider` / `unresolved-policy`: explicit binding or required reference cannot be resolved.
  - `cycle-detected`: combining template edges with existing user edges would create a scope or management cycle.

There is **no force-overwrite flag** in R1. To resolve a conflict, the user either binds a different participant/scope or edits the organization explicitly before re-previewing.

### 5. Where templates live and proposed `@conductable/api-v1/organization` surface

- **Package ownership (ADR-0003, ADR-0005)**:
  - Built-in template definitions, strict validator, diff/conflict engine, and `applied_templates` SQLite table live in **`@conductable/organization`** (`packages/organization/src/domain/templates/` and `packages/organization/src/infra/sqlite.ts` forward migration with pre-migration verified backup).
  - `@conductable/bundle` does not duplicate template logic in config files; it activates `@conductable/organization`, which exposes template operations through `BoundClientV1.organization`.
- **Proposed additive `@conductable/api-v1/organization` additions (coordinator-owned)**:
  - New file `packages/api-v1/src/organization/templates.ts` (re-exported from `packages/api-v1/src/organization/index.ts`; additive-only, zero breaking changes to existing v1 types):
    - `TemplateId` (branded string) and `asTemplateId(raw)`
    - `OrganizationTemplateV1`, `TemplateRoleV1`, `TemplateScopeV1`, `TemplateGrantV1`, `TemplateReportRouteV1`, `TemplatePolicyRefsV1`, `TemplateRuntimeDefaultsV1`
    - `TemplateConflictCode`, `TemplateConflictV1`, `TemplateDiffEntryV1`
    - `TemplatePreviewInputV1`, `TemplatePreviewResultV1`
    - `ApplyTemplateInputV1`, `ApplyTemplateReceiptV1`, `AppliedTemplateRecordV1`, `TemplateListResultV1`
  - Additive queries on `OrganizationQueriesV1`:
    - `listTemplates: { readonly input: Record<string, never>; readonly output: TemplateListResultV1 }` (built-in templates + applied history)
    - `previewTemplate: { readonly input: TemplatePreviewInputV1; readonly output: TemplatePreviewResultV1 }`
  - Additive command on `OrganizationCommandsV1`:
    - `applyTemplate: { readonly input: ApplyTemplateInputV1; readonly output: ApplyTemplateReceiptV1 }`

### 6. Surface exposed for downstream E06 consumers (L8 scenario driver and L10 examples)

Once `@conductable/api-v1/organization` and `@conductable/organization` land:

- **L8 (E06 scenario driver)** consumes exclusively through `BoundClientV1.organization`:
  - `organization.query('listTemplates', {})` — verify built-in `personal-default` (rev 1) and `team-two-level-conductor` (rev 1) plus applied history after restart.
  - `organization.query('previewTemplate', { templateId, participantBindings?, providerBindings?, availableProviders?, availablePolicies? })` — verify diff, resolved participants/providers, idempotent re-preview, and explicit conflicts.
  - `organization.command('applyTemplate', { requestId, templateId, expectedRevision, planDigest, ... })` — apply atomically and verify `ApplyTemplateReceiptV1`.
  - Standard `organization.query('participants' | 'scopes' | 'relations' | 'grants', ...)` — verify persisted state and user edits survive host restart.
- **L10 (extension examples / third-party policy & client tarballs)** can:
  - Register a custom `AuthorityPolicyV1` (referenced by `policyRefs.authorityPolicyIds` in a template preview) via `OrganizationRegistryV1.register('policy', ...)`.
  - Call `listTemplates` / `previewTemplate` / `applyTemplate` from an independent custom client plugin through `BoundClientV1.organization` without importing `@conductable/organization` internals.

### 7. Security and authorization

- **Host-bound identity (ADR-0007 §§1–6)**: Neither `previewTemplate` nor `applyTemplate` accepts a caller/actor/owner field; identity comes strictly from `AccessPrincipalV1`.
- **Read authority on preview**: `previewTemplate` checks `organization.read` across affected scopes before inspecting existing entities so an unauthorized principal cannot enumerate participants, relations, or grants via conflict diffs (returns `FORBIDDEN`).
- **Per-edit commit authority on apply**: `applyTemplate` enforces the exact same authorization checks as `commit` on every generated `OrganizationEditV1`, including ADR-0007 §6 grant bounds (non-owners cannot self-escalate grants, cannot widen capabilities beyond their own covering allow grants, and cannot override explicit `deny` grants). Every allow/deny decision is written to `audit_entries`.
- **TOCTOU protection**: `applyTemplate` requires `expectedRevision` and `planDigest` from `previewTemplate`, failing closed with `CONFLICT` if organization state changed in between.
- **Standalone / org-absent fail closed**: Consistent with ADR-0007 §4, external ingress returns `UNAVAILABLE` when organization is absent.

### 8. Test plan

| Tier | File | Coverage |
| --- | --- | --- |
| Unit | `packages/organization/src/domain/templates.test.ts` | Schema validation, forbidden credential/script key rejection, cycle detection, diff/conflict computation, user-edit preservation, `planDigest` determinism. |
| Contract | `tests/contracts/organization-templates.test.ts` | `listTemplates`, `previewTemplate`, `applyTemplate` for `personal-default` and `team-two-level-conductor`; idempotent re-apply (`alreadyApplied: true`); user rename & extra entity preservation; explicit `CONFLICT` on manager/parent/grant/kind mismatch (never overwritten); `expectedRevision` / `planDigest` TOCTOU `CONFLICT`; participant/provider/policy ref resolution; non-owner grant escalation refusal (`FORBIDDEN` + audit); unauthorized preview refusal (`FORBIDDEN`). |
| Fake E2E | `tests/e2e/scenarios/e06-templates-extensions.test.ts` (L8) | Full E06 flow combining `personal-default` → `team-two-level-conductor` preview/apply/idempotence/conflict with L10's independent provider/policy/client extensions. |
| Real Host (L2) | `tests/host/storage/org-templates-restart.test.ts` | Real pinned DSH host (`0.4.1-alpha.1`) running `@conductable/session` + `@conductable/organization` with SQLite persistence: apply `team-two-level-conductor`, perform user edits (rename + extra grant), restart host, verify all template entities, `applied_templates` history, and user edits survive restart, and verify re-apply is idempotent without overwriting user edits. |

## Alternatives considered

1. **Store templates as YAML/JSON files in `@conductable/bundle` and apply via client-side `commit` loops**: Rejected. Splits validation, diffing, conflict detection, and `applied_templates` persistence across bundle/UI/CLI consumers, makes atomic `applied_templates` recording impossible without a second write, and would require every client (DSH UI, CLI, custom client plugin) to reimplement conflict logic.
2. **Allow a `forceOverwrite: true` flag on `applyTemplate`**: Rejected. Violates `spec p.25` and `E06` ("preserves user edits; conflicts are reported explicitly, never overwritten") and risks silently clobbering security-critical manager or `deny`-grant edits.
3. **Skip `applyTemplate` on `OrganizationCommandsV1` and expose only a helper in `@conductable/organization`**: Rejected. Violates ADR-0003 boundary rules for downstream consumers (`@conductable/ui`, custom clients, L8 E06 driver), which may only depend on `@conductable/api-v1` and interact through `BoundClientV1.organization`.

## Consequences

- Requires an additive coordinator-merged PR in `packages/api-v1/src/organization/` (`templates.ts` + `OrganizationQueriesV1` / `OrganizationCommandsV1` extensions) before `@conductable/organization` implementation begins.
- Requires one forward SQLite schema migration in `@conductable/organization` (`applied_templates` table), covered by the existing pre-migration verified backup and rollback path.
- Existing `commit`, `bindEndpoint`, `revoke`, and `ensureDefaultPersonalOrg()` behavior remains 100% unchanged and backward compatible.

## Evidence / revisit trigger

- Revisit only if R2 introduces remote template packs, versioned template upgrades with automated migrations, or a visual template editor (all explicitly out of scope for R1).
