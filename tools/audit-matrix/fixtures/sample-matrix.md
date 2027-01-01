# M2 Audit Response — Fixture

| ID | Disposition | Status (`integration/m2`) | Owning PR | Commit | Regression Test ID | Command | Environment | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| B1 | Accepted (P0, ADR-0007 §6 — human text preserved) | `OPEN` | `#25` (open, L5) | — | — | `scripts/ci-gate.sh test:security` | Node `v24.21.0` | `OPEN` |
| M1 | Accepted (P0, check order adjusted per §4) | `OPEN` | `#15` (open, L1) | — | — | `pnpm test:unit` | Node `v24.21.0` | `OPEN` |
| M10 | Accepted (P1) | `MERGED` | `#12` (L2) | — | — | `pnpm test:unit` | Node `v24.21.0` | `OPEN` |
| m1 | Accepted (P1) | `OPEN` | `#15` (open, L1) | — | — | `pnpm test:unit` | Node `v24.21.0` | `OPEN` |
| m3 | Accepted (P1) | `OPEN` | none yet (L6) | — | `tests/architecture/boundaries.test.ts` | `pnpm test:architecture` | Node `v24.21.0` | `OPEN` |

## Rejected / Modified Recommendations

- Human note must remain verbatim.
