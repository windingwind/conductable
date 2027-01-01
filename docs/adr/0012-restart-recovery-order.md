# ADR-0012: Real-host restart recovery order and observable startup gates (REC-01)

Status: **Proposed** (Wave-2 design; `REC-01` remains `NOT_VERIFIED` until the Stage 5 and Stage 6 startup gates are implemented and verified on the real DSH host).
Owner approval: not required for internal gate wiring; required before freezing any new `@conductable/api-v1` service surface (ADR-0004).
References: `spec p.29`, `spec p.30`, `spec p.32`, ADR-0005, ADR-0006, ADR-0007, `tests/host/recovery/rec-01-restart-order.test.ts`, `tests/host/recovery/rec-02-crash-in-doubt.test.ts`.

## Context

`spec p.32` mandates a strict six-stage restart recovery order inside the DSH Host:

`migration-backup` → `identity-grants` → `provider-register-fence` → `native-snapshot-reconcile` → `outbox` → `automation`.

On `integration/m2`, `REC-02` (`tests/host/recovery/rec-02-crash-in-doubt.test.ts`) passes on the real DSH host, and `REC-01` verifies the ordered driver sequence, pre-migration backup, generation fencing, stale-approval rejection, and outbox durability. However, `REC-01` remains honestly `NOT_VERIFIED` for full `spec p.32` startup gating because:

1. `@conductable/messaging` currently starts its 25 ms `DeliveryWorker` drain interval immediately inside `apply(ctx)` without waiting for provider fencing (Stage 3) or native snapshot/pending-request reconciliation (Stage 4).
2. There is no shared, observable host-level readiness barrier that records stage start/completion transitions and blocks Stage 5 (`outbox`) and Stage 6 (`automation`) until prerequisite stages complete.

## Decision

### 1. Required startup and gating order (`spec p.32`)

Every DSH Host boot executes six fail-closed stages in strict order. A stage MUST NOT begin side-effecting work until all prerequisite stages have transitioned to `ready` (or `degraded` where explicitly permitted below):

| Stage | Name | Owning package(s) | Required work before signaling ready |
| --- | --- | --- | --- |
| 1 | `migration-backup` | `@conductable/session`, `@conductable/organization`, `@conductable/messaging`, `@conductable/coordination`, `@conductable/conductor` | Verify schema versions, write pre-migration SQLite backups (`ADR-0005`), run forward migrations in WAL mode, and verify DB integrity before opening services to callers. |
| 2 | `identity-grants` | `@conductable/organization`, `@conductable/session` (`AccessServiceV1`) | Load participants, active endpoint bindings, epochs, and capability grants; register organization authority on `conductableAccessV1` (`ADR-0007`) so ingress can authenticate and authorize callers. |
| 3 | `provider-register-fence` | `@conductable/session`, `@conductable/provider-dsh`, `@conductable/provider-codex`, `@conductable/provider-claude` | Register each runtime provider with a fresh monotonic `generation` fence (`spec p.32`); invalidate pre-restart in-memory handles and reject stale-generation or stale-epoch commands before side effects. |
| 4 | `native-snapshot-reconcile` | `@conductable/session`, `@conductable/provider-*`, `@conductable/agent-tools` | Run initial native session discovery, execute `restoreOwnership` (`managed` / `adopted` / `reserved`), reconcile volatile native pending requests (safely expiring unconfirmed pre-restart approvals without replaying them; `spec p.32`), and reconcile `IN_DOUBT` command-ledger entries. |
| 5 | `outbox` | `@conductable/messaging` | **Gated on Stage 4.** Run `reconcileInDoubt()` (never blindly resending `IN_DOUBT` external deliveries; `spec p.29`, `spec p.32`), **await an initial drain pass over eligible due restored work** (deferred or unresolved `IN_DOUBT` items stay parked), and only then signal Stage 5 `ready` and arm the recurring `DeliveryWorker` interval. |
| 6 | `automation` | `@conductable/conductor`, `@conductable/channel-telegram`, `@conductable/channel-discord` | **Gated on Stage 5.** Enable conductor wakeups, nested escalation routing, scheduled/event-driven automation callbacks, and external channel ingress. |

**Mandatory pre-side-effect revalidation (`spec p.32`):** Loading grants in Stage 2 and fencing providers in Stage 3 does not exempt recovered actions from point-of-use checks. Immediately before executing any recovered side effect—including after asynchronous barrier waits—the dispatching owner MUST revalidate grant expiry, revocation, and binding epoch (e.g., `checkRecoverySideEffect` in `@conductable/session`, bound-client authority checks in `@conductable/messaging` and `@conductable/conductor`). A grant that was valid in Stage 2 but expired or was revoked while Stage 4 was held MUST be refused with zero side effects even if the binding epoch did not rotate.

### 2. Observable readiness signals and gate mechanism

To avoid introducing a standalone daemon or workflow engine (`AGENTS.md`), startup gating is implemented as a lightweight Cordis service (`conductableRecoveryGateV1`, contract in `@conductable/api-v1`, runtime implementation in `@conductable/session`):

- **Stage transition records:** each stage records `{ stage, status: 'pending' | 'running' | 'ready' | 'degraded' | 'failed', startSeq, completeSeq, startedAt, completedAt, detail }` (redacted, secret-free), where `startSeq` and `completeSeq` draw from a single strictly monotonic host-wide sequence counter so ordering and non-overlap are proven without relying on millisecond wall-clock resolution.
- **Barrier API:** downstream plugins await `gate.waitFor(stage)` before arming background loops (`@conductable/messaging` awaits `native-snapshot-reconcile`, completes `reconcileInDoubt()` + the initial due-work drain pass, signals `outbox` `ready`, and then starts its recurring timer; `@conductable/conductor` and channel adapters await `outbox` before subscribing to wakeups or opening external ingress).
- **Read-only inspection & events:** `gate.snapshot()` returns the ordered stage table and transition log; `gate.subscribe(cb)` emits stage start/completion events so both DSH UI diagnostics and `REC-01` observe exact host-enforced ordering without polling private internals.
- **Explicit standalone mode vs. full-host fail-closed:** in full-host profiles, `@conductable/messaging` requires `conductableRecoveryGateV1` via Cordis injection (waiting for it or failing closed if absent rather than silently draining ungated). Isolated unit/contract tests that activate `@conductable/messaging` without `@conductable/session` must opt into standalone mode explicitly via plugin config (`allowStandaloneWithoutGate: true`).

### 3. Failure and partial-restart behaviour

- **Stage 1 (`migration-backup`) failure:** corrupt database, unsupported future schema version, backup failure, or failed migration transitions Stage 1 to `failed`. Pre-migration backups remain intact on disk for rollback (`spec p.32`); Stages 2–6 never start and ingress fails closed (`UNAVAILABLE`).
- **Stage 2 (`identity-grants`) failure:** if organization authority cannot load after Stage 1 succeeds, Stage 2 transitions to `failed`; external ingress (agent tools, channels) returns `UNAVAILABLE`, Stages 3–6 remain `pending`, and no fallback "any identity" mode is permitted (`ADR-0007` §4).
- **Stage 3–4 partial provider unavailability:** if one provider (e.g., Codex or Claude) is unavailable on restart while another (e.g., DSH) succeeds, healthy providers complete Stage 3–4 and advance the host with Stage 3/4 marked `degraded` (recording the unavailable provider ID in `detail`). Sessions belonging to the unavailable provider remain readable from durable history with writes returning `UNAVAILABLE`, and its `IN_DOUBT` deliveries remain `IN_DOUBT` without blind resend or silent drop.
- **Crash mid-restart (`SIGKILL` between Stage 1 and Stage 6):** every stage is idempotent on subsequent boot. Pre-restart `IN_DOUBT` entries remain fenced (`REC-02`), expired native requests stay expired, and Stage 5 outbox draining does not begin until Stage 4 finishes on the new boot.
- **Shutdown before readiness:** Cordis disposal cancels any pending `gate.waitFor(...)` promises cleanly without leaking timers or unhandled rejections.

### 4. What the real-host recovery suite (`REC-01` / `REC-02`) asserts

Once Stage 5 and Stage 6 gates are wired, `tests/host/recovery/rec-01-restart-order.test.ts` (two sequential real DSH host boots in an isolated `DSH_HOME`, clearly labelled scripted model `mode: 'scripted'`) will assert:

1. **Host-enforced non-overlapping ordering:** `gate.snapshot()` on Boot 2 records strictly monotonic transition sequences with no stage overlap (`stage[i].completeSeq < stage[i + 1].startSeq`) across all six stages: `migration-backup < identity-grants < provider-register-fence < native-snapshot-reconcile < outbox < automation`.
2. **Negative-control barriers (Stage 4 held & Stage 5 initial delivery held):**
   - Holding Stage 4 (`native-snapshot-reconcile`) open proves `DeliveryWorker` performs **zero** outbox drain attempts and **zero** automation callbacks fire while Stage 4 is `running`.
   - After Stage 4 completes, holding the first eligible restored delivery open inside Stage 5 (`outbox`) proves **zero** automation callbacks fire until that initial due delivery settles and Stage 5 signals `ready`.
3. **Held-stage expiry/revocation revalidation (`spec p.32`):** restoring a valid grant in Stage 2, holding Stage 4 until the grant expires or is revoked (without rotating the binding epoch), then releasing Stage 4 proves the dispatching owner (`checkRecoverySideEffect` / bound-client authority check) refuses the recovered side effect with **zero** side effects.
4. **Independent Stage 1 and Stage 2 fail-closed checks:** an injected Stage 1 failure keeps Stages 2–6 `pending`, and an independent Stage 2 authority-load failure (after Stage 1 succeeds) keeps Stages 3–6 `pending`, both with zero drains and zero automation dispatches.
5. **Durability and fencing invariants (`REC-01` + `REC-02`):** pre-migration SQLite backups are non-empty and valid; stale-generation and stale-epoch approvals/commands are rejected before side effects; `IN_DOUBT` deliveries are never blindly resent after `SIGKILL`.
6. **Evidence transition:** `REC-01` evidence manifest moves from `NOT_VERIFIED` to `PASS` (`mode: 'scripted'`) only when assertions (1)–(5) pass against the real host gates.

## Alternatives considered

- **Implicit Cordis plugin activation order:** relying on `inject` dependency edges alone does not gate async post-activation work (such as native discovery in Stage 4 completing before `DeliveryWorker`'s initial pass in Stage 5). Rejected because it permits outbox drains before reconciliation finishes.
- **Arming the 25 ms timer as Stage 5 completion:** signaling `outbox` `ready` before awaiting an initial drain pass over eligible due restored work allows Stage 6 automation to race ahead of restored deliveries. Rejected.
- **Test-driver-only sequencing:** sequencing stages inside `rec-recovery-plugin.mjs` exercises the individual APIs but does not prove the production host blocks outbox/automation during real restarts. Retained only as an interim harness while `REC-01` stays `NOT_VERIFIED`.
- **Standalone recovery supervisor process:** violates `AGENTS.md` (no standalone orchestration daemon outside the DSH Host). Rejected.

## Consequences

- `@conductable/api-v1` gains a small, read-only `RecoveryGateV1` contract in Wave 2 (subject to ADR-0004 review before R1 freeze).
- `@conductable/messaging` requires `conductableRecoveryGateV1` by default (opt-in `allowStandaloneWithoutGate: true` for isolated tests), awaits Stage 4, completes `reconcileInDoubt()` plus an initial due-work drain pass, and only then signals Stage 5 `ready` and arms its recurring interval.
- `@conductable/session`, `@conductable/messaging`, and `@conductable/conductor` enforce point-of-use expiry, revocation, and epoch revalidation immediately before every recovered side effect (`checkRecoverySideEffect` / bound-client authority checks).
- `REC-01` becomes an end-to-end, host-enforced gate rather than a driver-sequenced check.

## Evidence / revisit trigger

- **Current status:** `REC-01` is `NOT_VERIFIED` (`tests/host/recovery/rec-01-restart-order.test.ts`); `REC-02` is `PASS` (`tests/host/recovery/rec-02-crash-in-doubt.test.ts`).
- **Revisit / close trigger:** implement `conductableRecoveryGateV1` in Wave 2 (`@conductable/api-v1`, `@conductable/session`, `@conductable/messaging`, `@conductable/conductor`), add the Stage 4/5 barrier negative controls, held-stage expiry/revocation check, and Stage 1/2 fail-closed checks to `REC-01`, and verify `REC-01` `PASS` on the pinned DSH host.
