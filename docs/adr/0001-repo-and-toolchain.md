# ADR-0001: Repository layout and toolchain

Status: Accepted (within implementer authority: private tooling choices).

## Context
Spec pp.12, 33–34 require one repo, one pnpm lockfile and the 14 independently releasable packages,
with lint/TS/build/architecture tests, CI and changesets.

## Decision
- pnpm workspace (`packages/*`, `examples/*`), `packageManager: pnpm@11.28.5` — the same pnpm the
  pinned DSH runtime bundles and uses for `dsh plugin` installs.
- TypeScript `~6.0.3`, `tsc -b` project references, ESM `NodeNext`, output `lib/` with `.d.ts`.
  Aligned with upstream DSH (`typescript ^6.0.3`); TS 7 is deliberately not adopted yet.
- vitest `~4.1.12` with one project per gate suite (`tests/suites.json`); oxlint `1.81.0` (upstream
  pin); changesets for independent SemVer.
- Node for conductable builds: `.node-version` = 24.22.3 (the DSH bundled runtime). Root `engines.node`
  allows `>=24.21.0` so the current dev machine (24.21.0) works; CI uses 24.22.3.
- Package scope `@conductable/*` as named in the spec (npm scope ownership: open question, see
  `docs/assumptions.md`).

## Alternatives
tsdown/bundling per package (upstream uses it for apps): rejected for now — plugins are loaded by Node
resolution inside the host and gain nothing from bundling; plain `tsc` keeps `.d.ts` exact for api-v1.
Biome/ESLint: oxlint matches upstream and is sufficient.

## Consequences
Bundling can be introduced per package later without affecting public contracts.
