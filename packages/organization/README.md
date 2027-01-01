# @conductable/organization

Profile-scoped SQLite implementation of `OrganizationRegistryV1` (`conductableOrganizationV1`),
`AuthorityAdapterV1`, and `BoundClientV1.organization` (`@conductable/api-v1/organization`).

## Purpose
Manages stable `Participant` identities, hierarchical `Scope` trees, host-bound `EndpointBinding`
epochs (one active execution binding per endpoint), acyclic per-scope `manages` relations,
cross-group `memberOf` membership, independent `reportsRoute` resolution, default-deny `Grant`
authorization with explicit deny precedence, durable audit records, pre-migration verified
`0o600` `VACUUM INTO` backups with transactional rollback, and a default personal organization
created idempotently on first start.

## Public surface
- Cordis plugin: `name = 'conductable-organization'`, `apply(ctx, config)` providing
  `conductableOrganizationV1`, registering `AuthorityAdapterV1` and the `organization` bound view
  on `conductableAccessV1`.
- Contract: `@conductable/api-v1/organization` (`OrganizationRegistryV1`, `OrganizationClientV1`)
  and `@conductable/api-v1/access` (`AuthorityAdapterV1`).

## Configuration
- `dbPath?: string`: explicit SQLite path override (e.g. `:memory:` in unit tests). When omitted,
  resolves `$DSH_HOME/data/profiles/<profileName>/conductable-organization/organization.sqlite` via
  host `profileContext` + `dshPath` and fails closed if profile scope is unavailable (ADR-0005).
- `journalMode?: 'WAL' | 'DELETE' | 'TRUNCATE' | 'PERSIST'` (default `'WAL'`).

## Limits (M2)
- Cooperative host-level authorization only; does not isolate malicious same-UID OS processes.
- Never derives authority from runtime session lineage or untrusted message text.
- Binding revocation checks root-scope `organization.revoke` (target-scope revocation is a post-M2 refinement; `T-L5-02`).
- Proof of endpoint control by external ingress during `bindEndpoint` (ADR-0007 §6 B1 remainder) is required before untrusted external ingresses bind arbitrary execution endpoints (`A-L5-03`).
- Pre-migration `*.bak` files are retained without automatic pruning (`T-L5-03`).
