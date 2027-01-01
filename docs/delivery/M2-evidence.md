# M2 Integration Candidate — Acceptance Evidence

Generated deterministically by `node tools/ic-build/cli.mjs` for `integration/m2`.

- Evidence index: [evidence-index.md](evidence-index.md)
- Row states: `M2: PASS` | `M2: NOT_VERIFIED` | `Out of M2 scope (wave 2)`
- Per-row mode rule (spec p.36): live-harness criteria (`PROV-01`, `PROV-02`, `PROV-03`, `MSG-03`) accept only `mode=real` (or `real-l3`) with live credentials; contract, security, and compatibility criteria (`ORG-*`, `AUTH-*`, `MSG-01`, `MSG-02`, `COMP-*`) accept only `mode=deterministic`; host-recovery criteria (`REC-01`, `REC-02`) accept `mode=scripted` or `mode=real` (`real-l3`). `mode=fake` is never accepted for `M2: PASS`.
- Provenance and completeness rules: every `M2: PASS` requires a clean-tree manifest (`gitDirty=false`) whose `conductableCommit` matches the candidate (or an ancestor separated only by `docs/delivery/**` commits), zero same-commit `FAIL` runs for that test ID (any failed same-commit run forces `M2: NOT_VERIFIED` and cites the failed run), and full criterion coverage (partial coverage renders as `M2: NOT_VERIFIED` naming what is proven vs missing).
- Wave-2 criteria are listed explicitly as `Out of M2 scope (wave 2)` and never counted as a pass. Any non-passing M2 outcome (`FAIL`, `BLOCKED`, `NOT_APPLICABLE`, dirty tree, stale commit, failed same-commit attempt, missing required mode, incomplete criterion coverage, or missing manifest) renders as `M2: NOT_VERIFIED` with the reason in Notes.

## R01: Three real, independent runtime providers

| Acceptance Criterion | Test ID | Command | Latest Artifact | Status | Notes / Reason |
| --- | --- | --- | --- | --- | --- |
| Real DSH provider session lifecycle, history, send/resume/interrupt, and approval round trip | `PROV-01` | `pnpm test:probes tests/probes/dsh/l3-dsh-real-model.test.ts` | `artifacts/evidence/PROV-01/2027-01-01T21-51-10-183Z-dsh-l3-real-model/manifest.json` | `M2: PASS` | run `2027-01-01T21-51-10-183Z-dsh-l3-real-model` (3f6dd43, mode=real); companion runs: `2027-01-01T21-50-12-783Z` |
| Real Codex provider active tool comms, session lifecycle, and approval round trip | `PROV-02` | `CONDUCTABLE_TEST_CODEX_HOME=<TEST_CODEX_HOME> pnpm test:probes tests/probes/codex/l3-interrupt-resume.test.ts` | `artifacts/evidence/PROV-02/2027-01-01T21-55-22-423Z-l3-interrupt-resume/manifest.json` | `M2: PASS` | run `2027-01-01T21-55-22-423Z-l3-interrupt-resume` (3f6dd43, mode=real); companion runs: `2027-01-01T21-50-25-205Z`, `2027-01-01T21-55-06-862Z-l3-approval-binding`, `2027-01-01T21-55-15-649Z-l3-restart-memory` |
| Real Claude Code provider native config, tools, approvals, defer/resume, and restart | `PROV-03` | `corepack pnpm@11.28.5 test:probes tests/probes/claude/prov-03.probes.test.ts` | `artifacts/evidence/PROV-03/2027-01-01T21-51-43-634Z-memory-after-restart/manifest.json` | `M2: NOT_VERIFIED` | proven: native session smoke (config + tools), interrupt, detach/resume, native approval round trip, reserved-to-created restart, memory recall after restart; missing: defer/resume (expires in M2 per T-L3-04) |
| Provider install/reload/uninstall isolation without stopping other owners sessions | `E01` | `pnpm test:e2e:fake` | — | `Out of M2 scope (wave 2)` | real three-provider E01 scenario in wave 2/R1 |

## R02: Organization: identities, scopes, relations, authority

| Acceptance Criterion | Test ID | Command | Latest Artifact | Status | Notes / Reason |
| --- | --- | --- | --- | --- | --- |
| Participant identity, binding epochs, and acyclic scope management | `ORG-01` | `corepack pnpm@11.28.5 test:contract` | `artifacts/evidence/ORG-01/2027-01-01T21-46-21-714Z/manifest.json`, `artifacts/evidence/ORG-02/2027-01-01T21-46-21-770Z/manifest.json` | `M2: PASS` | run `2027-01-01T21-46-21-714Z` (3f6dd43, mode=deterministic); also cites ORG-02 run `2027-01-01T21-46-21-770Z` |
| Independent reporting routes, deterministic resolution order, and dead-letter handling | `ORG-02` | `corepack pnpm@11.28.5 test:contract` | `artifacts/evidence/ORG-02/2027-01-01T21-46-21-770Z/manifest.json` | `M2: PASS` | run `2027-01-01T21-46-21-770Z` (3f6dd43, mode=deterministic) |
| Default personal organization creation and cross-group membership | `ORG-03` | `corepack pnpm@11.28.5 test:contract` | `artifacts/evidence/ORG-03/2027-01-01T21-46-21-648Z/manifest.json`, `artifacts/evidence/ORG-02/2027-01-01T21-46-21-770Z/manifest.json` | `M2: PASS` | run `2027-01-01T21-46-21-648Z` (3f6dd43, mode=deterministic); also cites ORG-02 run `2027-01-01T21-46-21-770Z` |
| Default-deny grants, explicit delegation, and temporary grant expiry | `AUTH-01` | `corepack pnpm@11.28.5 test:security` | `artifacts/evidence/AUTH-01/2027-01-01T21-46-23-647Z/manifest.json` | `M2: PASS` | run `2027-01-01T21-46-23-647Z` (3f6dd43, mode=deterministic) |
| Group/endpoint impersonation and revoked-binding rejection | `AUTH-02` | `corepack pnpm@11.28.5 test:security` | `artifacts/evidence/AUTH-02/2027-01-01T21-46-23-688Z/manifest.json` | `M2: NOT_VERIFIED` | Real channel ingress (Telegram/Discord) stays NOT_VERIFIED pending wave-2 channel adapters. |
| Standalone owner-only fail-closed policy when organization authority is absent | `AUTH-03` | `corepack pnpm@11.28.5 test:security` | `artifacts/evidence/AUTH-03/2027-01-01T21-46-23-731Z/manifest.json` | `M2: PASS` | run `2027-01-01T21-46-23-731Z` (3f6dd43, mode=deterministic) |
| End-to-end multi-level hierarchy (Root -> Lead -> Sublead -> Worker) and reporting | `E03` | `pnpm test:e2e:fake` | — | `Out of M2 scope (wave 2)` | E03 scenario pending packages/coordination in wave 2 |

## R03: Active, authenticated direct communication

| Acceptance Criterion | Test ID | Command | Latest Artifact | Status | Notes / Reason |
| --- | --- | --- | --- | --- | --- |
| Authenticated direct messaging with durable inbox/outbox and delivery states | `MSG-01` | `corepack pnpm@11.28.5 test:contract` | `artifacts/evidence/MSG-01/2027-01-01T21-46-21-655Z/manifest.json` | `M2: PASS` | run `2027-01-01T21-46-21-655Z` (3f6dd43, mode=deterministic) |
| Wakeup batching, cooldown, hop limit, budget, and IN_DOUBT reconciliation | `MSG-02` | `corepack pnpm@11.28.5 test:contract` | `artifacts/evidence/MSG-02/2027-01-01T21-46-21-741Z/manifest.json` | `M2: NOT_VERIFIED` | proven: IN_DOUBT parking on lost receipt, per-member batch settlement, bounded reconciliation with failure isolation; missing: cooldown, hop limit, budget |
| Three-harness active communication ring (DSH <-> Codex <-> Claude) without conductor relay | `MSG-03` | `pnpm test:probes tests/probes/ring/three-harness-ring.test.ts` | `artifacts/evidence/MSG-03/2027-01-01T21-54-13-444Z-live-three-harness-ring/manifest.json` | `M2: PASS` | run `2027-01-01T21-54-13-444Z-live-three-harness-ring` (3f6dd43, mode=real) |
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
| Group/endpoint impersonation and revoked-binding rejection | `AUTH-02` | `corepack pnpm@11.28.5 test:security` | `artifacts/evidence/AUTH-02/2027-01-01T21-46-23-688Z/manifest.json` | `M2: NOT_VERIFIED` | Real channel ingress (Telegram/Discord) stays NOT_VERIFIED pending wave-2 channel adapters. |
| End-to-end nested conductor escalation and two-human approval routing | `E04` | `pnpm test:e2e:fake` | — | `Out of M2 scope (wave 2)` | E04 scenario pending conductor and channels in wave 2 |
| Real Telegram and Discord channel adapters with two distinct human identities | `E04-channels` | `pnpm test:smoke:channels` | — | `Out of M2 scope (wave 2)` | channel adapters stubbed; dedicated test bots pending wave 2 |
| Personal and team organization templates with preserved user configuration | `E06` | `pnpm test:e2e:fake` | — | `Out of M2 scope (wave 2)` | templates and UI stubbed in M2 |

## R07: Versioned public API and extensibility

| Acceptance Criterion | Test ID | Command | Latest Artifact | Status | Notes / Reason |
| --- | --- | --- | --- | --- | --- |
| Independent external provider and policy example packages over api-v1 | `EXT-01` | `pnpm test:compat` | — | `Out of M2 scope (wave 2)` | examples/provider and examples/policy scaffolds in M2 |
| Independent external custom client example over authorized remote surface | `EXT-02` | `pnpm test:compat` | — | `Out of M2 scope (wave 2)` | examples/custom-client scaffold in M2 |
| Host support matrix alignment | `COMP-01` | `corepack pnpm test:compat` | `artifacts/evidence/COMP-03/2027-01-01T21-46-25-940Z/manifest.json` | `M2: PASS` | run `2027-01-01T21-46-25-940Z` (3f6dd43, mode=deterministic) |
| Frozen RC tarball compatibility without recompilation | `COMP-02` | `pnpm test:compat` | — | `Out of M2 scope (wave 2)` | awaiting first frozen RC candidate tarballs (R1 gate) |
| API-range negotiation rejects incompatible versions cleanly | `COMP-03` | `corepack pnpm test:compat` | `artifacts/evidence/COMP-03/2027-01-01T21-46-25-940Z/manifest.json` | `M2: NOT_VERIFIED` | proven: none; missing: incompatible apiRange negotiation refusal (host support matrix proof maps to COMP-01) |
| Personal and team organization templates with preserved user configuration | `E06` | `pnpm test:e2e:fake` | — | `Out of M2 scope (wave 2)` | templates and UI stubbed in M2 |
| Independent extension compatibility and API-range rejection across upgrades | `E07` | `pnpm test:compat` | — | `Out of M2 scope (wave 2)` | awaiting first frozen RC candidate tarballs in wave 2/R1 |

## R08: Recovery, security, audit and release gates

| Acceptance Criterion | Test ID | Command | Latest Artifact | Status | Notes / Reason |
| --- | --- | --- | --- | --- | --- |
| Real DSH host restart recovery order, generation fencing, and stale-approval expiration | `REC-01` | `pnpm test:host tests/host/recovery/rec-01-restart-order.test.ts` | `artifacts/evidence/REC-01/2027-01-01T21-48-11-597Z/manifest.json` | `M2: NOT_VERIFIED` | Narrower real-host restart checks passed (test-harness SQLite file copy (product backup path unverified), org/grants, provider ownership restore + stale-approval fence, native snapshot/resume reconcile, inbox recovery, sideEffects=1, gatedSideEffects=0). Full spec p.32 startup-gating order remains NOT_VERIFIED until observable startup gates exist for the messaging worker and automation layers. |
| Pre-migration SQLite backup, crash injection, and IN_DOUBT no-blind-resend | `REC-02` | `pnpm test:host tests/host/recovery/rec-02-crash-in-doubt.test.ts` | `artifacts/evidence/REC-02/2027-01-01T21-48-22-493Z/manifest.json` | `M2: NOT_VERIFIED` | proven: epoch rotation and stale approval rejection, IN_DOUBT side-effect count on SIGKILL crash; missing: pre-migration SQLite backup, multiple crash points, non-sleep no-blind-resend proof |
| Default-deny grants, explicit delegation, and temporary grant expiry | `AUTH-01` | `corepack pnpm@11.28.5 test:security` | `artifacts/evidence/AUTH-01/2027-01-01T21-46-23-647Z/manifest.json` | `M2: PASS` | run `2027-01-01T21-46-23-647Z` (3f6dd43, mode=deterministic) |
| Group/endpoint impersonation and revoked-binding rejection | `AUTH-02` | `corepack pnpm@11.28.5 test:security` | `artifacts/evidence/AUTH-02/2027-01-01T21-46-23-688Z/manifest.json` | `M2: NOT_VERIFIED` | Real channel ingress (Telegram/Discord) stays NOT_VERIFIED pending wave-2 channel adapters. |
| Standalone owner-only fail-closed policy when organization authority is absent | `AUTH-03` | `corepack pnpm@11.28.5 test:security` | `artifacts/evidence/AUTH-03/2027-01-01T21-46-23-731Z/manifest.json` | `M2: PASS` | run `2027-01-01T21-46-23-731Z` (3f6dd43, mode=deterministic) |
| Provider install/reload/uninstall isolation without stopping other owners sessions | `E01` | `pnpm test:e2e:fake` | — | `Out of M2 scope (wave 2)` | real three-provider E01 scenario in wave 2/R1 |
| End-to-end active multi-harness communication without conductor relay | `E02` | `pnpm test:e2e:fake` | — | `Out of M2 scope (wave 2)` | real three-provider E02 scenario in wave 2/R1 |
| End-to-end multi-level hierarchy (Root -> Lead -> Sublead -> Worker) and reporting | `E03` | `pnpm test:e2e:fake` | — | `Out of M2 scope (wave 2)` | E03 scenario pending packages/coordination in wave 2 |
| End-to-end nested conductor escalation and two-human approval routing | `E04` | `pnpm test:e2e:fake` | — | `Out of M2 scope (wave 2)` | E04 scenario pending conductor and channels in wave 2 |
| End-to-end host/provider crash recovery and safe reconciliation | `E05` | `pnpm test:e2e:fake` | — | `Out of M2 scope (wave 2)` | real-host E05 acceptance scenario in wave 2/R1 |
| Personal and team organization templates with preserved user configuration | `E06` | `pnpm test:e2e:fake` | — | `Out of M2 scope (wave 2)` | templates and UI stubbed in M2 |
| Independent extension compatibility and API-range rejection across upgrades | `E07` | `pnpm test:compat` | — | `Out of M2 scope (wave 2)` | awaiting first frozen RC candidate tarballs in wave 2/R1 |
| Clean-profile pack, install, activation, upgrade, and rollback on packaged Desktop host | `INSTALL-01` | `pnpm test:install` | — | `Out of M2 scope (wave 2)` | packaged Desktop acceptance in wave 2/R1 (M2 runs CLI staging-registry install smoke) |

## Supplementary checks (not counted in R01–R08 PASS totals)

| Check | Command | Latest Artifact | Status | Notes |
| --- | --- | --- | --- | --- |
| Public `@conductable/api-v1` browser safety and declaration portability | `corepack pnpm test:compat` | `artifacts/evidence/COMP-02/2027-01-01T21-46-28-378Z/manifest.json` | `Supplementary: PASS` | run `2027-01-01T21-46-28-378Z` (3f6dd43, mode=deterministic); informational only, not counted in R01–R08 PASS totals |
| Packed `@conductable/api-v1` dev round-trip and deep-import rejection | `corepack pnpm test:compat` | `artifacts/evidence/COMP-01/2027-01-01T21-46-27-585Z/manifest.json` | `Supplementary: PASS` | run `2027-01-01T21-46-27-585Z` (3f6dd43, devRoundTripStatus=PASS; frozen-RC baseline still pending); informational only, not counted in R01–R08 PASS totals |

## Known limits

Trade-offs recorded in `docs/assumptions.md` and `docs/assumptions/L*.md`:

| ID | Trade-off / Known Limit | Alternative Rejected | Source |
| --- | --- | --- | --- |
| `T-01` | Plain `tsc -b` output, no bundling (ADR-0001). | tsdown bundling: no benefit for host-resolved plugins, blurs `.d.ts`. | `docs/assumptions.md` |
| `T-02` | Boundary rules as one regex-based architecture test (ADR-0003). | dependency-cruiser: extra config/dependency. Computed import specifiers are not caught. | `docs/assumptions.md` |
| `T-03` | api-v1 subpaths ship only service keys + contract inventories until lanes define them. | Pre-writing full DTOs from the spec would freeze shapes before P0 evidence (spec p.16). | `docs/assumptions.md` |
| `T-L1-01` | `api-v1/common` includes a minimal zero-dependency semver comparator (`satisfiesApiRange`) and strict object validator instead of adding `semver`/`zod`. | Preserves `api-v1`'s zero-runtime-dependency boundary (`tests/architecture/boundaries.test.ts`); does not support prerelease or OR (`\|\|`) ranges. | `docs/assumptions/L1.md` |
| `T-L1-02` | `SessionRuntime.broadcast()` authorizes each subscriber asynchronously per event and isolates throwing subscribers with a warning log rather than propagating errors into provider `emit()`. | Keeps a single faulty subscriber from starving peers or breaking provider ingestion; under an async `AuthorityAdapterV1`, two events for one subscriber are not serialized by a per-subscriber queue. | `docs/assumptions/L1.md` |
| `T-L1-03` | `SqliteSessionRepository` uses per-write `BEGIN IMMEDIATE ... COMMIT` transactions with `INSERT OR IGNORE` atomic reservation, WAL mode, and `busy_timeout = 5000`, keeping `InMemorySessionRepository` for unit tests. | Avoids an external SQLite driver or ORM (uses Node's built-in `node:sqlite`) while preserving deterministic crash-free unit tests via the shared repository contract. | `docs/assumptions/L1.md` |
| `T-L1-04` | `SessionStartupGate` / `checkRecoverySideEffect` exposes the R08 startup order (`identity -> providers -> reconcile -> outbox`) as an explicit coordinator API instead of blocking Cordis plugin `apply()`. | Allows Cordis plugins and providers to register asynchronously via `ctx.inject` without deadlocking host startup. | `docs/assumptions/L1.md` |
| `T-L2-01` | `CodexRuntimeProvider` absorbs the `turn/start` → `turn/started` pre-activation window inside `executeInterrupt` with bounded backoff retry (`[25, 50, 100, 200]` ms) re-reading current session state before and after each delay, then returning an explicit error if exhausted. | Pushing the pre-activation race onto every caller and requiring callers to wait for a `turn/started` notification before invoking `interrupt` after `send` resolves. | `docs/assumptions/L2.md` |
| `T-L3-01` | `@conductable/provider-claude` `create()` allocates a UUID immediately, persists pre-turn identity in `<configDir>/conductable-pending-sessions.json` (rejecting with `UNAVAILABLE` if no durable profile dir is configured) or awaits bounded SDK `init` (else `IN_DOUBT` receipt), represents pre-turn sessions explicitly as `pending`, and pins that UUID as SDK `sessionId` on the first turn (`resume` only after native `init`). | Burning an LLM turn on empty `create()`, or returning `accepted` without durable persistence. | `docs/assumptions/L3.md` |
| `T-L3-02` | `<configDir>/conductable-pending-sessions.json` uses direct `writeFileSync` without file locking or atomic temp-file rename, and `readPendingSessions()` returns `[]` on corrupted JSON. | Adding lockfile/atomic-rename machinery for single-host M2 usage (revisit if concurrent host processes share one `CLAUDE_CONFIG_DIR`). | `docs/assumptions/L3.md` |
| `T-L3-03` | `streamSdkMessages()` preserves explicit SDK cancellation (`aborted_streaming` / `aborted_tools` / `interrupted`) when Claude Code `2.1.358` throws a trailing error after emitting the cancelled `result`, while letting all other errors propagate as `failed`/`in-doubt`. | Mapping any post-`interrupt()` throw to `interrupted`, which would misclassify process crashes or pipe errors. | `docs/assumptions/L3.md` |
| `T-L3-04` | Cross-process `PreToolUse` `defer` events are explicitly expired (`request.closed` with `status: 'expired'`) in M2 rather than persisting a durable decision queue. | Shipping a partial durable defer store before Wave 2 decision persistence exists. | `docs/assumptions/L3.md` |
| `T-L4-01` | `@conductable/provider-dsh` consumes documented DSH host services through a structural `DshHostPort` (`createCordisDshHostPort(ctx)`) rather than adding extra `@deepseek-ai/dsh-*` compile-time peer packages. | Keeps compile-time host coupling minimal (A-05), imports zero private upstream symbols, and enables deterministic fake-port unit/contract tests (`CODE_STYLE` §13); revisit if upstream ships a single stable public `@deepseek-ai/dsh-plugin-api` types package. | `docs/assumptions/L4.md` |
| `T-L5-01` | Profile-local `node:sqlite` per package with `PRAGMA user_version` migrations (ADR-0005). | DSH `ctx.storageDomain`: KV-only (no multi-table transactions, secondary unique constraints, or SQL CAS) and `storage-sqlite` is not mounted by default in `dsh-base`. | `docs/assumptions/L5.md` |
| `T-L5-02` | `organization.revoke` checks root-scope `organization.revoke` authorization (inherited from M2 baseline). | Target-scope revocation checks; deferred as a post-M2 policy refinement to keep M2 authorization semantics minimal and consistent. | `docs/assumptions/L5.md` |
| `T-L5-03` | Pre-migration `*.bak` files created by `createVerified*Backup` are retained with timestamp + random suffixes and not auto-pruned. | Automatic backup deletion/rotation; deferred to R1 backup retention and operator lifecycle policy (R08) so operators can always inspect or restore prior snapshots. | `docs/assumptions/L5.md` |
| `T-L5-04` | `tests/host/storage/org-messaging-restart-plugin.mjs` exercises the scoped `messaging.send` grant during seed and verifies participant, binding authentication, and inbox persistence after restart. | Editing `tests/host/storage/*` outside package scope in a follow-up PR; post-restart grant re-check is tracked for the next host storage suite update. | `docs/assumptions/L5.md` |
| `T-L5-05` | L1 contract tests (`tests/contracts/agent-tools.test.ts`) verify the three-harness ring deterministically over real spawned `mcp-stdio` bridges and the DSH native tool adapter; live three-model MSG-03 verification runs separately in L3 probes (`tests/probes/ring/`). | Requiring live API credentials in L1/CI gates. | `docs/assumptions/L5.md` |
| `T-L5-06` | `DeliveryWorker.processOnce` / `reconcileInDoubt` and `MessagingRuntime` / `OrganizationRuntime` event subscribers isolate per-item exceptions (retaining `IN_DOUBT` for deliveries and continuing scans/notifications). | Letting one failing transport, reconcile call, or subscriber crash the host worker loop or starve unrelated deliveries/subscribers. | `docs/assumptions/L5.md` |
| `T-L5-07` | `DeliveryWorker` uses a structural optional `confirmSettled?(deliveryIds)` post-commit cleanup hook on `EndpointTransportV1` rather than extending `@conductable/api-v1/messaging` during M2. | Expanding `@conductable/api-v1/messaging` mid-M2; transports without the optional hook continue to work unchanged. | `docs/assumptions/L5.md` |
| `T-L8-01` | Each runtime e2e suite defines small, targeted `EndpointTransportV1` stubs inline instead of sharing one configurable mock-transport library. | A shared configurable mock transport would hide fault-injection semantics (pre-I/O state capture, mid-batch rollback hooks, raw error payloads) behind flags and risk masking regressions. | `docs/assumptions/L8.md` |
| `T-L8-02` | `FaultInjectingSessionRepository` (`tests/e2e/runtime/crash-matrix/harness.ts`) subclasses `InMemorySessionRepository` and overrides only `putLedger` for one-shot crash injection. | A full delegating proxy around `SessionRepository` breaks whenever new repository methods are added; subclassing inherits repository evolution automatically. | `docs/assumptions/L8.md` |
| `T-L9-01` | `scripts/test-install.mjs` implements a minimal zero-dependency Node `http` staging registry inline instead of adding Verdaccio as a devDependency. | Avoids adding a heavy third-party registry server to `package.json` and keeps `INSTALL-01` fast and self-contained. | `docs/assumptions/L9.md` |
