# conductable

DSH-native agent organization infrastructure: a set of independently installable DeepSeek Harness
(DSH) plugins that let humans and DSH / Codex / Claude Code sessions act as stable participants with
management, reporting, tasks, direct messaging and authorization as separate, composable concerns.

> Status: **W0 bootstrap** — workspace, boundaries, gates and evidence plumbing exist;
> no R1 capability is implemented. Normative spec: the internal spec v0.4 (not published;
> `spec p.N` references point to it), summarized in [`AGENTS.md`](AGENTS.md). Requirements: [`requirements/`](requirements/).

## Layout

```
packages/    14 independently packable DSH plugin packages (see docs/architecture.md)
examples/    third-party provider / policy / custom-client examples (api-v1 only)
tests/       architecture | contracts | integration | e2e | security | compat
fixtures/    redacted traces (per provider/version), org, db, legacy-plugins (frozen RC tarballs)
requirements/ R01–R08 acceptance contracts (pending owner confirmation; scope locked — do not edit to make tests pass)
docs/        architecture, adr/, api/, ops/, lanes/ (work-package specs), upstream-matrix, assumptions
artifacts/   p0/ observations (tracked); evidence/, packages/, tmp/ are generated (ignored)
scripts/     gate runners, packing, evidence writer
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
