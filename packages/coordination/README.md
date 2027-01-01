# @conductable/coordination

Tasks, assignments, execution leases, runs, attempts, and independent reports (**R04**, `ADR-0010`).

## Public surface

- Cordis plugin entry (`src/index.ts`): `name = 'conductable-coordination'`, optionally injects
  `ACCESS_SERVICE_KEY` (`conductableAccessV1`) to register the `'coordination'` `BoundViewProviderV1`
  and `ORGANIZATION_SERVICE_KEY` (`conductableOrganizationV1`) to register the synchronous
  terminal-task authority fence (`organizationRegistry.register('policy', ...)`).
- Provides `CoordinationRegistryV1` under `COORDINATION_SERVICE_KEY` (`conductableCoordinationV1`)
  supporting `register('reportingPolicy', policy)`.
- Compile-time conductable dependency: `@conductable/api-v1` only (enforced by `tests/architecture`).

## Persistence & recovery semantics

- **SQLite storage (ADR-0005):** Owns a profile-scoped `node:sqlite` (`DatabaseSync`) database under
  `$DSH_HOME/data/profiles/<profileName>/conductable-coordination/coordination.sqlite` (failing
  closed when host `profileContext`/`dshPath` are absent unless an explicit `dbPath` is configured).
- **Atomic invariants:** Exclusive task claim CAS (`ux_exclusive_claimed_task`), per-session active
  execution lease (`execution_leases.session_ref_id UNIQUE`), caller-partitioned command ledger
  (`coordination_command_ledger`), and transactional outbox (`coordination_outbox`).
- **Turn vs. Task (`TASK-01`):** `attachTurn` and `recordAttemptOutcome` never close a task; explicit
  `completeTask` requires `expectedRevision` CAS, `evidence`, and `reviewerEvidence` when required.
- **Restart reconciliation & retry (`TASK-03`):** `reconcileAfterRestart()` fences stale/expired
  leases and marks unknown active runs/attempts `'in-doubt'`; `retryAttempt` requires bounded
  `maxAttempts`, `reason`, and `evidence`, and rejects `'in-doubt'` with `IN_DOUBT`.
- **Immediate terminal-state grant fence (`TASK-03`):** `completeTask` and `cancelTask` activate
  the synchronous `AuthorityPolicyV1` deny fence immediately on commit (blocking unexpired
  cross-team read/write grants even while the outbox worker is paused) and enqueue `grant.revoke`
  cleanup rows for durable removal.
