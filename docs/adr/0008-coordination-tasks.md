# ADR-0008: Coordination tasks, assignments, runs, attempts and E03 contract (`@conductable/coordination`)

Status: **Proposed** (Wave-2 design; no package code yet)  
Owner approval: required for `@conductable/api-v1` contract additions and open questions (§Open questions)  
Scope: `packages/coordination`, `@conductable/api-v1/coordination`, `@conductable/api-v1/access` — **R04** (`TASK-01`..`TASK-03`, `E03`; `spec pp.12-15, 27, 36-37`). R05 decisions and escalation share `@conductable/coordination` (`spec p.12`) and will be specified in a companion ADR without changing the R04 model below.

## Context

`spec p.13` and `spec p.27` establish R04: tasks are temporary organizational overlays while execution state is an independent fact. A harness turn completing must never close a task, concurrent exclusive claims must serialize atomically, collaborative work must support multiple explicit assignments, retries must be bounded and auditable (never blind when uncertain), and cross-team task grants must stay scoped to the task and its expiry without mutating native organization lineage.

Currently `packages/coordination` and `packages/api-v1/src/coordination/index.ts` are W0 scaffolds. This ADR defines the Wave-2 v1 contract, package boundaries, failure/restart semantics, security model, and verification plan for R04 before implementation starts.

## Decision

### 1. Public contract in `@conductable/api-v1`

No package or contract major-version change (owner decision D298; ADR-0007 §10). `@conductable/api-v1/coordination` keeps `COORDINATION_SERVICE_KEY = 'conductableCoordinationV1'` and `apiVersion: '1.0.0'`; once frozen for public R1 (ADR-0004), changes are additive-only.

#### Additions to `@conductable/api-v1/access`
- `BoundClientV1`: add `readonly coordination: CoordinationClientV1` (returns `UNAVAILABLE` when `@conductable/coordination` is not registered; returns `FORBIDDEN` and ends subscriptions immediately once the principal is invalidated, per ADR-0007 §5).
- `BoundViewProviderV1`: add `{ readonly kind: 'coordination'; open(principal: AccessPrincipalV1): CoordinationClientV1 }`.
- `AuthorityRequestV1`: add coordination operations `coordination.task.{read,create,delegate,claim,complete,cancel}`, `coordination.run.{start,retry}`, and `coordination.report.submit`, evaluated by `AuthorityAdapterV1.authorize(...)` over target `scopeId` and `taskId`.

#### Additions to `@conductable/api-v1/coordination`
All DTOs are JSON-serializable, carry ISO-8601 `IsoTimestamp` fields and integer `revision` counters, and contain no live handles or secrets (ADR-0007 §10).

- **Branded IDs:** `TaskId`, `AssignmentId`, `RunId`, `AttemptId`, `ReportId`, `LeaseId` (`DecisionId` reserved for R05).
- **Distinct domain records (`spec p.27`):**
  - `TaskRecordV1`: `id`, `scopeId`, `requester: ParticipantId`, `owner: ParticipantId`, `parentTaskId?: TaskId`, `title`, `goal`, `mode: 'exclusive' | 'collaborative'`, `completionCriteria` (structured criteria + `requiresReviewer: boolean`), `reportRoutes: readonly ParticipantId[]`, `state: 'open' | 'active' | 'completed' | 'cancelled'`, `completionEvidence?: EvidenceRefV1`, `revision`, `createdAt`, `updatedAt`.
  - `AssignmentRecordV1`: `id`, `taskId`, `participantId`, `mode: 'exclusive' | 'collaborative'`, `state: 'offered' | 'claimed' | 'active' | 'completed' | 'released' | 'cancelled'`, `grantId?: GrantId`, `leaseId?: LeaseId`, `revision`, `createdAt`, `updatedAt`.
  - `ExecutionLeaseV1`: `leaseId`, `sessionRef`, `assignmentId`, `runId`, `attemptId`, `providerGeneration: number`, `acquiredAt`, `expiresAt`. Enforces at most one active execution lease per `SessionRef` (`spec p.27`).
  - `RunRecordV1`: `id`, `taskId`, `assignmentId`, `sessionRef`, `state: 'pending' | 'running' | 'completed' | 'failed' | 'in-doubt' | 'cancelled'`, `maxAttempts: number`, `attemptCount: number`, `resultRef?: EvidenceRefV1`, `revision`, `createdAt`, `updatedAt`.
  - `AttemptRecordV1`: `id`, `runId`, `index: number`, `state: 'running' | 'completed' | 'failed' | 'in-doubt' | 'cancelled'`, `reason: string`, `evidence?: EvidenceRefV1`, `commandIds: readonly RequestId[]`, `turnRefs: readonly ExecutionRef[]`, `startedAt`, `endedAt?`.
  - `TaskReportRecordV1`: `id`, `taskId`, `assignmentId?`, `runId?`, `attemptId?`, `author: ParticipantId`, `recipients: readonly ParticipantId[]`, `scopeId`, `summary`, `evidence?: EvidenceRefV1`, `deliveryStatus: 'queued' | 'delivered' | 'stored-only'`, `createdAt`.
- **Identity-free `CoordinationClientV1`:** No request payload carries `requester`, `actor`, `owner`, or `author`; the host stamps caller identity from `AccessPrincipalV1`.
  - **Queries** (pure reads, never wake agents; paginated via `PageQueryV1` → `PageV1<T>`): `getTask`, `listTasks`, `listAssignments`, `listRuns`, `listAttempts`, `listReports`, `getSessionLease`.
  - **Commands** (all take `requestId: RequestId`, return `Promise<ResultV1<CommandReceiptV1<...>>>`, idempotent via command ledger):
    - `createTask` — creates a task (`requester` stamped from principal).
    - `delegate` — creates an `AssignmentRecordV1` (`exclusive` or `collaborative`) and, when targeting a participant outside the task's team/scope, requests a task-scoped temporary grant in `@conductable/organization` (`taskId` + `expiresAt`, `spec p.27`).
    - `claimAssignment` — atomic CAS claim for `exclusive` tasks (at most one active claimed assignment per task); explicit multi-participant accept for `collaborative` tasks.
    - `startRun` — acquires the per-session `ExecutionLeaseV1`, creates `RunRecordV1` + `AttemptRecordV1` (`index: 1`).
    - `attachTurn` / `recordAttemptOutcome` — links harness `ExecutionRef` (`Turn`) and `commandIds` onto an `AttemptRecordV1` and updates Attempt/Run state; **never** transitions `TaskRecordV1.state` to `'completed'`.
    - `retryAttempt` — allocates a new `AttemptId` (`index + 1`) with required `reason` and `evidence`; rejects with `CONFLICT` if `attemptCount >= maxAttempts` and rejects with `IN_DOUBT` if the prior attempt is `'in-doubt'` (`spec p.27`).
    - `submitReport` — records `TaskReportRecordV1` and routes it to `TaskRecordV1.reportRoutes` (plus any explicit authorized recipients) without altering organization management/reporting edges.
    - `completeTask` — requires `expectedRevision` (CAS) and non-empty `evidence` (and reviewer evidence when `completionCriteria.requiresReviewer` is true); marks task `'completed'`, closes open assignments, and enqueues revocation of all task-scoped grants.
    - `cancelTask` — requires `expectedRevision` and `reason`; marks task `'cancelled'`, releases active leases, and enqueues revocation of all task-scoped grants.
  - **Subscriptions:** `subscribe(filter, listener): Disposer` delivering typed `CoordinationEventV1` records (ordered per task/run); terminated immediately on principal invalidation.
- **Registration SPI (`CoordinationRegistryV1` under `COORDINATION_SERVICE_KEY`):**
  - `register('reportingPolicy', policy): Disposer` (custom report-routing/validation policy without modifying core; `spec p.14`).
  - Reserves `'escalationPolicy'` for R05.

### 2. Package boundaries and dependencies

- **Compile-time (`tests/architecture/boundaries.test.ts`, ADR-0003):** `@conductable/coordination` depends **only** on `@conductable/api-v1` (with `@deepseek-ai/cordis` as `peerDependency` + exact `devDependency`). No imports of `@conductable/session`, `@conductable/organization`, `@conductable/messaging`, or provider packages.
- **Runtime collaboration via Cordis `inject`:**
  - `ACCESS_SERVICE_KEY` (`conductableAccessV1`) — registers the `'coordination'` bound view provider.
  - `SESSION_SERVICE_KEY` (`conductableSessionV1`) — observes `session.observed` / `turn.completed` / `provider.resyncRequired` events to correlate `ExecutionRef`s and reconcile active leases/attempts after restart.
  - `ORGANIZATION_SERVICE_KEY` (`conductableOrganizationV1`) — issues and revokes task-scoped temporary grants and resolves scope/participant visibility through `AuthorityAdapterV1`.
  - `MESSAGING_SERVICE_KEY` (`conductableMessagingV1`, optional) — delivers `TaskReportRecordV1` notifications along independent `reportRoutes` via durable inbox/outbox. Messaging does **not** depend on `@conductable/coordination` (`spec p.12`).
- **Data ownership (ADR-0005):** `@conductable/coordination` owns its own SQLite database under the isolated host data directory (`tasks`, `assignments`, `execution_leases`, `runs`, `attempts`, `task_reports`, `coordination_command_ledger`, `coordination_outbox`) with forward migrations and backup/rollback support. No cross-package table reads or writes.

### 3. Failure, concurrency and restart semantics

- **Transactional state + ledger + outbox (ADR-0005, ADR-0007 §7):** Every mutating command executes in one SQLite transaction: (1) authenticate & verify binding; (2) check command ledger by `(principalNamespace, requestId, canonicalPayloadDigest)`; (3) check authority & revision/CAS preconditions; (4) persist domain state, ledger receipt, and any outbox rows (`grant.revoke`, `report.deliver`); (5) run external calls (grant revocation, messaging send) only outside the transaction via the outbox worker.
- **Exclusive claim CAS:** Implemented as a single atomic SQLite constraint/conditional update (unique active assignment index per exclusive task + `revision` check). Concurrent `claimAssignment` calls produce exactly one `accepted` winner and `CONFLICT` for all other callers (`TASK-02`).
- **Per-session active execution lease:** Unique active lease index on `session_ref_id`. A second `startRun` against an already-leased session fails with `CONFLICT` until the active attempt completes, fails, is cancelled, or is fenced after restart.
- **Turn end vs. Task completion (`spec p.27`):** `turn.completed` updates the linked `AttemptRecordV1` (`turnRefs`, optional attempt state) and releases the lease once the attempt ends, but **never** completes the `TaskRecordV1`. A single `Run` may span multiple `Turn`s (`TASK-01`).
- **Host / provider restart reconciliation (`spec p.27, p.32`):** On startup or `provider.resyncRequired`:
  1. Fence stale `execution_leases` whose `providerGeneration` is older than the current provider generation or whose `expiresAt` has elapsed.
  2. Reconcile any `running` `Attempt` / `Run` against `session` state: if the linked session execution is confirmed terminated with a known result, record the terminal outcome; if the outcome is unknown (crash mid-turn or missing settlement), mark both Attempt and Run `'in-doubt'`.
  3. Block `retryAttempt` on any `'in-doubt'` Attempt (`IN_DOUBT`) until an authorized caller explicitly reconciles or cancels it — no blind retry (`TASK-03`).
  4. Drain pending `coordination_outbox` rows (`grant.revoke`, `report.deliver`) idempotently using stable `requestId`s.
- **Cross-team grant revocation:** `completeTask` and `cancelTask` atomically commit a `grant.revoke` outbox row for every active task grant. If the host restarts before revocation completes, the outbox worker retries idempotently on restart; the grant's hard `expiresAt` bounds exposure even if revocation is delayed (`spec p.27`).

### 4. Security

- **Host-bound identity (ADR-0007 §§1–5):** All operations go through `BoundClientV1.coordination`. Callers cannot specify or spoof `requester`, `owner`, `author`, or `participantId` for self-actions; bindings are verified on every query, command, and subscription, and revocation/epoch change invalidates clients and ends subscriptions immediately.
- **Organization absent (ADR-0007 §4, owner decision D300(d)):** Only the local owner credential authenticates; external ingress returns `UNAVAILABLE`.
- **Auth before ledger (ADR-0007 §7):** Caller authentication and binding validity run before ledger lookup; receipts are partitioned by principal namespace so one caller cannot probe or read another caller's `requestId`.
- **Bounded delegation & cross-team grants (`spec p.27`, ADR-0007 §6):** A delegator can only grant rights within its own authority, scoped strictly to `(taskId, scopeId, expiresAt)`. Grants never modify organization management or reporting trees and are revoked on task completion or cancellation.
- **No secrets in DTOs, ledgers, events, or prompts:** `EvidenceRefV1` carries structured identifiers, digests, and short summaries (never credentials, tokens, or raw secrets). Untrusted LLM output or user text never directly authorizes task completion, retry overrides, or grant changes (`spec p.26`).

### 5. Test plan

| Layer | Suite / File | Coverage & Acceptance IDs |
| --- | --- | --- |
| Architecture | `tests/architecture/boundaries.test.ts` | Enforces `@conductable/coordination` imports only `@conductable/api-v1` + `@deepseek-ai/cordis`. |
| Unit | `packages/coordination/src/**/*.test.ts` | State machines, exclusive CAS, collaborative assignments, per-session lease fencing, bounded retry + `in-doubt` block, SQLite migrations/backup/rollback. |
| Contract | `tests/contracts/coordination.test.ts` | **`TASK-01`** (turn end never closes task; explicit `completeTask` with evidence + revision CAS), **`TASK-02`** (concurrent exclusive claim → 1 winner + `CONFLICT`; collaborative multi-assignment + per-session lease), **`TASK-03`** (bounded auditable retry with new `AttemptId`/reason/evidence; `in-doubt` blocks blind retry; cross-team grant scoped & revoked on complete/cancel). |
| Security | `tests/security/coordination-security.test.ts` | Cross-principal ledger isolation, forged author/requester rejection, expired/revoked task grant denial, immediate subscription teardown on binding revocation. |
| E2E (fake) | `tests/e2e/e03-coordination.test.ts` | **`E03`** (`R02`/`R04`): 4-level `Root → Lead → Sublead → Worker` tree, cross-team task with temporary grant, exclusive + collaborative assignments, independent report routed across teams without mutating native org lineage, explicit completion with reviewer evidence, grant revocation verified. |
| Host (L2) | `tests/host/coordination/coordination.host.test.ts` | Real pinned DSH host (`0.4.1-alpha.1`) running `@conductable/coordination` + `session` + `organization` + `messaging` with SQLite persistence across host restart: active Run/Attempt → `in-doubt`, stale lease fenced, blind retry rejected, pending `grant.revoke` outbox drained (**`E05`** task recovery slice, `R08`). |

## Alternatives considered

- **Split `tasks` and `decisions` into separate packages now:** Rejected (`spec p.12` explicitly keeps tasks and decisions evolving together in `@conductable/coordination` for R1 to avoid premature package proliferation).
- **Model tasks as a workflow/DAG DSL or scheduler:** Rejected (`spec p.13` and `requirements/R04.yaml` list general workflow DSL and complex scheduling as explicit non-goals).
- **Auto-complete tasks on `turn.completed`:** Rejected (`spec p.27` explicitly forbids closing a task from turn completion; one Run can span multiple Turns and completion requires explicit evidence).

## Consequences

- `@conductable/api-v1/access` gains the `coordination` view slot on `BoundClientV1` and `BoundViewProviderV1`, requiring one small update in `@conductable/session`'s `AccessServiceV1` implementation (returning `UNAVAILABLE` when coordination is absent).
- `@conductable/messaging` remains independent of `@conductable/coordination`; coordination depends on messaging optionally at runtime for report delivery.
- R05 (`Decision` / escalation) will extend `@conductable/api-v1/coordination` and `@conductable/coordination` additively in a follow-up ADR without altering R04 tables or DTOs.

## Open questions for the owner

1. **Reviewer enforcement on `completeTask`:** When `completionCriteria.requiresReviewer` is true, should `@conductable/coordination` enforce in core that the `completeTask` principal (or attached reviewer evidence) is distinct from the task assignee, or leave that check to a registered policy?
2. **Grant-revocation timing on `completeTask` / `cancelTask`:** Should completion/cancellation commit immediately with durable outbox revocation (bounded by `expiresAt`), or attempt synchronous revocation first and fall back to the outbox only on transient failure?
3. **Execution lease TTL & renewal:** What default `ExecutionLeaseV1` TTL and heartbeat/renewal mechanism should Wave 2 use for long-running harness turns (e.g., renewable while the provider reports `activity: 'running'` on the same `providerGeneration`)?
4. **Report delivery when `@conductable/messaging` is absent:** In minimal/personal installations without `@conductable/messaging` (`spec p.12`), should `submitReport` persist the report locally with `deliveryStatus: 'stored-only'`, or reject cross-team report delivery with `UNAVAILABLE`?

## Evidence / revisit trigger

- **Revisit when:** Owner answers open questions 1–4, R05 decision ADR is drafted, or `TASK-01`..`TASK-03` / `E03` contract and host tests expose contract adjustments prior to R1 freeze (ADR-0004).
