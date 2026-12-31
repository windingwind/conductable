# ADR-0005: Durable storage backend

Status: **Accepted** (approved in PR #8 after P0-D real-host probe on pinned DSH `0.4.1-alpha.1`).

## Context
Spec p.32 requires preferring DSH native storage (`ctx.storage` / `ctx.storageDomain`, SQLite backend)
**if** it provides same-domain multi-record transactions, secondary unique constraints, CAS, and
atomic business-row + outbox writes. Otherwise, conductable adopts profile-local SQLite owned per package.

## Versioned Upstream Source Analysis (`dsh-v0.4.1-alpha.1`, commit `c66d0951286d8351e85186dc50d660ae2703ba4c`)
- `packages/storage/storage/src/backend.ts:17-19,86-168`: `StorageBackend` exposes only `kv?: KvFacet`.
  `KvUnit` exposes only `loadAll`, `putRecord`, `deleteRecord`, `deleteRecords`, `setGlobal`, and `close`.
  There is no multi-table/multi-record transaction API, no secondary unique constraint API, and no SQL-level CAS.
- `packages/storage/storage-domain/src/domain.ts:36-107`: `KvTable` exposes single-key writes (`put`, `delete`,
  `deleteMany`, `update`) over an in-memory `loadAll()` map; no cross-table atomic write exists.
- `packages/bundle/base/cordis.patch.yml:211-212`: `dsh-base` mounts `storage-json` (`backend: json`) by
  default; `@deepseek-ai/dsh-storage-sqlite` is not mounted in the default base composition.
- `packages/util/home-paths/src/index.ts:211-214`: `dshPath(category, ...segments)` joins `$DSH_HOME`,
  category, and segments without adding a profile namespace.
- `packages/boot/app-boot/src/profile-context.ts:14-39`: `ctx.get('profileContext')` provides the
  launcher-owned `ProfileContext` (`name`, `runtimeVersion`, `dir`, `home`) for profiles launched by `dsh`.

## Real-Host Runtime Observations (pinned DSH `0.4.1-alpha.1`, bundled Node `v24.22.3`)
Executed via `tests/integration/storage/p0-d-storage.test.ts` (redacted trace in
`fixtures/traces/storage/0.4.1-alpha.1/p0-d-storage.jsonl`) against the pinned official DSH CLI
(`DSH_CLI`) with a scrubbed environment in an isolated `DSH_HOME` under `artifacts/tmp/`:
- Runtime inspection (`dsh-native-storage-surface`): `hostRuntimeVersion: "0.4.1-alpha.1"`,
  `hasStorageService: true`, `hasStorageDomainService: true`, `hasJsonBackend: true`,
  `hasSqliteBackend: false`, `jsonBackendFacets: ["kv"]`, `domainFacilityMethods: ["closeAll","get","open"]`,
  `unknownSurfaceDetected: false`.
- Fail-closed profile scoping (`fail-closed-profile-scope`): missing `profileContext` and traversal
  profile name (`../escape`) both rejected with typed `StorageScopeError` (`INVALID_PROFILE_SCOPE`).
- Two-profile isolation (`profile-isolation-p0d-alpha`, `profile-isolation-p0d-beta`): two profiles in
  the same `DSH_HOME` write to separate DBs under `$DSH_HOME/data/profiles/<profileName>/`, cannot read
  each other's rows, and each reopens its own data across restarts.
- SQLite semantics on profile-local `node:sqlite` (`DatabaseSync`):
  - Atomic `BEGIN IMMEDIATE` entity + outbox commit: **PASS**
  - Typed `InjectedFaultError` before `COMMIT` rolls back both rows: **PASS**
  - Duplicate `UNIQUE(caller, operation, request_id)` rejected with `ERR_SQLITE_ERROR` / extended
    SQLite `errcode: 2067` (`SQLITE_CONSTRAINT_UNIQUE`) and transaction rolled back: **PASS**
  - Optimistic CAS (`WHERE id = ? AND rev = ?`) across two handles from the same initial revision:
    exactly one winner (`changes: 1`), stale contender loses (`changes: 0`, rolled back): **PASS**
  - Consistent backup via `VACUUM INTO ?` + verified `PRAGMA wal_checkpoint(TRUNCATE)` (`busy: 0`) +
    WAL/SHM cleanup + restore: **PASS**
  - Failure-path cleanup (`finally`-owned `db.close()` on injected fault) + clean reopen: **PASS**
  - Restart durability across fresh DSH host process boot: **PASS**
  - Patch disable/re-enable: omitting the plugin entry from the profile patch leaves the profile DB
    intact on disk and readable after re-enabling (full `dsh plugin remove` acceptance belongs to W6 `test:install`).

## Decision
Use **profile-local SQLite via Node's built-in `node:sqlite` (`DatabaseSync`)**, owned independently
by each stateful conductable package (`@conductable/organization`, `@conductable/messaging`,
`@conductable/session`, `@conductable/coordination`).

### Mandatory per-package storage rules
1. **Profile-scoped paths (fail-closed):**
   - Default database path: `$DSH_HOME/data/profiles/<profileName>/conductable-<dir>/<domain>.sqlite`
     via host `dshPath('data', 'profiles', profileContext.name, 'conductable-<dir>', '<domain>.sqlite')`.
   - Default backup directory: `$DSH_HOME/backup/profiles/<profileName>/conductable-<dir>/` via
     host `dshPath('backup', 'profiles', profileContext.name, 'conductable-<dir>')`.
   - **Fail closed:** if `ctx.get('profileContext')` or `ctx.get('dshPath')` is unavailable, if
     `profileContext.name` fails safe-segment validation (`^[A-Za-z0-9][A-Za-z0-9._-]*$`, no `..`), or
     if the resolved path escapes the profile root, plugin initialization MUST throw a typed
     `StorageScopeError` rather than falling back to an unscoped shared path.
   - **Explicit override:** only an explicit plugin config `dbPath` (including `:memory:` for
     deterministic unit/contract tests) overrides the profile-scoped default; this override must be
     passed deliberately by the caller/config.
2. **No cross-package table access.** Each package owns its own SQLite file, schema, and
   `PRAGMA user_version` forward migrations + consistent `VACUUM INTO` backup-before-migrate rollback.
3. **Standard connection pragmas & resource safety:**
   - `PRAGMA journal_mode = WAL` (configurable to `DELETE`/`TRUNCATE`/`PERSIST` for non-WAL mounts)
   - `PRAGMA foreign_keys = ON`
   - `PRAGMA busy_timeout = 5000`
   - `STRICT` tables; owner-only directory (`0o700`) and file (`0o600`) creation on POSIX.
   - Open-time setup failures and all operations own `db.close()` in `try/finally`.
4. **Atomic domain + outbox writes:** every state mutation + revision increment + outbox/audit row
   commits in one `BEGIN IMMEDIATE ... COMMIT` transaction; external side effects never run inside
   a transaction.
5. **Data preservation:** plugin disposal closes `DatabaseSync` cleanly and never deletes
   `$DSH_HOME/data/profiles/<profileName>/conductable-<dir>/`.

## Consequences
- **Positive:** Full ACID multi-table transactions, secondary unique constraints (`errcode: 2067`),
  SQL-level CAS, profile isolation within a shared `DSH_HOME`, zero native-addon build/ABI risk, zero
  extra `@deepseek-ai/dsh-*` peer coupling.
- **Negative / revisited if:** conductable maintains its own lightweight `user_version` migration
  runner per package. Revisit only if a future DSH release ships a documented transactional SQL facet
  on `ctx.storage`.

## Evidence
- Real-host integration test: `tests/integration/storage/p0-d-storage.test.ts` (consumes `DSH_CLI`;
  will switch to L4's `tests/integration/support/` harness after PR #5 merges)
- Redacted real-host trace: `fixtures/traces/storage/0.4.1-alpha.1/p0-d-storage.jsonl`
- Local provisioned-host command:
  `DSH_CLI="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" corepack pnpm@11.28.5 test:integration`
