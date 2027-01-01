# ADR-0012: Real-host restart recovery order and observable startup gates (REC-01)

Status: **Proposed** (Wave-2 design; `REC-01` remains `NOT_VERIFIED` until the Stage 5 and Stage 6 startup gates are implemented and verified on the real DSH host).
Owner approval: not required for internal gate wiring; required before freezing any new `@conductable/api-v1` service surface (ADR-0004).
References: `spec p.29`, `spec p.30`, `spec p.32`, ADR-0005, ADR-0006, ADR-0007, `tests/host/recovery/rec-01-restart-order.test.ts`, `tests/host/recovery/rec-02-crash-in-doubt.test.ts`.

## Context

`spec p.32` mandates a strict six-stage restart recovery order inside the DSH Host:

`migration-backup` → `identity-grants` → `provider-register-fence` → `native-snapshot-reconcile` → `outbox` → `automation`.

On `integration/m2`, `REC-02` (`tests/host/recovery/rec-02-crash-in-doubt.test.ts`) passes on the real DSH host, and `REC-01` verifies the ordered driver sequence, pre-migration backup, generation fencing, stale-approval rejection, and outbox durability. However, `REC-01` remains honestly `NOT_VERIFIED` for full `spec p.32` startup gating because:

1. `@conductable/messaging` currently starts its 25 ms `DeliveryWorker` drain interval immediately inside `apply(ctx)` without waiting for provider fencing (Stage 3) or native snapshot/pending-request reconciliation (Stage 4).
2. There is no shared, observable host-level readiness barrier that records stage completion timestamps/outcomes and blocks Stage 5 (`outbox`) and Stage 6 (`automation`) until prerequisite stages complete.

## Decision

### 1. Required startup and gating order (`spec p.32`)

Every DSH Host boot executes six fail-closed stages in strict order. A stage MUST NOT begin side-effecting work until all prerequisite stages have transitioned to `ready` (or `degraded` where explicitly permitted below):

| Stage | Name | Owning package(s) | Required work before signaling ready |
| --- | --- | --- | --- |
| 1 | `migration-backup` | `@conductable/session`, `@conductable/organization`, `@conductable/messaging`, `@conductable/coordination`, `@conductable/conductor` | Verify schema versions, write pre-migration SQLite backups (`ADR-0005`), run forward migrations in WAL mode, and verify DB integrity before opening services to callers. |
| 2 | `identity-grants` | `@conductable/organization`, `@conductable/session` (`AccessServiceV1`) | Load participants, active endpoint bindings, epochs, and capability grants; register organization authority on `conductableAccessV1` (`ADR-0007`) so ingress can authenticate and authorize callers. |
| 3 | `provider-register-fence` | `@conductable/session`, `@conductable/provider-dsh`, `@conductable/provider-codex`, `@conductable/provider-claude` | Register each runtime provider with a fresh monotonic `generation` fence (`spec p.32`); invalidate pre-restart in-memory handles and reject stale-generation or stale-epoch commands before side effects. |
| 4 | `native-snapshot-reconcile` | `@conductable/session`, `@conductable/provider-*`, `@conductable/agent-tools` | Run initial native session discovery, execute `restoreOwnership` (`managed` / `adopted` / `reserved`), reconcile volatile native pending requests (safely expiring unconfirmed pre-restart approvals without replaying them; `spec p.32`), and reconcile `IN_DOUBT` command-ledger entries. |
| 5 | `outbox` | `@conductable/messaging` | **Gated on Stage 4.** Run `reconcileInDoubt()` (never blindly resending `IN_DOUBT` external deliveries; `spec p.29`, `spec p.32`), then arm the `DeliveryWorker` drain loop and inbox event dispatch. |
| 6 | `automation` | `@conductable/conductor`, `@conductable/channel-telegram`, `@conductable/channel-discord` | **Gated on Stage 5.** Enable conductor wakeups, nested escalation routing, scheduled/event-driven automation callbacks, and external channel ingress. |

### 2. Observable readiness signals and gate mechanism

To avoid introducing a standalone daemon or workflow engine (`AGENTS.md`), startup gating is implemented as a lightweight Cordis service (`conductableRecoveryGateV1`, contract in `@conductable/api-v1`, runtime implementation in `@conductable/session`):

- **Stage state record:** each stage exposes `{ stage, status: 'pending' | 'running' | 'ready' | 'degraded' | 'failed', seq, startedAt, completedAt, detail }` (redacted, secret-free).
- **Barrier API:** downstream plugins await `gate.waitFor(stage)` before arming background loops (`@conductable/messaging` awaits `native-snapshot-reconcile` before starting `kickDrain` / `setInterval`; `@conductable/conductor` and channel adapters await `outbox` before subscribing to wakeups or opening external ingress).
- **Read-only inspection & events:** `gate.snapshot()` returns the ordered stage table and monotonic transition sequence; `gate.subscribe(cb)` emits stage transition events so both DSH UI diagnostics and `REC-01` observe exact host-enforced ordering without polling private internals.
- **Standalone / partial-bundle compatibility:** if a host profile activates `@conductable/messaging` without `@conductable/session` (or without `conductableRecoveryGateV1`), it falls back to explicit standalone mode (existing contract tests remain valid), while full-host profiles inject `conductableRecoveryGateV1` and enforce the barrier.

### 3. Failure and partial-restart behaviour

- **Stage 1 (`migration-backup`) failure:** corrupt database, unsupported future schema version, backup failure, or failed migration transitions Stage 1 to `failed`. Pre-migration backups remain intact on disk for rollback (`spec p.32`); Stages 2–6 never start and ingress fails closed (`UNAVAILABLE`).
- **Stage 2 (`identity-grants`) failure:** if organization authority cannot load, Stage 2 transitions to `failed`; external ingress (agent tools, channels) returns `UNAVAILABLE` and no fallback "any identity" mode is permitted (`ADR-0007` §4).
- **Stage 3–4 partial provider unavailability:** if one provider (e.g., Codex or Claude) is unavailable on restart while another (e.g., DSH) succeeds, healthy providers complete Stage 3–4 and advance the host with Stage 3/4 marked `degraded` (recording the unavailable provider ID in `detail`). Sessions belonging to the unavailable provider remain readable from durable history with writes returning `UNAVAILABLE`, and its `IN_DOUBT` deliveries remain `IN_DOUBT` without blind resend or silent drop.
- **Crash mid-restart (`SIGKILL` between Stage 1 and Stage 6):** every stage is idempotent on subsequent boot. Pre-restart `IN_DOUBT` entries remain fenced (`REC-02`), expired native requests stay expired, and Stage 5 outbox draining does not begin until Stage 4 finishes on the new boot.
- **Shutdown before readiness:** Cordis disposal cancels any pending `gate.waitFor(...)` promises cleanly without leaking timers or unhandled rejections.

### 4. What the real-host recovery suite (`REC-01` / `REC-02`) asserts

Once Stage 5 and Stage 6 gates are wired, `tests/host/recovery/rec-01-restart-order.test.ts` (two sequential real DSH host boots in an isolated `DSH_HOME`, clearly labelled scripted model `mode: 'scripted'`) will assert:

1. **Host-enforced ordering:** `gate.snapshot()` on Boot 2 records strictly monotonic `seq` and `completedAt` across all six stages: `migration-backup < identity-grants < provider-register-fence < native-snapshot-reconcile < outbox < automation`.
2. **Negative-control barrier proof (outbox held during Stage 4):** holding Stage 4 (`native-snapshot-reconcile`) open with a controlled test barrier proves `DeliveryWorker` performs **zero** outbox drain attempts and **zero** automation callbacks fire while Stage 4 is `running`; releasing Stage 4 causes Stage 5 (`outbox`) to drain the persisted pre-restart message and Stage 6 (`automation`) to fire strictly afterwards.
3. **Fail-closed Stage 1 / Stage 2 check:** an injected Stage 1 failure keeps Stages 5 and 6 `pending` with zero drains and zero automation dispatches.
4. **Durability and fencing invariants (`REC-01` + `REC-02`):** pre-migration SQLite backups are non-empty and valid; stale-generation and stale-epoch approvals/commands are rejected before side effects; `IN_DOUBT` deliveries are never blindly resent after `SIGKILL`.
5. **Evidence transition:** `REC-01` evidence manifest moves from `NOT_VERIFIED` to `PASS` (`mode: 'scripted'`) only when assertions (1)–(4) pass against the real host gates.

## Alternatives considered

- **Implicit Cordis plugin activation order:** relying on `inject` dependency edges alone does not gate async post-activation work (such as native discovery in Stage 4 completing before `DeliveryWorker`'s 25 ms timer fires in Stage 5). Rejected because it permits outbox drains before reconciliation finishes.
- **Test-driver-only sequencing:** sequencing stages inside `rec-recovery-plugin.mjs` exercises the individual APIs but does not prove the production host blocks outbox/automation during real restarts. Retained only as an interim harness while `REC-01` stays `NOT_VERIFIED`.
- **Standalone recovery supervisor process:** violates `AGENTS.md` (no standalone orchestration daemon outside the DSH Host). Rejected.

## Consequences

- `@conductable/api-v1` gains a small, read-only `RecoveryGateV1` contract in Wave 2 (subject to ADR-0004 review before R1 freeze).
- `@conductable/messaging` delays starting its `DeliveryWorker` interval until `native-snapshot-reconcile` signals `ready`/`degraded` when `conductableRecoveryGateV1` is present, eliminating the startup race between reconciliation and outbox draining.
- `@conductable/conductor` and channel adapters gain a single, uniform readiness hook before enabling automation and external ingress.
- `REC-01` becomes an end-to-end, host-enforced gate rather than a driver-sequenced check.

## Evidence / revisit trigger

- **Current status:** `REC-01` is `NOT_VERIFIED` (`tests/host/recovery/rec-01-restart-order.test.ts`); `REC-02` is `PASS` (`tests/host/recovery/rec-02-crash-in-doubt.test.ts`).
- **Revisit / close trigger:** implement `conductableRecoveryGateV1` in Wave 2 (`@conductable/api-v1`, `@conductable/session`, `@conductable/messaging`, `@conductable/conductor`), add the Stage 4 barrier negative control to `REC-01`, and verify `REC-01` `PASS` on the pinned DSH host.
