# @conductable/organization

Profile-scoped SQLite implementation of `OrganizationServiceV1` (`conductableOrganizationV1`).

## Purpose
Manages stable `Participant` identities, hierarchical `Scope` trees, host-bound `EndpointBinding`
epochs, acyclic per-scope `manages` relations, cross-group `memberOf` membership, independent
`reportsRoute` resolution, default-deny `Grant` authorization with explicit deny precedence,
durable audit records, and a default personal organization created idempotently on first start.

## Public surface
- Cordis plugin: `name = 'conductable-organization'`, `apply(ctx, config)` providing `conductableOrganizationV1`.
- Contract: `@conductable/api-v1/organization` (`OrganizationServiceV1`).

## Configuration
- `dbPath?: string`: explicit SQLite path override (e.g. `:memory:` in unit tests). When omitted,
  resolves `$DSH_HOME/data/profiles/<profileName>/conductable-organization/organization.sqlite` via
  host `profileContext` + `dshPath` and fails closed if profile scope is unavailable (ADR-0005).
- `journalMode?: 'WAL' | 'DELETE' | 'TRUNCATE' | 'PERSIST'` (default `'WAL'`).

## Limits
- Cooperative host-level authorization only; does not isolate malicious same-UID OS processes.
- Never derives authority from runtime session lineage or untrusted message text.
