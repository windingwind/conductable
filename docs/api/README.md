# Public API reference

Generated/maintained per seam once drafted. Source of truth is `packages/api-v1/src/<subpath>/`.
Governance: [ADR-0004](../adr/0004-public-api-governance.md). Inventory (spec p.17):

| Subpath | Service key | Owner lane | State |
| --- | --- | --- | --- |
| `@conductable/api-v1/common` | — | L1 | error codes, `Disposer` |
| `@conductable/api-v1/session` | `conductableSessionV1` | L1 | draft (provider SPI, commands, events); changes pending ADR-0006/0007 |
| `@conductable/api-v1/organization` | `conductableOrganizationV1` | L5 | draft; identity and error model change pending ADR-0007 |
| `@conductable/api-v1/messaging` | `conductableMessagingV1` | L5 | draft; identity and error model change pending ADR-0007 |
| `@conductable/api-v1/coordination` | `conductableCoordinationV1` | L3 (wave 2) | not defined |
