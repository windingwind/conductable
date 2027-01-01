# @conductable/api-v1

conductable public API v1: DTOs, schemas, service contracts, stable error codes, and browser-safe primitives. Contracts only, no implementation.

- Work package: **W1** (see `docs/architecture.md` and internal spec v0.4 p.34)
- Requirements: R07 (see `requirements/R07.yaml`)
- Status: **M2 v1 contract baseline** — `./common`, `./access`, `./session`, `./organization`, and `./messaging` are active v1 contracts (pre-M2 deprecated types removed); `./coordination` currently exports only `COORDINATION_SERVICE_KEY` (W4 pending).

## Package Rules

- Must not depend on DSH implementation packages, databases, Node-only `Buffer`/built-ins, or any other `@conductable/*` package (enforced by `tests/architecture/boundaries.test.ts` and `tests/compat/`).
- Public entry points are limited to the declared exports in `package.json`: `.`, `./common`, `./access`, `./session`, `./organization`, `./messaging`, and `./coordination`.
- Contracts stay `0.x` until the R1 freeze candidate; see `docs/adr/0004-public-api-governance.md` and `docs/adr/0007-host-bound-identity.md`.
