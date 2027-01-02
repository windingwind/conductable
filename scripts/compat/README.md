# Compatibility Fixture Scripts (`scripts/compat/`)

Scripts supporting `COMP-01`, `COMP-02`, `COMP-03`, and `E07-compat`:

- `build-rc-fixture.mjs`: packs the current `@conductable/api-v1` development fixture and verifies `fixtures/legacy-plugins/api-v1-rc-fixture.json`.
- `pack-rc-baseline.mjs`: packs a content-addressed `@conductable/api-v1` tarball + pre-compiled `rc-consumer` from a git ref, and verifies retained frozen-RC artifact directories with zero compilation.
- `repin-rc-baseline.mjs`: single-step re-pinning tool that packs `@conductable/api-v1`, `rc-consumer`, and all three runnable example plugins (`examples/provider`, `examples/policy`, `examples/custom-client`) from a pinned `main` commit, updates `fixtures/legacy-plugins/comp01-baseline.json` (`isRealFrozenRc: true`, `examplesRunnableInBaseline: true`), and verifies the retained bundle.

## Re-pinning the COMP-01 Baseline After W2 IC Merges to `main`

Run from a clean checkout (`git status --porcelain` empty) with dependencies installed (`corepack pnpm install --frozen-lockfile`) and workspace packages built (`corepack pnpm build`):

```bash
git fetch origin main
W2_MAIN_SHA="$(git rev-parse --verify origin/main^{commit})"

# 1. Single-step pack, update comp01-baseline.json (isRealFrozenRc=true, examplesRunnableInBaseline=true), and verify hashes:
node scripts/compat/repin-rc-baseline.mjs --ref "$W2_MAIN_SHA"

# 2. Verify zero-compilation COMP-01 (now PASS against runnable examples) and E07-compat:
env -u CONDUCTABLE_COMP01_FROZEN_DIR corepack pnpm exec vitest run \
  tests/compat/comp01-baseline-tarball.test.ts \
  tests/compat/comp01-runnable-examples.test.ts \
  tests/compat/e07-compat.test.ts
```

### Dry-Run (No Repo Files Modified)

To test the full re-pinning pipeline against any commit (such as `HEAD` on `integration/w2`) without modifying `fixtures/legacy-plugins/comp01-baseline.json`:

```bash
node scripts/compat/repin-rc-baseline.mjs --ref HEAD --dry-run
```

Dry-run outputs the retained bundle and `comp01-baseline.dryrun.json` under `artifacts/tmp/repin-dryrun-<baselineId>/`.
