# @conductable/bundle

Recommended, tested composition of conductable plugins. Configuration only, no business logic.

- Work package: **W6** (see `docs/architecture.md` and spec p.34)
- Requirements: R07, R08 (see `requirements/`)
- Status: **W0 scaffold** — no capability implemented. Every acceptance item is `NOT_VERIFIED`.

Composition only: this package must not contain source code. It pins tested versions of the
conductable plugin packages and ships `cordis.patch.yml`. Channel rows are inserted disabled; users enable
them explicitly after authorizing a bot/account (spec p.12).
