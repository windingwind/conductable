# @conductable/session

Runtime session registry, lifecycle projection, durable command ledger, volatile native request
tracking, and internal `AccessServiceV1` host (Work package W1 · R01, R08; ADR-0005, ADR-0006, ADR-0007).

## Public surface
- **Cordis plugin**: exports `name = 'conductable-session'` and `apply(ctx, config?)` providing:
  - `conductableAccessV1` (`AccessServiceV1` from `@conductable/api-v1/access`), with a profile-local
    random `owner.secret` file (mode `0600`).
  - `conductableSessionV1` (`SessionRegistryV1` from `@conductable/api-v1/session`) backed by
    `SqliteSessionRepository` (`node:sqlite`, profile-local WAL DB under
    `$DSH_HOME/data/profiles/<profile>/conductable-session/session.sqlite`), plus its authenticated
    `session` bound view (`SessionClientV1`).
- **Factories & storage**: `createAccessService`, `createSessionRegistry`, `SqliteSessionRepository`,
  `InMemorySessionRepository`, `restoreSessionBackup`, and `runSessionStartup`.

## Configuration & policy
- Standalone installs authenticate `localOwner` only; ingress credentials fail with `UNAVAILABLE`
  until an `AuthorityAdapterV1` is registered.
- Every command follows ADR-0007 §7 order: authenticate -> namespace-scoped ledger lookup ->
  authorize -> atomic reservation (persisted in SQLite before external I/O) -> dispatch with unique
  per-entry correlation ID -> settle.
- Tool attachment follows ADR-0006 §2: `resolve -> provider.create (held initialPrompt) -> confirm -> send`,
  with `release()` on failure.
- Storage follows ADR-0005: `PRAGMA journal_mode = WAL`, `PRAGMA busy_timeout = 5000`, `STRICT`
  tables, owner-only `0700`/`0600` permissions, `PRAGMA user_version` forward migrations with
  pre-migration `VACUUM INTO` backups and verified `PRAGMA integrity_check` restore, and structured
  `ConductableErrorV1` mapping (no raw SQLite diagnostics across the boundary).

## Limits (M2)
- Durable SQLite persistence, crash recovery at reservation/dispatch/settlement, backup-before-migrate,
  verified restore, and explicit `restoreOwnership`-before-`discover()` call ordering are verified in
  deterministic unit tests (`packages/session/src/infra/sqlite-repository.test.ts`).
- Real DSH host process restart durability (including `owner.secret`, `session.sqlite`, restored
  managed/adopted ownership and native IDs, exact-receipt idempotent replay, `SIGKILL` `in-doubt`
  recovery, and pre-migration backup) is verified in `tests/host/session-restart/session-restart.test.ts`
  (`pnpm test:host`).
