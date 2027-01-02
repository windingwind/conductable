# Compatibility Fixture Scripts (`scripts/compat/`)

Scripts supporting `COMP-01`, `COMP-02`, `COMP-03`, and `E07-compat`:

- `build-rc-fixture.mjs`: packs the current `@conductable/api-v1` development fixture and verifies `fixtures/legacy-plugins/api-v1-rc-fixture.json`.
- `pack-rc-baseline.mjs`: packs a content-addressed `@conductable/api-v1` tarball + pre-compiled `rc-consumer` from a git ref, and verifies retained frozen-RC artifact directories with zero compilation.
- `repin-rc-baseline.mjs`: single-step re-pinning tool that stages `@conductable/api-v1`, `rc-consumer`, and all three runnable example plugins (`examples/provider`, `examples/policy`, `examples/custom-client`) from a pinned `main` commit in a fresh temp directory, verifies hashes and example runnability before publishing, refuses occupied/unsafe destinations, and updates `fixtures/legacy-plugins/comp01-baseline.json` (`isRealFrozenRc: true`, `examplesRunnableInBaseline: true`).
- `check-r1-distribution.mjs`: R1 distribution readiness checker (`ADR-0014` / `D316`); packs all 15 npm-bound `packages/*` into `artifacts/tmp/`, audits `package.json` metadata and tarball contents (zero publish), and optionally (`--with-dsh`) installs every packed DSH plugin tarball into a disposable DSH test profile via `dsh plugin add`.

## Re-pinning the COMP-01 Baseline After W2 IC Merges to `main`

Run from a clean checkout (`git status --porcelain` empty) with dependencies installed (`corepack pnpm install --frozen-lockfile`) and workspace packages built (`corepack pnpm build`):

```bash
git fetch origin main
W2_MAIN_SHA="$(git rev-parse --verify origin/main^{commit})"
SHORT_SHA="${W2_MAIN_SHA:0:7}"

# 1. Cut a candidate branch from origin/main, then pack, verify runnability, and update comp01-baseline.json:
git checkout -b "chore/repin-w2-rc-${SHORT_SHA}" origin/main
node scripts/compat/repin-rc-baseline.mjs --ref "$W2_MAIN_SHA"

# 2. Commit the retained fixture bundle and updated comp01-baseline.json on the candidate branch
#    so HEAD advances past W2_MAIN_SHA (preserving the distinct-commit cross-ref check in comp01-baseline-tarball.test.ts):
git add "fixtures/legacy-plugins/w2-rc-${SHORT_SHA}" fixtures/legacy-plugins/comp01-baseline.json
git commit -m "test(compat): pin frozen W2 RC baseline from main ${SHORT_SHA} (isRealFrozenRc=true, examplesRunnableInBaseline=true)"

# 3. Verify zero-compilation COMP-01 (now PASS against runnable examples) and E07-compat:
env -u CONDUCTABLE_COMP01_FROZEN_DIR corepack pnpm exec vitest run \
  tests/compat/comp01-baseline-tarball.test.ts \
  tests/compat/comp01-runnable-examples.test.ts \
  tests/compat/e07-compat.test.ts
```

Notes:
- Non-dry-run `--out` must reside inside the repository (and be unoccupied) so `retainedArtifactsDir` stays a portable repo-relative path without requiring `CONDUCTABLE_COMP01_FROZEN_DIR`.
- If you run against a checkout that is already ahead of `W2_MAIN_SHA` (for example `integration/w2`), `HEAD` already differs from `W2_MAIN_SHA`, though committing on a clean tree is still required for `gitDirty: false` evidence.

### Dry-Run (No Repo Files Modified)

To test the full re-pinning pipeline against any commit (such as `HEAD` on `integration/w2`) without modifying `fixtures/legacy-plugins/comp01-baseline.json`:

```bash
node scripts/compat/repin-rc-baseline.mjs --ref HEAD --dry-run
```

Dry-run is restricted to scratch space (`artifacts/tmp/` or OS temp dir), refuses non-empty destinations, and writes the verified bundle + `comp01-baseline.dryrun.json` under `artifacts/tmp/repin-dryrun-<baselineId>/`.

## R1 Distribution Readiness & Release-Prep Notes (`ADR-0014` / `D316` / `D323`)

- **License (`D323`):** MIT (`LICENSE` at repo root; copied into each workspace package and verified byte-for-byte in `check-r1-distribution.mjs` so every packed tarball carries `LICENSE`).
- **R1 target versions (`D323`, applied only in the owner-approved release-prep PR at R1 go):**
  - `@conductable/api-v1`: `1.0.0`
  - All other 14 R1 publishable `packages/*` (`session`, `provider-dsh`, `provider-codex`, `provider-claude`, `organization`, `messaging`, `coordination`, `agent-tools`, `conductor`, `channel-telegram`, `channel-discord`, `channel-feishu`, `ui`, `bundle`): `0.1.0`
- **Remaining release-prep changes (blocked until explicit owner R1 go):** remove `"private": true`, set `"publishConfig": { "access": "public", "provenance": true }`, and bump versions from `0.0.0` to the `D323` targets above.
- **Audit command (no publish):** `node scripts/compat/check-r1-distribution.mjs [--with-dsh]`
