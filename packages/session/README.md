# @conductable/session

Runtime session registry, lifecycle projection, durable command ledger, and volatile native request
tracking (Work package W1 · R01, R08).

## Public surface
- **Cordis plugin**: exports `name = 'conductable-session'` and `apply(ctx)` providing
  `conductableSessionV1` (`SessionServiceV1` from `@conductable/api-v1/session`).
- **Factory**: `createSessionService(options)` for deterministic testing and standalone wiring
  (supports `attachAuthorityAdapter`, `asCaller`, `reconcileProvider`, `dispose`).

## Configuration & policy
- Standalone installs enforce an explicit **owner-only** policy (`OWNER_CALLER`).
- When an organization `AuthorityAdapter` is attached, non-owner operations delegate to it; if the
  adapter is detached/unloaded, non-owner operations fail closed (`FORBIDDEN`).

## Limits (M2)
- Persistence is isolated behind a package-private `SessionRepository` using an in-memory adapter;
  ADR-0005 profile-local `node:sqlite` persistence and real-host recovery/integration gates remain
  `NOT_VERIFIED` until M3.
