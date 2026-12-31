# @conductable/messaging

Durable inbox/outbox, endpoint routing and registration, delivery receipts, wakeup policy.

- Work package: **W3** (see `docs/architecture.md` and spec p.34)
- Requirements: R03 (see `requirements/`)
- Status: **W0 scaffold** — no capability implemented. Every acceptance item is `NOT_VERIFIED`.

Compile-time dependencies: `@conductable/api-v1` only. Cross-plugin collaboration goes through
public v1 services resolved at runtime via Cordis `inject`, never through imports of other conductable
implementation packages (enforced by `tests/architecture`).

Suggested internal layout (convention, not a requirement): `src/index.ts` (activation),
`src/public/` (facade/adapter), `src/domain/`, `src/infra/` (I/O), `src/**/*.test.ts`.
