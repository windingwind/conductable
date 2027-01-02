# ADRs

Status values: `Proposed` → `Accepted` / `Rejected` / `Superseded by NNNN`. An ADR records a technical
route; it is **not** owner approval for scope, package-boundary, public-compatibility, security-model or
release changes (AGENTS.md). Such ADRs carry `Owner approval: required` until a recorded approval
reference is added.

Template: Context · Decision · Alternatives considered · Consequences · Evidence / revisit trigger.

| ADR | Title | Status |
| --- | --- | --- |
| [0001](0001-repo-and-toolchain.md) | Repository layout and toolchain | Accepted |
| [0002](0002-dev-environments-and-isolation.md) | Development environments, pinning and isolation | Accepted |
| [0003](0003-boundary-enforcement.md) | Machine-enforced package boundaries | Accepted |
| [0004](0004-public-api-governance.md) | Public API v1 drafting and freeze procedure | Proposed |
| [0005](0005-storage.md) | Durable storage backend | Accepted |
| [0006](0006-tool-attachment.md) | Scoped tool attachment and credential isolation | Accepted (#20) |
| [0007](0007-host-bound-identity.md) | Host-bound identity, scoped authority and v1 contract alignment | Accepted (owner D298) |
| [0008](0008-e2e-scenario-drivers-and-evidence.md) | Wave-2 E01/E02/E05 scenario drivers and evidence-index integration | Implemented (Wave 2; §7 settled except R1 host pin) |
| [0009](0009-ui-and-extension-examples.md) | Wave-2 DSH UI, authorized remote surface, and extension examples | Proposed (owner approval required; Q-01/Q-05 partially settled by D316/D323) |
| [0010](0010-coordination-tasks.md) | Coordination tasks, assignments, runs, attempts and E03 contract | Implemented (Wave 2; owner approval pending for api-v1 freeze) |
| [0011](0011-conductor-and-decisions.md) | Conductor automation and Decisions (`packages/conductor`, R05 `DEC-01..03`) | Implemented (Wave 2; Q4 decided by D325 pending #254, Q5 settled in code; owner approval pending for api-v1 freeze) |
| [0012](0012-restart-recovery-order.md) | Real-host restart recovery order and observable startup gates (REC-01) | Implemented (Wave 2; REC-01 PASS on real host) |
| [0013](0013-channels-ingress-and-routing.md) | Channel adapters (Telegram, Discord, Feishu/Lark) — ingress, routing, and approval callbacks | Implemented (Wave 2; Feishu amended by D315; Q2/Q3/Q4 settled) |
| [0014](0014-install-upgrade-packaged-desktop.md) | Packaged DSH Desktop install, upgrade, and rollback gate (INSTALL-01) | Accepted (D316; Q3 hosted macOS CI pending) |
| [0015](0015-organization-templates.md) | Organization templates (`personal-default` and `team-two-level-conductor`, E06) | Implemented (Wave 2; owner approval pending for api-v1 freeze) |
