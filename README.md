# conductable

DSH-native agent organization infrastructure: a set of independently installable DeepSeek Harness
(DSH) plugins that let humans and DSH / Codex / Claude Code sessions act as stable participants with
management, reporting, tasks, direct messaging and authorization as separate, composable concerns.

> Status: **Wave 2 / Production Integration (`D326`)** — M2 core packages (`api-v1`, `session`,
> `provider-dsh`/`-codex`/`-claude`, `organization`, `messaging`, `agent-tools`) are merged on
> `main`; Wave-2 capabilities (`coordination`, `conductor`, `channel-telegram`/`-discord`/`-feishu`,
> `ui`, runnable examples, `INSTALL-01`, `COMP-01..03`, `E01–E07`) are implemented on
> `integration/w2`, with production default wiring and release hardening (`PI-01..08`, `CLEAN-01`)
> underway prior to R1. Normative spec: the internal spec v0.4 (not published; `spec p.N`
> references point to it), summarized in [`AGENTS.md`](AGENTS.md). Requirements:
> [`requirements/`](requirements/). License: [MIT](LICENSE) (`D323`).

## Layout

```
packages/     15 independently packable @conductable/* packages (13 DSH plugins + api-v1 + bundle; see docs/architecture.md)
examples/     third-party provider / policy / custom-client examples (api-v1 only; private pre-release fixtures)
tests/        architecture | contracts | integration | host | probes | e2e | security | compat | smoke
fixtures/     redacted traces (per provider/version), org, db, legacy-plugins (frozen RC baseline & consumer)
requirements/ R01–R08 acceptance contracts (owner-confirmed; scope locked — do not edit to make tests pass)
docs/         architecture, adr/, api/, ops/, delivery/, upstream-matrix, assumptions
tools/        audit-matrix | evidence-index | ic-build | ic-dryrun | merge-pr | pr-loop
artifacts/    p0/ observations (tracked); evidence/, packages/, tmp/ are generated (ignored)
scripts/      gate runners, packing, install gate, compat/re-pin & R1 distribution readiness checks, evidence writer
```

## Quick start

```sh
corepack enable            # pnpm 11.28.5 from packageManager
pnpm install --frozen-lockfile
pnpm lint && pnpm typecheck && pnpm build && pnpm test
pnpm pack:all              # tarballs + SHA256SUMS + manifest under artifacts/packages/<stamp>/
```

Gate commands from spec p.37 all exist. Gates with no implementation exit **3** and print/record
`NOT_VERIFIED`; they never report success. Development environment, isolated `DSH_HOME` usage and
host probes: [`docs/ops/dev-environment.md`](docs/ops/dev-environment.md).
