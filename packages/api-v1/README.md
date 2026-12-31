# @conductable/api-v1

conductable public API v1: DTOs, schemas, service contracts, stable error codes. Contracts only, no implementation.

- Work package: **W1** (see `docs/architecture.md` and spec p.34)
- Requirements: R07 (see `requirements/`)
- Status: **W0 scaffold** — no capability implemented. Every acceptance item is `NOT_VERIFIED`.

Public contract package. It must not depend on DSH implementation packages, databases or any
other `@conductable/*` package. Exports are limited to the declared subpaths: `./common`, `./access`, `./session`, `./organization`, `./messaging`, `./coordination`.
Contracts are drafts until P0 probes against the three real providers; see `docs/adr/0004-public-api-governance.md`.
