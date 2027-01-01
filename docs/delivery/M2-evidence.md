# M2 Integration Candidate — Acceptance Evidence

Generated deterministically by `node tools/ic-build/cli.mjs` for `integration/m2`.

- Evidence index: [evidence-index.md](evidence-index.md)
- Row states: `M2: PASS` | `M2: NOT_VERIFIED` | `Out of M2 scope (wave 2)`
- Wave-2 criteria are listed explicitly as `Out of M2 scope (wave 2)` and never counted as a pass. Any non-passing M2 outcome (`FAIL`, `BLOCKED`, `NOT_APPLICABLE`, stale commit, non-real mode, or missing manifest) is rendered as `M2: NOT_VERIFIED` with the original status and reason in Notes.

## R01: Three real, independent runtime providers

| Acceptance Criterion | Test ID | Command | Latest Artifact | Status | Notes / Reason |
| --- | --- | --- | --- | --- | --- |
| Real DSH provider session lifecycle, history, send/resume/interrupt, and approval round trip | `PROV-01` | `pnpm test:smoke:dsh` | — | `M2: NOT_VERIFIED` | no release-candidate manifest under artifacts/evidence/PROV-01/ |
| Real Codex provider active tool comms, session lifecycle, and approval round trip | `PROV-02` | `pnpm test:smoke:codex` | — | `M2: NOT_VERIFIED` | isolated test-home login pending (CONDUCTABLE_TEST_CODEX_HOME) |
| Real Claude Code provider native config, tools, approvals, defer/resume, and restart | `PROV-03` | `pnpm test:smoke:claude` | — | `M2: NOT_VERIFIED` | no release-candidate manifest under artifacts/evidence/PROV-03/ |
| Provider install/reload/uninstall isolation without stopping other owners sessions | `E01` | `pnpm test:e2e:fake` | — | `Out of M2 scope (wave 2)` | real three-provider E01 scenario in wave 2/R1 |

## R02: Organization: identities, scopes, relations, authority

| Acceptance Criterion | Test ID | Command | Latest Artifact | Status | Notes / Reason |
| --- | --- | --- | --- | --- | --- |
| Participant identity, binding epochs, and acyclic scope management | `ORG-01` | `pnpm test:contract` | — | `M2: NOT_VERIFIED` | pending evidence manifest (L5) |
| Independent reporting routes, deterministic resolution order, and dead-letter handling | `ORG-02` | `pnpm test:contract` | — | `M2: NOT_VERIFIED` | pending evidence manifest (L5) |
| Default personal organization creation and cross-group membership | `ORG-03` | `pnpm test:contract` | — | `M2: NOT_VERIFIED` | pending evidence manifest (L5) |
| Default-deny grants, explicit delegation, and temporary grant expiry | `AUTH-01` | `pnpm test:security` | — | `M2: NOT_VERIFIED` | pending evidence manifest (L5) |
| Group/endpoint impersonation and revoked-binding rejection | `AUTH-02` | `pnpm test:security` | — | `M2: NOT_VERIFIED` | pending evidence manifest (L5); channel ingress in wave 2 |
| Standalone owner-only fail-closed policy when organization authority is absent | `AUTH-03` | `pnpm test:security` | — | `M2: NOT_VERIFIED` | pending evidence manifest (L5) |
| End-to-end multi-level hierarchy (Root -> Lead -> Sublead -> Worker) and reporting | `E03` | `pnpm test:e2e:fake` | — | `Out of M2 scope (wave 2)` | E03 scenario pending packages/coordination in wave 2 |

## R03: Active, authenticated direct communication

| Acceptance Criterion | Test ID | Command | Latest Artifact | Status | Notes / Reason |
| --- | --- | --- | --- | --- | --- |
| Authenticated direct messaging with durable inbox/outbox and delivery states | `MSG-01` | `pnpm test:contract` | — | `M2: NOT_VERIFIED` | pending evidence manifest (L5) |
| Wakeup batching, cooldown, hop limit, budget, and IN_DOUBT reconciliation | `MSG-02` | `pnpm test:contract` | — | `M2: NOT_VERIFIED` | pending evidence manifest (L5) |
| Three-harness active communication ring (DSH <-> Codex <-> Claude) without conductor relay | `MSG-03` | `pnpm test:probes` | — | `M2: NOT_VERIFIED` | isolated test-home login pending (Codex/Claude live credentials) |
| End-to-end active multi-harness communication without conductor relay | `E02` | `pnpm test:e2e:fake` | — | `Out of M2 scope (wave 2)` | real three-provider E02 scenario in wave 2/R1 |

## R04: Tasks distinct from execution

| Acceptance Criterion | Test ID | Command | Latest Artifact | Status | Notes / Reason |
| --- | --- | --- | --- | --- | --- |
| Distinct Task, Assignment, Run, Attempt, and Turn lifecycle | `TASK-01` | `pnpm test:contract` | — | `Out of M2 scope (wave 2)` | packages/coordination stubbed in M2 |
| Exclusive atomic CAS claim and collaborative assignments with active lease | `TASK-02` | `pnpm test:contract` | — | `Out of M2 scope (wave 2)` | packages/coordination stubbed in M2 |
| Explicit task completion with evidence and scoped cross-team task grants | `TASK-03` | `pnpm test:contract` | — | `Out of M2 scope (wave 2)` | packages/coordination stubbed in M2 |
| End-to-end multi-level hierarchy (Root -> Lead -> Sublead -> Worker) and reporting | `E03` | `pnpm test:e2e:fake` | — | `Out of M2 scope (wave 2)` | E03 scenario pending packages/coordination in wave 2 |

## R05: Decisions, escalation and nested conductors

| Acceptance Criterion | Test ID | Command | Latest Artifact | Status | Notes / Reason |
| --- | --- | --- | --- | --- | --- |
| Nested ordinary DSH session conductors with serial escalation keeping original Decision ID | `DEC-01` | `pnpm test:contract` | — | `Out of M2 scope (wave 2)` | packages/conductor stubbed in M2 |
| Multiple human decision makers routed by domain with revision CAS | `DEC-02` | `pnpm test:contract` | — | `Out of M2 scope (wave 2)` | packages/coordination and packages/conductor stubbed in M2 |
| Decision bound to live native request ID, action digest, and session generation | `DEC-03` | `pnpm test:contract` | — | `Out of M2 scope (wave 2)` | packages/coordination stubbed in M2 |
| End-to-end nested conductor escalation and two-human approval routing | `E04` | `pnpm test:e2e:fake` | — | `Out of M2 scope (wave 2)` | E04 scenario pending conductor and channels in wave 2 |

## R06: Human endpoints and modes

| Acceptance Criterion | Test ID | Command | Latest Artifact | Status | Notes / Reason |
| --- | --- | --- | --- | --- | --- |
| Group/endpoint impersonation and revoked-binding rejection | `AUTH-02` | `pnpm test:security` | — | `M2: NOT_VERIFIED` | pending evidence manifest (L5); channel ingress in wave 2 |
| End-to-end nested conductor escalation and two-human approval routing | `E04` | `pnpm test:e2e:fake` | — | `Out of M2 scope (wave 2)` | E04 scenario pending conductor and channels in wave 2 |
| Real Telegram and Discord channel adapters with two distinct human identities | `E04-channels` | `pnpm test:smoke:channels` | — | `Out of M2 scope (wave 2)` | channel adapters stubbed; dedicated test bots pending wave 2 |
| Personal and team organization templates with preserved user configuration | `E06` | `pnpm test:e2e:fake` | — | `Out of M2 scope (wave 2)` | templates and UI stubbed in M2 |

## R07: Versioned public API and extensibility

| Acceptance Criterion | Test ID | Command | Latest Artifact | Status | Notes / Reason |
| --- | --- | --- | --- | --- | --- |
| Independent external provider and policy example packages over api-v1 | `EXT-01` | `pnpm test:compat` | — | `Out of M2 scope (wave 2)` | examples/provider and examples/policy scaffolds in M2 |
| Independent external custom client example over authorized remote surface | `EXT-02` | `pnpm test:compat` | — | `Out of M2 scope (wave 2)` | examples/custom-client scaffold in M2 |
| Host support matrix and api-v1 public/browser consumer compatibility gate | `COMP-01` | `pnpm test:compat` | — | `M2: NOT_VERIFIED` | pending evidence manifest (L6) |
| Frozen RC tarball compatibility without recompilation | `COMP-02` | `pnpm test:compat` | — | `Out of M2 scope (wave 2)` | awaiting first frozen RC candidate tarballs (R1 gate) |
| API-range negotiation rejects incompatible versions cleanly | `COMP-03` | `pnpm test:compat` | — | `M2: NOT_VERIFIED` | pending evidence manifest (L6) |
| Personal and team organization templates with preserved user configuration | `E06` | `pnpm test:e2e:fake` | — | `Out of M2 scope (wave 2)` | templates and UI stubbed in M2 |
| Independent extension compatibility and API-range rejection across upgrades | `E07` | `pnpm test:compat` | — | `Out of M2 scope (wave 2)` | awaiting first frozen RC candidate tarballs in wave 2/R1 |

## R08: Recovery, security, audit and release gates

| Acceptance Criterion | Test ID | Command | Latest Artifact | Status | Notes / Reason |
| --- | --- | --- | --- | --- | --- |
| Real DSH host restart recovery order, generation fencing, and stale-approval expiration | `REC-01` | `pnpm test:host` | — | `M2: NOT_VERIFIED` | no release-candidate manifest under artifacts/evidence/REC-01/ |
| Pre-migration SQLite backup, crash injection, and IN_DOUBT no-blind-resend | `REC-02` | `pnpm test:host` | — | `M2: NOT_VERIFIED` | no release-candidate manifest under artifacts/evidence/REC-02/ |
| Default-deny grants, explicit delegation, and temporary grant expiry | `AUTH-01` | `pnpm test:security` | — | `M2: NOT_VERIFIED` | pending evidence manifest (L5) |
| Group/endpoint impersonation and revoked-binding rejection | `AUTH-02` | `pnpm test:security` | — | `M2: NOT_VERIFIED` | pending evidence manifest (L5); channel ingress in wave 2 |
| Standalone owner-only fail-closed policy when organization authority is absent | `AUTH-03` | `pnpm test:security` | — | `M2: NOT_VERIFIED` | pending evidence manifest (L5) |
| Provider install/reload/uninstall isolation without stopping other owners sessions | `E01` | `pnpm test:e2e:fake` | — | `Out of M2 scope (wave 2)` | real three-provider E01 scenario in wave 2/R1 |
| End-to-end active multi-harness communication without conductor relay | `E02` | `pnpm test:e2e:fake` | — | `Out of M2 scope (wave 2)` | real three-provider E02 scenario in wave 2/R1 |
| End-to-end multi-level hierarchy (Root -> Lead -> Sublead -> Worker) and reporting | `E03` | `pnpm test:e2e:fake` | — | `Out of M2 scope (wave 2)` | E03 scenario pending packages/coordination in wave 2 |
| End-to-end nested conductor escalation and two-human approval routing | `E04` | `pnpm test:e2e:fake` | — | `Out of M2 scope (wave 2)` | E04 scenario pending conductor and channels in wave 2 |
| End-to-end host/provider crash recovery and safe reconciliation | `E05` | `pnpm test:e2e:fake` | — | `Out of M2 scope (wave 2)` | real-host E05 acceptance scenario in wave 2/R1 |
| Personal and team organization templates with preserved user configuration | `E06` | `pnpm test:e2e:fake` | — | `Out of M2 scope (wave 2)` | templates and UI stubbed in M2 |
| Independent extension compatibility and API-range rejection across upgrades | `E07` | `pnpm test:compat` | — | `Out of M2 scope (wave 2)` | awaiting first frozen RC candidate tarballs in wave 2/R1 |
| Clean-profile pack, install, activation, upgrade, and rollback on packaged Desktop host | `INSTALL-01` | `pnpm test:install` | — | `Out of M2 scope (wave 2)` | packaged Desktop acceptance in wave 2/R1 (M2 runs CLI staging-registry install smoke) |

## Known limits

Trade-offs recorded in `docs/assumptions.md` and `docs/assumptions/L*.md`:

| ID | Trade-off / Known Limit | Alternative Rejected | Source |
| --- | --- | --- | --- |
| `T-01` | Plain `tsc -b` output, no bundling (ADR-0001). | tsdown bundling: no benefit for host-resolved plugins, blurs `.d.ts`. | `docs/assumptions.md` |
| `T-02` | Boundary rules as one regex-based architecture test (ADR-0003). | dependency-cruiser: extra config/dependency. Computed import specifiers are not caught. | `docs/assumptions.md` |
| `T-03` | api-v1 subpaths ship only service keys + contract inventories until lanes define them. | Pre-writing full DTOs from the spec would freeze shapes before P0 evidence (spec p.16). | `docs/assumptions.md` |
| `T-L1-01` | `api-v1/common` includes a minimal zero-dependency semver comparator (`satisfiesApiRange`) and strict object validator instead of adding `semver`/`zod`. | Preserves `api-v1`'s zero-runtime-dependency boundary (`tests/architecture/boundaries.test.ts`); does not support prerelease or OR (`\|\|`) ranges. | `docs/assumptions/L1.md` |
| `T-L3-01` | `@conductable/provider-claude` `create()` allocates a UUID immediately, persists pre-turn identity in `<configDir>/conductable-pending-sessions.json` (rejecting with `UNAVAILABLE` if no durable profile dir is configured) or awaits bounded SDK `init` (else `IN_DOUBT` receipt), represents pre-turn sessions explicitly as `pending`, and pins that UUID as SDK `sessionId` on the first turn (`resume` only after native `init`). | Burning an LLM turn on empty `create()`, or returning `accepted` without durable persistence. | `docs/assumptions/L3.md` |
| `T-L4-01` | `@conductable/provider-dsh` consumes documented DSH host services through a structural `DshHostPort` (`createCordisDshHostPort(ctx)`) rather than adding extra `@deepseek-ai/dsh-*` compile-time peer packages. | Keeps compile-time host coupling minimal (A-05), imports zero private upstream symbols, and enables deterministic fake-port unit/contract tests (`CODE_STYLE` §13); revisit if upstream ships a single stable public `@deepseek-ai/dsh-plugin-api` types package. | `docs/assumptions/L4.md` |
| `T-L5-01` | Profile-local `node:sqlite` per package with `PRAGMA user_version` migrations (ADR-0005). | DSH `ctx.storageDomain`: KV-only (no multi-table transactions, secondary unique constraints, or SQL CAS) and `storage-sqlite` is not mounted by default in `dsh-base`. | `docs/assumptions/L5.md` |
| `T-L5-02` | `organization.revoke` checks root-scope `organization.revoke` authorization (inherited from M2 baseline). | Target-scope revocation checks; deferred as a post-M2 policy refinement to keep M2 authorization semantics minimal and consistent. | `docs/assumptions/L5.md` |
| `T-L5-03` | Pre-migration `*.bak` files created by `createVerified*Backup` are retained with timestamp + random suffixes and not auto-pruned. | Automatic backup deletion/rotation; deferred to R1 backup retention and operator lifecycle policy (project policy) so operators can always inspect or restore prior snapshots. | `docs/assumptions/L5.md` |
| `T-L5-04` | `tests/host/storage/org-messaging-restart-plugin.mjs` exercises the scoped `messaging.send` grant during seed and verifies participant, binding authentication, and inbox persistence after restart. | Editing `tests/host/storage/*` outside L5 ownership in a cleanup PR; post-restart grant re-check is tracked for the next host storage suite update. | `docs/assumptions/L5.md` |
| `T-L5-05` | L1 contract tests (`tests/contracts/agent-tools.test.ts`) verify the three-harness ring deterministically over real spawned `mcp-stdio` bridges and the DSH native tool adapter; live three-model MSG-03 verification runs separately in L3 probes (`tests/probes/ring/`). | Requiring live API credentials in L1/CI gates (forbidden by project evidence policy). | `docs/assumptions/L5.md` |
| `T-L9-01` | `scripts/test-install.mjs` implements a minimal zero-dependency Node `http` staging registry inline instead of adding Verdaccio as a devDependency. | Avoids adding a heavy third-party registry server to `package.json` and keeps `INSTALL-01` fast and self-contained. | `docs/assumptions/L9.md` |
