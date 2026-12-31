# L3 (wave 2) — Public API v1 (coordination) + `@conductable/coordination` + `@conductable/conductor`

Work package W4 · Requirements R04, R05, R08 (recovery/audit) · Spec pp.13, 27–28 · Acceptance
TASK-01..03, DEC-01..03, E03, E04 (decision part), E05 (task/decision recovery).
Builds on merged `session` contract (L1), `organization` + `messaging` (L5), ADR-0005 storage.

Process and quality: [lane rules](README.md) and [`docs/CODE_STYLE.md`](../CODE_STYLE.md) apply in full.

## Owns
`packages/api-v1/src/coordination/**`, `packages/coordination/**`, `packages/conductor/**`,
`tests/contracts/{coordination,conductor}*.test.ts`, `tests/security/{coordination,decision}*`,
`tests/integration/{coordination,conductor}/**`, `fixtures/traces/conductor/**`,
`docs/blockers/L3-*.md`, `docs/assumptions/L3.md`. `@conductable/provider-claude` remains yours
(ADR-0006 injection, fixes).

## M1 — coordination contract + domain (start now)
Define in `api-v1/coordination` (spec p.27–28 shapes; strict validation as in `api-v1/session`):
- Task (id, scopeId, requester, owner, mode, state, revision, reportRoutes, parentTask?, completion
  criteria), Assignment (exclusive | collaborative, lease?, state, revision), Run (assignmentId,
  sessionRef, state, resultRef?), Attempt (runId, index, state, commandIds, turnRefs).
- Decision (requester, scopeId, target SessionRef, runtimeRequestId, actionDigest, generation, route,
  currentStage, revision, expiresAt, status, applyState); queries listPending/get/explainRoute;
  commands request/respond/escalate/cancel/reconcile; `CoordinationServiceV1`; route policy
  registration.
Implement in `@conductable/coordination` (profile-local SQLite per ADR-0005; own repository code,
no import from other conductable packages):
- Turn end never completes a task; explicit complete with evidence; exclusive claim is an atomic CAS
  (concurrent claims: exactly one wins); collaborative tasks hold several assignments.
- Each retry is a new Attempt with reason and evidence; bounded retry; an uncertain run is IN_DOUBT and
  is reconciled, never retried blindly.
- Cross-team task grants are limited to the task and its lifetime and are revoked on complete/cancel;
  report routes are independent and never change organization membership.
- Decisions: one Decision ID through every escalation stage; `respond` needs decisionId + revision +
  expected actionDigest (revision CAS, idempotent duplicates); approval applied only to the matching
  live native request through `SessionServiceV1` (request id + digest + generation); expired, changed
  or cancelled native requests reject the old answer; never widen harness permissions.
- Routing by risk/scope and domain to multiple independent humans; arbitrary-depth serial escalation;
  complex quorum is out of scope (keep route stages extensible).
- Works without conductor installed: manual management and approval stay possible.

## M2 — conductor (after L4 `provider-dsh` M2 and L5 agent-tools land)
Ordinary native DSH sessions as conductors: create/bind sessions with preset, tool permissions and
scope; subscribe to filtered events; wake via durable inbox; delegate, reply and escalate only through
public controllers. A conductor can be a manager and a worker at the same time; at least two levels.
Disabling the conductor leaves messages, tasks and decisions valid.

## Done when
TASK-01..03 and DEC-01..03 deterministic + contract tests pass; restart recovery of tasks/decisions on
the real host; M2: E03 hierarchy and E04 decision routing with two real conductor levels and two human
decision makers (channel part with W5), evidence recorded.

## Do not
Build a workflow DSL or complex scheduler; let an LLM compute or change authority; complete tasks from
turn events; relay agent messages through a conductor; resurrect expired upstream requests.
