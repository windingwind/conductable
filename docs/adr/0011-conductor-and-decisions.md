# ADR-0011: Conductor automation and Decisions (`packages/conductor`, R05 `DEC-01..03`)

Status: **Proposed**. Owner approval: required for `@conductable/api-v1` contract additions
(`@conductable/api-v1/coordination` decision slice, `BoundClientV1.coordination` slot) and the open
questions in §8.

## Context

Internal spec v0.4 (`spec pp.12–13, 25, 28, 30, 32, 36–37`) and `requirements/R05.yaml` define two
distinct responsibilities for approvals and multi-level automation:

- **`@conductable/coordination`** owns the durable **Decision** aggregate, deterministic policy
  evaluation, serial escalation preserving the original `DecisionId`, `revision` CAS, and native
  request apply orchestration (`spec pp.12, 28`).
- **`@conductable/conductor`** is an **optional, disable-able** consumer plugin that binds ordinary
  native DSH sessions as nested conductors (at least two levels) and acts exclusively through public
  v1 bound clients (`spec pp.12, 28`). Disabling or uninstalling `@conductable/conductor` must leave
  all message, task, and decision records valid and manual human approvals fully functional
  (`spec p.28`).

This ADR specifies the wave-2 design for Decisions (`DEC-01..03`), `@conductable/conductor`, and how
both consume `@conductable/session` (`SessionClientV1`, `PendingRequest`, ADR-0006, ADR-0007).
No package implementation code is included here.

## Decision

### 1. Contract in `@conductable/api-v1` (additions and versioning)

- **Versioning (ADR-0004, `spec pp.15–16`)**: `@conductable/api-v1` remains `0.x` while drafting
  (no package version bump before freeze). Export `COORDINATION_API_VERSION = '1.0.0'` alongside the
  existing `COORDINATION_SERVICE_KEY = 'conductableCoordinationV1'`. Request schemas are strict
  (rejecting unknown fields and any caller/actor field); response and event readers tolerate new
  optional fields; unknown enum values surface as `'unknown'`. Freeze occurs only after real DSH,
  Codex, and Claude native approval round trips validate the shape (`DEC-01..03`, `E04`).
- **Additive slot in `@conductable/api-v1/access`** (ADR-0007 §2):
  - Add `readonly coordination: CoordinationClientV1` to `BoundClientV1` (returns `UNAVAILABLE` when
    `@conductable/coordination` is not registered, `FORBIDDEN` once the principal is invalidated).
  - Add `{ readonly kind: 'coordination'; open(principal: AccessPrincipalV1): CoordinationClientV1 }`
    to `BoundViewProviderV1`.
- **Decision slice in `@conductable/api-v1/coordination`** (Task/Assignment/Run/Attempt under R04 is
  specified separately; all DTOs are JSON-serializable with RFC 3339 `IsoTimestamp`, no live handles
  or secrets):
  - **Types**:
    - `DecisionId` (opaque string), `DecisionStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled'`
      (`spec p.28`), `DecisionApplyState = 'not-applied' | 'pending' | 'applied' | 'in-doubt'` (`spec p.28`).
    - `DecisionRouteStageV1`: `{ stageIndex, approverId: ParticipantId, kind: 'policy' | 'conductor' | 'human', domain?, policyRef? }`
      — serial stages for R1, reserving stage structure for future quorum/co-signing without
      implementing quorum in R1 (`spec pp.13, 28`).
    - `DecisionV1`: `{ id: DecisionId, requester: ParticipantId, scopeId: ScopeId, target: SessionRef, nativeRequestId: string, actionDigest: string, sessionGeneration: number, route: readonly DecisionRouteStageV1[], currentStage: number, revision: number, expiresAt: IsoTimestamp, status: DecisionStatus, applyState: DecisionApplyState, taskId?, assignmentId?, runId?, attemptId?, createdAt: IsoTimestamp, updatedAt: IsoTimestamp, decidedBy?: ParticipantId, decidedAt?: IsoTimestamp }`.
    - `DecisionRouteExplanationV1`: deterministic explanation returned by `explainDecisionRoute`
      (matched policy, ordered stages, domain-to-human routing, escalation history).
    - `DecisionEventV1`: discriminated union (`decision.opened`, `decision.escalated`,
      `decision.decided`, `decision.applyUpdated`, `decision.expired`, `decision.cancelled`) with
      monotonic sequence, source, and `DecisionId`.
  - **Bound client (`CoordinationClientV1`, caller identity from `AccessPrincipalV1` only)**:
    - Queries: `listPendingDecisions` (paged, filterable by `scopeId`, `approverId`, `status`),
      `getDecision`, `explainDecisionRoute`.
    - Commands (all take `requestId: RequestId`, ledger-scoped by `(namespace, requestId)`):
      - `requestDecision`: opens or idempotently retrieves a durable Decision bound to
        `{ target, nativeRequestId, actionDigest, sessionGeneration, scopeId, domain?, expiresAt, taskId?, assignmentId?, runId?, attemptId? }`.
      - `respondDecision`: `{ decisionId, revision, expectedActionDigest, decision: RequestDecisionV1, requestId }`
        — requires exact `revision` CAS and `expectedActionDigest` match (`spec p.28`).
      - `escalateDecision`: `{ decisionId, revision, reason, requestId }` — advances `currentStage`
        (or appends the next manager/domain-human stage) **keeping the original `DecisionId`**
        (`spec p.28`).
      - `cancelDecision`: `{ decisionId, revision, reason?, requestId }`.
      - `reconcileDecision`: `{ decisionId, requestId }` — reconciles `applyState: 'in-doubt'` or
        stale native requests against live session state.
    - Subscriptions: `subscribe(filter, listener)` (authorized per event at delivery time).
  - **Registry (`CoordinationRegistryV1` under `conductableCoordinationV1`)**:
    - `register('escalationPolicy', policy: EscalationPolicyV1): Disposer` — deterministic route,
      low-risk auto-approval, and domain-to-human resolver; duplicate ID throws `CONFLICT`, disposer
      fences old registrations (`spec p.16`).
- **No breaking changes to `@conductable/api-v1/session`**: `SessionClientV1` already provides
  `create`/`resume` (with `toolAttachmentRef`), `send`, `get`, `history`, `capabilities`,
  `commandStatus`, `resolveRequest` (bound to `nativeRequestId`, `actionDigest`, `generation`), and
  `subscribe` for `request.opened`, `request.updated`, and `request.closed`.

### 2. How `@conductable/conductor` and `@conductable/coordination` use `@conductable/session`

- **Conductor session lifecycle (`@conductable/conductor` -> `SessionClientV1`)**:
  - Each conductor level is an ordinary native DSH session created via
    `client.session.command('create', { providerInstanceId: 'provider-dsh:local', requestId, toolAttachmentRef, ... })`
    or resumed/adopted via
    `client.session.command('resume', { sessionId, requestId, adopt?, toolAttachmentRef? })`
    using ADR-0006 (`resolve -> create -> confirm -> held initialPrompt`) and bound to its
    `ParticipantId` via `client.organization`.
  - A conductor session can simultaneously act as a worker to its manager and a manager to its
    subordinates (`spec p.28`), supporting arbitrary nesting depth (at least two levels in `DEC-01` /
    `E04`).
  - **No LLM message relay (`spec pp.13, 26`)**: `@conductable/conductor` never forwards peer agent
    messages. It subscribes to filtered events (`decision.opened`, `decision.escalated`, relevant
    session events) and wakes the target conductor DSH session via `@conductable/messaging` durable
    inbox (`delivery: 'wake' | 'batch'`, subject to host-derived hop limits and cooldowns, ADR-0007 §8).
  - Inside its turn, the conductor LLM uses scoped tools (`@conductable/agent-tools`, authenticated
    with its own endpoint binding) to inspect `coordination.query('getDecision' | 'explainDecisionRoute')`
    and `session.query('get' | 'history')`, then issue `coordination.command('respondDecision' | 'escalateDecision')`.
- **Native request intake and approval round trip (`@conductable/coordination` <-> `SessionClientV1`)**:
  1. `@conductable/coordination` subscribes to
     `session.subscribe({ kinds: ['request.opened', 'request.updated', 'request.closed'] }, ...)`.
  2. On `request.opened`, it opens (or idempotently correlates) a durable `DecisionV1` keyed by
     `(target.id, nativeRequestId, sessionGeneration, actionDigest)`, runs deterministic
     `EscalationPolicyV1`, and notifies the active stage's approver (conductor or domain-routed
     human via `@conductable/messaging` -> Telegram/Discord/UI).
  3. On `request.updated`, it refreshes metadata and `expiresAt` on the correlated pending Decision.
  4. On `request.closed`, it matches `(sessionRef.id, nativeRequestId, requestGeneration)` and
     reconciles all three terminal outcomes (`packages/api-v1/src/session/events.ts`):
     - `status: 'resolved'`: **never** marks `applyState: 'applied'` on its own (the event carries no
       apply `requestId` or decision outcome and can be emitted externally before outbox dispatch).
       Instead, it stops any queued redispatch and triggers reconciliation via
       `session.query('commandStatus', { requestId: deterministicApplyRequestId(decisionId, revision) })`
       under the same principal: only `state: 'completed'` transitions `applyState` to `'applied'`;
       `NOT_FOUND` or `failed` records `applyState: 'not-applied'` (closed externally); `in-doubt`
       records `applyState: 'in-doubt'`.
     - `status: 'expired'`: transitions a pending Decision to `status: 'expired'`,
       `applyState: 'not-applied'` (including direct expiry without any preceding `request.updated`).
     - `status: 'in-doubt'`: marks `applyState: 'in-doubt'` with no blind resend until reconciled.
  5. On `respondDecision`, `@conductable/coordination` atomically commits the decision
     (`status = 'approved' | 'denied'`, `applyState = 'pending'`, `revision + 1`) plus an outbox row
     in its own SQLite DB (`spec p.32`), then **outside the transaction** dispatches:
     `session.command('resolveRequest', { sessionId: target.id, requestId: deterministicApplyRequestId(decisionId, revision), nativeRequestId, actionDigest, generation: sessionGeneration, decision })`.
  6. `@conductable/session` enforces its ADR-0007 §7 pipeline (live pending request, `expiresAt`,
     `generation`, `actionDigest`, ownership, and `request.approval` / `request.question` capability)
     and returns a `ResultV1<SessionCommandReceiptV1>`.
  7. `@conductable/coordination` maps the receipt by `SessionCommandReceiptV1.state` (never treating
     `dispatched` or an uncorrelated `request.closed` event as `applied`):
     - `ok: true` with `state: 'reserved' | 'dispatched'`: keep `applyState: 'pending'`; confirm
       completion solely via `session.query('commandStatus', { requestId: deterministicApplyRequestId(decisionId, revision) })`
       under the **same principal** reaching `state: 'completed'` (with `request.closed` acting only
       as a reconciliation trigger, never as proof of apply).
     - `ok: true` with `state: 'completed'`: transition `applyState` to `'applied'`.
     - `ok: true` with `state: 'failed'` or `ok: false` (`EXPIRED` / `CONFLICT` / `NOT_FOUND` /
       `FORBIDDEN`): handle separately — do not retry against a new native request; mark Decision
       `expired` / `applyState: 'not-applied'` when the native request is gone or mismatched.
     - `ok: true` with `state: 'in-doubt'` or `ok: false` (`IN_DOUBT`): transition `applyState` to
       `'in-doubt'` with no blind resend; resolve only via `reconcileDecision` + `commandStatus`.

### 3. Boundaries and package dependencies

Enforced by `tests/architecture/boundaries.test.ts` (ADR-0003, `docs/architecture.md`):

- **Compile-time**: both `@conductable/coordination` and `@conductable/conductor` depend **only** on
  `@conductable/api-v1` (plus peer `@deepseek-ai/cordis`). No cross-package imports; no shared DB
  tables (`spec pp.12, 32`).
- **Runtime Cordis `inject`**:
  - `@conductable/coordination`: injects `conductableAccessV1` (opening bound views for session,
    organization, and messaging); provides `conductableCoordinationV1` and registers the
    `'coordination'` view on `conductableAccessV1`. Owns its profile-local SQLite DB
    (`coordination.sqlite`, ADR-0005).
  - `@conductable/conductor`: injects `conductableAccessV1` (obtaining bound clients for its
    conductor bindings); consumes `session`, `organization`, `messaging`, and `coordination` views
    exclusively through public v1 contracts. Holds no durable business truth; disabling it loses
    zero decisions, tasks, or messages (`spec p.28`).
- No standalone daemon (`spec pp.25, 32`) and no second agent loop.

### 4. Failure and restart semantics

- **Startup order (`spec p.32`, `SessionStartupGate`)**:
  1. Schema migrations and pre-migration `VACUUM INTO` backups (`session.sqlite`, `coordination.sqlite`, ADR-0005).
  2. Identity and grants (`@conductable/organization` registers `AuthorityAdapterV1`).
  3. Provider register and fence (`@conductable/session` restores ownership, fences old generations).
  4. Native snapshot and pending-request reconcile (providers report live pending requests; session
     expires dead volatile requests and notifies subscribers).
  5. Outbox drain (`@conductable/coordination` reconciles `applyState: 'pending' | 'in-doubt'` entries
     against live session state, re-checking expiry, revocation, binding epoch, `generation`, and
     `actionDigest` before any `resolveRequest`).
  6. Automation (`@conductable/conductor` activates last, re-binding or lazily waking conductor DSH
     sessions only after durable state is reconciled).
- **Crash windows (`spec pp.24–25, 32`)**:
  - Crash before `respondDecision` commit: Decision stays `pending`; caller retry with the same
    `(namespace, requestId)` and `revision` succeeds cleanly.
  - Crash after commit (`applyState: 'pending'`), before `session.command('resolveRequest')`: on
    restart, outbox verifies the native request is still live with matching `generation` and
    `actionDigest` and the approver binding is still active. If the upstream request vanished (e.g.
    Codex App Server restart or lost volatile DSH/Claude callback, `spec p.25`), the Decision is
    marked `expired` / `not-applied` — **never** applied to a subsequent native request.
  - Crash during or after `session.command('resolveRequest')` dispatch (before `completed`
    settlement): session ledger recovers the unresolved command as `in-doubt`; coordination keeps
    `applyState: 'pending'` while `dispatched` and transitions to `applyState: 'in-doubt'` on
    restart/reconciliation via `session.query('commandStatus', ...)` under the same principal, with
    no blind resend until `reconcileDecision` confirms the outcome.
- **Concurrent responses**: competing approvers race on `revision` CAS in a single SQLite
  `BEGIN IMMEDIATE` transaction; exactly one wins and the loser receives `CONFLICT`.
- **Conductor disabled or crashed**: human approvers continue resolving pending Decisions directly
  via UI / Telegram / Discord through `coordination.command('respondDecision')` (`spec p.28`).

### 5. Security

- **Authority solely in Decision / Authority services (`spec pp.28, 30`)**: permission checks run via
  `AccessPrincipalV1.authorize` (`AuthorityAdapterV1`); LLM output can never grant approval rights,
  alter grants, or widen a harness sandbox.
- **Host-bound identity (ADR-0007)**: every `CoordinationClientV1` call uses the ingress-bound
  principal (DSH tool context, ADR-0006 scoped MCP token, verified channel identity, or local owner
  secret). Payloads never declare `approverId`, `requester`, or `actor`.
- **Revocation and epoch fencing (`spec pp.30, 32`)**: revoking a binding or advancing its epoch
  immediately invalidates the bound client (`FORBIDDEN`), ends subscriptions, and prevents an
  already-queued outbox entry from dispatching `resolveRequest` if the approver was revoked before
  apply.
- **Untrusted content (`spec p.30`)**: external messages, chat text, and agent prose are untrusted
  data and cannot approve a decision or modify grants.
- **No secrets in DTOs, ledgers, events, or prompts**: `DecisionV1`, `DecisionEventV1`,
  `coordination.sqlite`, `session.sqlite`, and conductor wake prompts carry only IDs, opaque
  digests, and sanitized metadata — never credentials, `owner.secret`, MCP tokens, or raw
  SQLite/provider error strings.
- **Strict native request binding (`spec pp.28, 30`)**: `resolveRequest` enforces exact
  `(sessionId, nativeRequestId, actionDigest, generation)` match and never bypasses the harness's
  own approval gate.

### 6. Test plan

| Layer | Location / command | Coverage | Requirements / scenarios |
| --- | --- | --- | --- |
| Contract | `tests/contracts/coordination-decisions.test.ts`, `tests/contracts/conductor.test.ts` (`pnpm test:contract`) | Strict DTO validation, `revision` CAS conflict, `actionDigest`/`generation` mismatch (`CONFLICT`/`EXPIRED`), idempotent `(namespace, requestId)` replay, `request.closed` (`resolved`/`expired`/`in-doubt`) without preceding `request.updated`, external `request.closed` (`resolved`) before outbox dispatch (must stop redispatch and stay `not-applied`, never `applied`), delayed settlement (`dispatched` -> `commandStatus` -> `completed`), serial escalation preserving `DecisionId`, multi-human domain routing, conductor-disabled operation | `R05` (`DEC-01`, `DEC-02`, `DEC-03`) |
| Security | `tests/security/decision-authz.test.ts` (`pnpm test:security`) | Forged approver, text-as-approval rejection, revoked binding before apply, stale generation callback, duplicate approval replay, missing `AuthorityAdapterV1` fail-closed (`UNAVAILABLE`) | `R05`, `R08` (`AUTH-01..03`, `DEC-02`) |
| Deterministic E2E | `tests/e2e/e04-decisions-conductor.test.ts` (`pnpm test:e2e:fake`) | ≥2-level nested DSH conductor sessions + 2 distinct humans routed by domain; low-level handling vs multi-hop escalation with stable `DecisionId`; concurrent CAS; expiry/revocation; conductor disabled | `R05` (`DEC-01`, `DEC-02`, `DEC-03`, `E04`) |
| Real Host | `tests/host/conductor-decisions/` (`pnpm test:host`) | Isolated `DSH_HOME` with `provider-dsh` (scripted model), `session.sqlite`, `coordination.sqlite`: R08 startup order (automation last), `SIGKILL` before/after commit and after `resolveRequest` dispatch before settlement (`dispatched` -> `commandStatus` `in-doubt` / `expired`), real native DSH conductor session | `R05`, `R08` (`DEC-03`, `REC-01`, `REC-02`, `E05`) |
| Real Smoke | `pnpm test:smoke:*` (release gate) | Real DSH, Codex, and Claude native approvals routed through nested conductors and two real humans over Telegram/Discord with redacted evidence manifests (`spec p.35`) | `R05`, `R06` (`DEC-03`, `E04`) |

### 7. Alternatives considered

- **Embedding Decision state inside `@conductable/session`**: rejected because session owns runtime
  lifecycle and volatile native requests, not organizational routing, escalation policies, or task
  linkage (`spec pp.12, 28`; would violate ADR-0003 boundaries).
- **Making `@conductable/conductor` own Decision persistence**: rejected because disabling
  `@conductable/conductor` must preserve all decision records and manual human approvals (`spec p.28`).
- **Creating a new `DecisionId` on each escalation hop**: rejected by `spec p.28` and `R05`
  ("Arbitrarily deep serial escalation keeping the original Decision ID").

### 8. Open questions for the owner

1. **Cross-provider `actionDigest` canonicalization**: confirm the exact canonical payload hashed
   into `actionDigest` across DSH, Codex, and Claude native requests (proposed: RFC 8785 canonical
   JSON of `{ kind, action, keyArgs }`) before freezing `api-v1/coordination`.
2. **Internal event-intake credential**: should `@conductable/coordination` and
   `@conductable/conductor` authenticate their host-internal session subscriptions via a dedicated
   least-privilege `hostCall` ingress credential rather than the local-owner secret? (Proposed:
   dedicated `hostCall` ingress scoped to read/reconcile/apply.)
3. **Escalation timeout ownership**: should stage-timeout auto-escalation timers run in
   `@conductable/coordination` (deterministic, still escalates to humans when `@conductable/conductor`
   is disabled) rather than `@conductable/conductor`? (Proposed: `@conductable/coordination`.)
4. **Direct human override of an active conductor stage (RESOLVED — YES, D325)**: an authorized
   human participant (positively verified as `kind === 'human'` via organization participant-kind
   lookup; fails closed if the verifier is unavailable) who is a later `human` approver on the
   Decision's route (authorized via `coordination.decision.respond` or `coordination.decision.approve`),
   or an off-route human who holds the distinct scoped `coordination.decision.approve` grant on the
   Decision's scope (ordinary `coordination.decision.respond` alone does not authorize off-route
   overrides), may decide a `pending` Decision directly at the current `revision` via CAS (stale
   `revision` -> `CONFLICT`) without waiting for the active conductor stage to escalate. The
   original `DecisionId` is preserved, both `DecisionV1.override` and the emitted `decision.decided`
   event record `override of stage N by <participant>`, and the active conductor stage closes as
   superseded (subsequent conductor `respondDecision`/`escalateDecision` fails with `CONFLICT`,
   emitting no duplicate apply). Agents/services and earlier-stage approvers may NOT override
   (`FORBIDDEN`).
5. **Escalation policy cardinality**: should `CoordinationRegistryV1.register('escalationPolicy', ...)`
   allow a single active policy plugin (like `AuthorityAdapterV1` / `ToolAttachmentResolverV1`) or
   multiple domain-scoped policies ordered by priority?

## Consequences

- `@conductable/session` requires no breaking API changes; wave-2 work adds the `coordination`
  contract slice and `BoundClientV1.coordination` slot cleanly on top of the M2 baseline.
- `@conductable/coordination` and `@conductable/conductor` remain independently installable,
  testable, and disable-able under ADR-0003.
- Cross-provider `actionDigest` alignment must land before `DEC-03` / `E04` can be marked `PASS`.

## Evidence / revisit trigger

- Revisit before freezing `@conductable/api-v1/coordination` (ADR-0004) once real DSH, Codex, and
  Claude native approval probes validate `actionDigest` and `DEC-01..03` / `E04`.
