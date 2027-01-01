# @conductable/session

Runtime session registry, lifecycle projection, durable command ledger, volatile native request
tracking, and internal `AccessServiceV1` host (Work package W1 · R01, R08; ADR-0006, ADR-0007).

## Public surface
- **Cordis plugin**: exports `name = 'conductable-session'` and `apply(ctx)` providing:
  - `conductableAccessV1` (`AccessServiceV1` from `@conductable/api-v1/access`), with a profile-local
    random `owner.secret` file (mode `0600`).
  - `conductableSessionV1` (`SessionRegistryV1` from `@conductable/api-v1/session`) and its
    authenticated `session` bound view (`SessionClientV1`).
- **Factories**: `createAccessService(options)` and `createSessionRegistry(options)` for
  deterministic testing and standalone wiring.

## Configuration & policy
- Standalone installs authenticate `localOwner` only; ingress credentials fail with `UNAVAILABLE`
  until an `AuthorityAdapterV1` is registered.
- Every command follows ADR-0007 §7 order: authenticate -> namespace-scoped ledger lookup ->
  authorize -> atomic reservation -> dispatch with unique per-entry correlation ID -> settle.
- Tool attachment follows ADR-0006 §2: `resolve -> provider.create (held initialPrompt) -> confirm -> send`,
  with `release()` on failure.

## Limits (M2)
- Persistence is isolated behind a package-private `SessionRepository` using an in-memory adapter;
  ADR-0005 profile-local `node:sqlite` persistence and real-host recovery/integration gates remain
  `NOT_VERIFIED` until M3.
