# ADR-0014: Packaged DSH Desktop Install, Upgrade, and Rollback Gate (INSTALL-01)

Status: Proposed. Owner approval: required (release-gate criteria, Desktop launch contract, and R1 upgrade matrix).

## Context

`R08` (`INSTALL-01`, spec p.15, spec p.31, spec p.32, spec p.36, spec p.37) requires verifying clean-profile installation, upgrade, rollback, and uninstall/reinstall of conductable's independently packed plugins on the **unmodified packaged DeepSeek Harness (DSH) Desktop** application — not only the headless CLI.

Today, `scripts/test-install.mjs` packs tarballs via `scripts/pack-all.mjs`, serves them over a disposable loopback npm registry, and exercises `dsh plugin add/remove` and `dsh --profile web` boot/upgrade/rollback on synthetic `0.0.0 -> 0.0.1` versions. That proves CLI plugin resolution, but leaves four R08/R07 gaps before R1:

1. Packaged Desktop `.app` launch, Desktop profile plugin loading, Electron `userData` isolation, and UI/runtime activation are not exercised (spec p.31, spec p.37).
2. No user data, SQLite state, or custom `cordis.patch.yml` / plugin config is seeded before upgrade or verified after upgrade and rollback (spec p.31, spec p.32, spec p.37).
3. Host and `@conductable/api-v1` version-range negotiation (including deterministic refusal of incompatible versions) is not tested inside `INSTALL-01` (spec p.15, spec p.16, spec p.36, spec p.37 E07).
4. `INSTALL-01` is not yet wired into `macos-latest` CI against the pinned DMG.

## Decision

Extend `scripts/test-install.mjs` (wave 2) so `INSTALL-01` proves the full packaged-Desktop lifecycle in an isolated `DSH_HOME` and disposable Electron `--user-data-dir`, with zero workspace links, zero source-checkout dependencies, and zero access to the owner's `~/.dsh`, `~/.codex`, `~/.claude`, or ordinary Desktop `userData` directory.

### 1. Install, upgrade, and rollback path

- **Artifact integrity**: Consume frozen packed tarballs from `pnpm pack:all` (or `--packages-dir <frozen-rc-dir>`) verified against `SHA256SUMS` and `manifest.json` (spec p.37). Serve them over a disposable loopback registry (`@conductable:registry`) so inter-package dependencies resolve strictly from packed tarballs.
- **Clean install**: On a fresh isolated `DSH_HOME` and disposable `--user-data-dir`, install `@conductable/bundle` plus an independent third-party/example plugin (`@conductable/example-provider`) into the Desktop profile via the official DSH plugin install flow (`dsh plugin add` / Desktop plugin manager). Verify `--dump-config` lists all expected plugin IDs, boot the **packaged Desktop `.app`**, and verify clean activation (HTTP/runtime health ready, zero `startup-*.log` crash logs, zero unresolved Cordis service-pending warnings for installed plugins).
- **Upgrade**: Snapshot pre-upgrade profile state (SQLite DBs + profile config + installed plugin manifest), then upgrade `@conductable/bundle` (and separately test upgrading conductable while holding a frozen third-party RC plugin unmodified, spec p.15, spec p.36). Relaunch packaged Desktop with the same lifecycle `DSH_HOME` and `--user-data-dir` and verify the new versions activate cleanly with all seeded data intact.
- **Rollback**: Restore the pre-upgrade plugin versions (`base`) and pre-upgrade database/config snapshot (spec p.32, spec p.37). Relaunch packaged Desktop and verify clean boot, schema compatibility, and data continuity with no half-migrated state.
- **Independent uninstall/reinstall**: Remove `@conductable/example-provider`, verify it disappears from `--dump-config` while `@conductable/bundle` and all session/org/message data remain intact (spec p.20, spec p.31), then reinstall it and verify re-activation.

### 2. Version negotiation with the host (`engines.dsh` and `api-v1` range)

`INSTALL-01` must verify both compatibility axes independently (spec p.15, spec p.16, spec p.36, spec p.37):

1. **Host support matrix (`engines.dsh` and `@deepseek-ai/cordis` peer range)**: Verify installed packages satisfy the actual packaged Desktop version (`Info.plist` / `dsh --version`) and bundled Cordis version. Inject a negative test plugin declaring an incompatible `engines.dsh` range (e.g. `>=0.5.0`) and assert installation or activation fails clearly with a structured `UNSUPPORTED` diagnostic without crashing the host or corrupting the profile.
2. **Public API compatibility (`@conductable/api-v1` package constraint vs runtime `ProviderRegistrationV1.apiRange`)**: Distinguish the two layers explicitly:
   - *Package-level dependency / peer constraint*: e.g. `@conductable/provider-dsh` currently declares `@conductable/api-v1` as a workspace/package dependency (and external extensions may declare `peerDependencies["@conductable/api-v1"]`) checked at install time.
   - *Runtime registration negotiation*: providers and extensions separately register `ProviderRegistrationV1.apiRange` (e.g. `^1.0.0`) with the host/session registry on boot.
   - `INSTALL-01` must exercise runtime refusal using an **installable** negative fixture (valid package manifest that passes `dsh plugin add`) whose runtime `ProviderRegistrationV1.apiRange` targets an unsupported range (e.g. `^2.0.0` against a v1-only host), asserting deterministic runtime registry refusal (`UNSUPPORTED`, spec p.16, spec p.37 E07) while healthy plugins in the same profile keep running — so a package-manager install error cannot substitute for runtime registry refusal.

### 3. User-data and configuration survival across upgrade and rollback

Before triggering the upgrade step, `scripts/test-install.mjs` must seed real profile state on the base install (spec p.31, spec p.32, spec p.37):

- **Durable store records**: At least one session binding (managed/adopted), organization participant + binding epoch + grant, durable inbox/outbox message, and (once wave-2 packages land) a task and decision record in the profile-local SQLite store.
- **User configuration & patches**: A user-edited profile config override / custom `cordis.patch.yml` entry and an independently installed third-party example plugin.
- **Volatile native request**: A pending native approval/question record to verify restart/upgrade safety.

Post-upgrade assertions (after packaged Desktop relaunch):
- User config overrides and custom patches are preserved byte-for-byte (or semantically merged without dropping user keys).
- All seeded durable records are readable with identical IDs, epochs, and payloads; schema migration ran idempotently and wrote a pre-migration backup (spec p.32).
- The pre-upgrade volatile native request is **expired/rejected** on replay, never resurrected (spec p.25, spec p.32).
- The unmodified frozen example plugin continues to activate against the upgraded host/bundle.

Post-rollback assertions:
- Restoring the pre-upgrade backup and base plugin versions boots cleanly and preserves the pre-upgrade seeded records without schema errors.

### 4. Running `INSTALL-01` in CI on `macos-latest` (no owner profile)

- **Provisioning**: Reuse the `.github/workflows/ci.yml` `host` job's `macos-latest` (arm64) DMG provisioning: fetch the pinned DMG, verify `DSH_DMG_SHA256`, mount via `hdiutil attach -nobrowse -readonly`, copy `.app` with `ditto`, verify `codesign --verify --deep --strict`, `TeamIdentifier`, and `spctl --assess --type execute`, then delete the DMG (never cached, uploaded, or committed).
- **Strict dual-path isolation (`DSH_HOME` + Electron `userData`)**: At pinned upstream `c66d09512`, `apps/desktop/src/settings-file.ts` separates Electron `userData` from `DSH_HOME`, and `apps/desktop/src/main.ts` writes Desktop state (such as the locale cache) into `userData` on startup. Isolating `DSH_HOME` alone is therefore insufficient and could mutate an owner's ordinary Desktop profile on local runs.
  - Export an isolated `DSH_HOME` under `artifacts/tmp/<run>/dsh-home` **and** pass a disposable `--user-data-dir=<run>/user-data` (matching upstream `apps/desktop/tests/packaged-chat/desktop.mjs`) with a stripped `SAFE_ENV_KEYS` environment (`DSH_TELEMETRY_DISABLED=1`, disposable `NPM_CONFIG_USERCONFIG`).
  - Reuse the same disposable `--user-data-dir` and `DSH_HOME` only within the single tested install → upgrade → rollback lifecycle, never across runs.
  - Refuse any resolved path inside `~/.dsh`, `~/.codex`, `~/.claude`, or the OS default Electron `userData` directory (e.g. `~/Library/Application Support/DeepSeek Harness`).
  - Verify the effective Desktop `userData` and `DSH_HOME` paths before any destructive step (upgrade, rollback, uninstall) and **fail closed** (`FAIL`, aborting before mutation) if isolation cannot be confirmed.
- **Packaged Desktop launch on headless CI**: Launch `"$DSH_APP/Contents/MacOS/DeepSeek Harness"` directly (avoiding `open -a` LaunchServices session reuse) with isolated `DSH_HOME`, `--user-data-dir`, and `--profile desktop` (or the documented Desktop profile flag) under a bounded startup timeout. Verify the Desktop runtime's local readiness signal, Electron main-process liveness, and absence of `startup-*.log` errors; shut down via `SIGTERM` with bounded `SIGKILL` fallback.
- **Scheduling & locking**: Locally run via `pnpm test:install` under `scripts/with-host-lock.mjs`. In CI, run on `macos-latest` for `integration/**`, `train/**`, release candidates, and PRs touching packaging/install paths (`scripts/pack-all.mjs`, `scripts/test-install.mjs`, `packages/bundle/`, `package.json`).

### 5. Failure handling and evidence

- **Status vocabulary** (spec p.37):
  - `NOT_VERIFIED` (exit 3): packaged `.app` absent locally, or pinned DMG source unreachable in CI (network/HTTP error). Never reported as `PASS`; release CI must treat `NOT_VERIFIED` as blocking.
  - `FAIL` (exit 1): DMG checksum/codesign/Gatekeeper mismatch, tarball `SHA256SUMS` mismatch, unconfirmed `DSH_HOME`/`userData` isolation (fail closed), plugin install/boot error, fatal `startup-*.log`, lost user config/data, incompatible version silently accepted, or rollback failure.
  - `PASS` (exit 0): every stage (pack integrity, verified dual-path isolation, Desktop install, negative host/runtime version-negotiation refusal, seeded data upgrade, rollback, uninstall/reinstall) verified.
- **Cleanup & forensics**: Always close the loopback registry, terminate any spawned Desktop/CLI child processes, and emit a redacted evidence bundle under `artifacts/evidence/INSTALL-01/<timestamp>/manifest.json` (recording DSH Desktop/CLI versions, tarball SHA-256s, verified isolated path roots, per-stage timings, and sanitized logs). Preserve `workDir` when `KEEP_DSH_TMP=1` for debugging; otherwise remove it in `finally`.

## Alternatives considered

- **CLI-only `dsh --profile web` gate**: Insufficient for R08 — does not prove Electron/Desktop packaging, `.app` bundle loading, Desktop profile layout, or GUI plugin registration (spec p.37).
- **Isolating `DSH_HOME` without `--user-data-dir`**: Rejected — leaves Electron `userData` pointing at the owner's ordinary Desktop state directory on local runs.
- **Testing via workspace links (`pnpm link`)**: Rejected — hides missing `files`/`exports`, unresolved peer/runtime dependencies, and broken tarball manifests.
- **Caching the DMG in GitHub Actions cache**: Rejected — redistributes third-party binaries and bypasses per-run integrity verification.

## Consequences

- `scripts/test-install.mjs` becomes the single executable source of truth for `INSTALL-01` across local macOS development and `macos-latest` CI.
- Requires wave-2 coordination/UI readiness before seeding task/decision/UI state; earlier iterations can seed session/org/messaging state and record unimplemented domains explicitly in the manifest.
- Adds ~2–4 minutes of `macos-latest` CI time on install/integration runs; mitigated by path-scoped triggering on PRs.

## Open questions for the owner

1. **Official R1 Desktop artifact & platforms**: What is the exact RC/first-stable DSH Desktop version and official download URL (replacing the preview mirror), and are Windows/Linux packaged installers in R1 CI scope or supervised manual acceptance?
2. **R1 distribution channel**: Will users install conductable from the official DSH plugin marketplace, public npm, or signed release tarballs — and should `INSTALL-01` validate a staging marketplace/registry in addition to packed tarballs?
3. **Packaged Desktop headless CI contract**: Does packaged DSH Desktop officially support `DSH_HOME` + `--user-data-dir` + `--profile` + a non-interactive/headless readiness probe on `macos-latest` without triggering macOS TCC/GUI prompts, or is an upstream DSH flag/hook required?
4. **Upgrade matrix & rollback semantics**: Which exact upgrade directions are mandatory for R1 (older conductable RC → final on same DSH, same conductable across DSH versions, or both), and is backup-and-restore sufficient for rollback (vs explicit SQLite down-migrations)?

## Evidence / revisit trigger

Revisit when the owner answers Open Questions 1–4, when the first DSH RC Desktop DMG is pinned in `docs/upstream-matrix.md`, or before implementing wave-2 `scripts/test-install.mjs` changes.
