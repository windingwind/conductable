# ADR-0014: Packaged DSH Desktop Install, Upgrade, and Rollback Gate (INSTALL-01)

Status: Partially accepted (`D316, 2027-01-01`). Q1 (platforms), Q4 (upgrade matrix & rollback), and second DSH host pin (`0.4.1-alpha.2`) are decided; Q2 (R1 distribution channel) remains open until release time.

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
- **Upgrade (both directions, `D316, 2027-01-01`)**:
  - *Conductable upgrade on the same DSH host*: Snapshot pre-upgrade profile state (SQLite DBs + profile config + installed plugin manifest), then upgrade `@conductable/bundle` (and hold a frozen third-party RC plugin unmodified, spec p.15, spec p.36). Relaunch packaged Desktop with the same lifecycle `DSH_HOME` and `--user-data-dir` and verify the new versions activate cleanly with all seeded data intact.
  - *Cross-host DSH upgrade with the same conductable install*: Snapshot pre-upgrade profile state, then launch the newer verified packaged DSH Desktop (`0.4.1-alpha.2`, verified by SHA-256, `codesign --verify --deep --strict`, `TeamIdentifier=NAN929V4UM`, and Gatekeeper `spctl`) against the same isolated `DSH_HOME` and `--user-data-dir` with the existing conductable plugins unchanged. Verify clean activation, fresh per-boot activity, bundled Cordis peer compatibility, and survival of all seeded data and user patches.
- **Rollback (`D316, 2027-01-01`)**: Backup-and-restore of the pre-upgrade DB/config snapshot (no SQLite down-migrations required, spec p.32, spec p.37). Restore the pre-upgrade plugin versions (`base`) and/or revert to the pre-upgrade DSH Desktop (`0.4.1-alpha.1`), restore the pre-upgrade database/config snapshot (clearing stale `-wal`/`-shm` sidecars after verifying source SHA-256 digests), relaunch packaged Desktop, and verify clean boot, schema compatibility, and data continuity with no half-migrated state.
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
- **Scheduling & locking**: Locally run via `pnpm test:install` under `scripts/with-host-lock.mjs`. In CI, run on `macos-latest` only (`D316, 2027-01-01`) for `integration/**`, `train/**`, release candidates, and PRs touching packaging/install paths (`scripts/pack-all.mjs`, `scripts/test-install.mjs`, `packages/bundle/`, `package.json`).

### 4b. Windows and Linux supervised manual acceptance checklist (`D316, 2027-01-01`)

Automated `INSTALL-01` CI runs on `macos-latest` only. Before R1 sign-off on Windows and Linux, run a supervised manual acceptance pass on an unmodified official packaged DSH Desktop installer for each target OS (do not automate in CI) and record evidence alongside the release checklist (spec p.37):

1. **Clean isolated profile**: Provision a fresh OS user or disposable `DSH_HOME` + `--user-data-dir` (never the operator's ordinary Desktop profile). Verify the official installer checksum and vendor signature (Authenticode on Windows; vendor checksum/GPG signature on Linux).
2. **Packaged tarball install**: Serve the frozen `pnpm pack:all` tarballs (verified against `SHA256SUMS`) from a local loopback registry (`@conductable:registry`) and install `@conductable/bundle` + `@conductable/example-provider` into the `desktop` profile. Launch packaged Desktop and confirm all plugins activate with zero `startup-*.log` errors.
3. **Seed, upgrade, and rollback**: Seed session/org/messaging state and a custom `cordis.patch.yml` marker; snapshot the profile DB and config; upgrade `@conductable/bundle` (same host) and upgrade DSH Desktop (base → newer official build) against the same profile; verify data and user patch survive; restore the pre-upgrade snapshot and base versions and verify clean relaunch and data continuity.
4. **Uninstall/reinstall & negative check**: Remove and reinstall `@conductable/example-provider` without disturbing `@conductable/bundle` or user data; confirm an incompatible `engines.dsh` plugin is refused without corrupting the profile.
5. **Evidence record**: Record OS/arch, exact DSH Desktop version/hash, conductable commit + tarball SHA-256s, observed status (`PASS` / `FAIL` / `NOT_VERIFIED`), and redacted logs/screenshots. Any unexecuted platform stays `NOT_VERIFIED`.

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

1. **Official R1 Desktop artifact & platforms** — *Partially answered (`D316, 2027-01-01`)*: `INSTALL-01` automation is **macOS CI only**; Windows and Linux are **supervised manual acceptance** (checklist in §4b above, not automated). The second preview build (`0.4.1-alpha.2`, `dmg2`) is pinned in `docs/upstream-matrix.md` via the same mirror with independent SHA-256, Developer ID `TeamIdentifier=NAN929V4UM`, and Gatekeeper verification (never committed, cached, or re-hosted). Final R1 stable DSH Desktop version/URL still awaits upstream release confirmation.
2. **R1 distribution channel** — **STILL OPEN (`D316, 2027-01-01`)**: Deferred to release time (official DSH plugin marketplace vs public npm vs signed release tarballs). Until decided, `INSTALL-01` validates **packed tarballs over the disposable loopback registry only** and must never publish anything to any external registry.
3. **Packaged Desktop headless CI contract** — *Empirically verified on macOS `0.4.1-alpha.1` / `0.4.1-alpha.2`*: Direct launch with isolated `DSH_HOME`, `--user-data-dir`, and `--remote-debugging-port=0` boots without triggering macOS TCC/GUI prompts; keep watching upstream releases for an official headless readiness flag.
4. **Upgrade matrix & rollback semantics** — *Answered (`D316, 2027-01-01`)*: **BOTH** upgrade directions are mandatory for R1 (older conductable RC → final on the same DSH host, AND same conductable across DSH `0.4.1-alpha.1` → `0.4.1-alpha.2`). **Rollback** is satisfied by **backup-and-restore of the pre-upgrade DB/config snapshot** (no SQLite down-migrations required).

## Evidence / revisit trigger

Revisit when Q2 (R1 distribution channel) is decided at release time, or when the first official DSH RC/stable Desktop DMG replaces the `0.4.1-alpha.1` / `0.4.1-alpha.2` preview pins in `docs/upstream-matrix.md`.
