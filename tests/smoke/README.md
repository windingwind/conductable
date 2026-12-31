# Real smoke drivers

`pnpm test:smoke:<target>` runs `scripts/smoke.mjs <target>`, which loads `tests/smoke/<target>.mjs` and
writes `artifacts/evidence/<test>/<run>/manifest.json`. A missing driver records `NOT_VERIFIED`.

| Target | Test | Owner | Driver |
| --- | --- | --- | --- |
| `dsh` | PROV-01 | L4 | `tests/smoke/dsh.mjs` |
| `codex` | PROV-02 | L2 | `tests/smoke/codex.mjs` |
| `claude` | PROV-03 | L3 | `tests/smoke/claude.mjs` |
| `channels` | E04-channels | wave 2 | `tests/smoke/channels.mjs` |

## Driver contract

```js
export const requirement = 'R01'
export const test = 'PROV-02'
/** @returns {Promise<{ status, expected, actual, versions?, environment?, trace?, sideEffects?, notes? }>} */
export async function run() { /* real host/provider run */ }
```

- Real only: drive the pinned DSH CLI / real provider in an isolated `DSH_HOME` under `artifacts/tmp/`
  (`tests/integration/support/`), never `~/.dsh`. A fake run is not a smoke result.
- `PASS` requires both `expected` and `actual`; record pinned versions in `versions` and redacted
  trace paths in `trace`.
- Unavailable credentials or host → return `BLOCKED` or `NOT_VERIFIED` with the reason in `notes`.
- Thrown errors become `FAIL` with only the error class and message recorded, so keep secrets and raw
  provider output out of error messages.
