# @conductable/provider-dsh

Native DSH session provider (ctx.agents / sessions / persistence / approvals / tools).

- Work package: **W2a** (see `docs/architecture.md` and spec p.34)
- Requirements: R01, R03, R05 (see `requirements/`)
- Status: **W0 scaffold** — no capability implemented. Every acceptance item is `NOT_VERIFIED`.

Compile-time dependencies: `@conductable/api-v1` only. Cross-plugin collaboration goes through
public v1 services resolved at runtime via Cordis `inject`, never through imports of other conductable
implementation packages (enforced by `tests/architecture`).

Suggested internal layout (convention, not a requirement): `src/index.ts` (activation),
`src/public/` (facade/adapter), `src/domain/`, `src/infra/` (I/O), `src/**/*.test.ts`.
