# ADR-0014: Packaged DSH Desktop Install, Upgrade, and Rollback Gate (INSTALL-01)

Status: Accepted (`D316, 2027-01-01`). Q1 (platforms), Q2 (R1 distribution matching standard DSH npm plugin publishing), Q4 (upgrade matrix & rollback), and second DSH host pin (`0.4.1-alpha.2`) are decided; Q3 (hosted `macos-latest` headless Desktop CI contract) remains open pending workflow wiring and a hosted run.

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
- **Scheduling & locking**: Locally run via `pnpm test:install` under `scripts/with-host-lock.mjs`. `macos-latest` is the **intended** automated CI target (`D316, 2027-01-01`) for `integration/**`, `train/**`, release candidates, and PRs touching packaging/install paths (`scripts/pack-all.mjs`, `scripts/test-install.mjs`, `packages/bundle/`, `package.json`); today `.github/workflows/ci.yml` runs `pnpm test:host` on `macos-latest`, and wiring `pnpm test:install` into CI is tracked as a separate coordinator-merged workflow change.

### 4b. Windows and Linux supervised manual acceptance checklist (`D316, 2027-01-01`)

Automated `INSTALL-01` CI targets `macos-latest` only (not yet wired in `.github/workflows/ci.yml`; Windows/Linux are not automated in CI). Before R1 sign-off on Windows and Linux, run a supervised manual acceptance pass on an unmodified official packaged DSH Desktop installer for each target OS (do not automate in CI) and record evidence alongside the release checklist (spec p.37):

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

## Distribution (`D316, 2027-01-01`)

Per owner decision `D316` (`2027-01-01`), conductable R1 is distributed using the **standard DSH plugin publishing path on the public npm registry (`https://registry.npmjs.org/`)**. No public publish, `npm login`, registry token, or dist-tag creation occurs before R1 release time on explicit owner go.

### Upstream DSH plugin install & registry mechanics (verified at `dsh-v0.4.1-alpha.1`)

- **Command & package manager**: `dsh plugin --profile <name> <pnpm-args...>` forwards verbatim to the bundled `pnpm` inside `$DSH_HOME/profiles/<name>`, initializes a base-backed profile (`@deepseek-ai/dsh-base`) on first use, and reconciles `dsh.profile.bundles` in the profile's `package.json` for every installed package declaring `dsh.bundle.patch` (`packages/boot/plugin-manager/src/operations.ts`, `docs/user/develop/basic/publish.md`).
- **Registry resolution**: Defaults to `https://registry.npmjs.org/` (`OFFICIAL_NPM_REGISTRY`) with `https://registry.npmmirror.com/` as configured public fallback (`packages/boot/plugin-manager/src/registry.ts`). Custom/scoped registries configured via pnpm (`NPM_CONFIG_USERCONFIG` / `.npmrc` `@conductable:registry=...` or `--registry <url>`) are queried alone and never fall through to a public registry.
- **Version specifiers, upgrade & remove**: Supports standard npm/pnpm specs (`pkg`, `pkg@<semver-or-tag>`, `file:/abs/path`, `link:/abs/path`, `.tgz` tarball path/URL, `github:org/repo#<sha>`). Upgrading runs `dsh plugin --profile <name> add <pkg>@<version>` (or `update`); uninstalling runs `dsh plugin --profile <name> remove <pkg>`, removing both the dependency and its `dsh.profile.bundles` layer.
- **DSH-side checks**: No central package allowlist or plugin signature check exists in DSH itself. DSH enforces:
  1. `engines.dsh` (checked pre-install via `pnpm view` and post-install/at boot via `evaluatePluginCompatibility`; decides alone when present, otherwise `@deepseek-ai/dsh*` peer ranges are checked; incompatible versions are refused unless explicitly exempted via `dsh plugin allow-version`).
  2. `dsh.bundle.platforms` (when declared).
  3. pnpm ≥10 build-script gating (`pnpm-workspace.yaml` `allowBuilds` in `build-approval.ts`): publishing **prebuilt** `dist/`/`lib/` artifacts to npm requires **zero** build-script approval from users.
  4. Standard npm tarball integrity (`dist.integrity` SHA-512 SRI verified by pnpm).

### First-party `@deepseek-ai/*` reference practice (read-only public npm check, `2027-01-01`)

- Official DSH packages publish under `@deepseek-ai/*` on `https://registry.npmjs.org/` (e.g. `@deepseek-ai/dsh@0.4.0-rc.2` / `0.4.1-alpha.2`, `@deepseek-ai/dsh-base@0.4.0-rc.2` / `0.4.1-alpha.2`, `@deepseek-ai/cordis@4.3.0` / `4.3.1-alpha.3`, `@deepseek-ai/dsh-subagent-codex@0.4.1-alpha.2`, `@deepseek-ai/dsh-browser-use@0.4.1-alpha.2`, `@deepseek-ai/dsh-webhook@0.4.1-alpha.2`, `@deepseek-ai/dsh-webhook-github@0.4.1-alpha.2`).
- Official user docs install them with `dsh plugin --profile <name> add @deepseek-ai/<pkg>` (e.g. `dsh plugin --profile web add @deepseek-ai/dsh-webhook @deepseek-ai/dsh-webhook-github`, `docs/user/guide/github-review.md`).
- Installable bundles declare `dsh.bundle.patch: "./cordis.patch.yml"`, `publishConfig.access: "public"`, prebuilt entry points in `files`, and `peerDependencies["@deepseek-ai/cordis"]`. Third-party plugins should declare `engines.dsh` (as conductable already does: `>=0.4.1-alpha.1 <0.5.0`) rather than pinning exact internal `@deepseek-ai/dsh-*` peers.
- First-party `@deepseek-ai/*` tarballs currently carry npm's standard registry ECDSA `dist.signatures` (2 signatures) and `dist.attestations: null` (no Sigstore provenance yet).

### Conductable R1 distribution design

- **Scope & package names**: `@conductable/*` on `https://registry.npmjs.org/`.
  - *Current workspace snapshot*: 14 packages (`@conductable/api-v1`, `session`, `provider-dsh`, `provider-codex`, `provider-claude`, `organization`, `messaging`, `coordination`, `agent-tools`, `conductor`, `channel-telegram`, `channel-discord`, `ui`, `bundle`).
  - *Planned R1 publish set*: the 14 packages above **plus** `@conductable/channel-feishu` (owner decision D315) so `@conductable/bundle` resolves its full R1 dependency closure on npm. `@conductable/example-provider`, `@conductable/example-policy`, and `@conductable/example-custom-client` are **pre-release / loopback-only extension fixtures** (validated in `INSTALL-01` and `test:compat`, not published to public npm unless explicitly added to the R1 publish list).
  - *Scope availability (read-only check, `2027-01-01`, unconfirmed)*: `GET https://registry.npmjs.org/-/org/conductable/package` returned `404 {"error":"Scope not found"}`, `scope:conductable` search returned `0` packages, and both `@conductable/bundle` and unscoped `conductable` returned `Not found`. That confirms no visible public organization or packages today, **not** that the scope is guaranteed claimable (npm reservations/private orgs can still return 404); availability remains **unconfirmed until owner registration** on `npmjs.com`. If `@conductable` cannot be claimed at release time, fallback options for owner decision are `@conductable-ai/*` or `@windingwind/conductable-*` (no name change is made now).
- **Install unit & user command**:
  - Recommended full install: `dsh plugin --profile desktop add @conductable/bundle` (or `--profile web` / `--profile tui` for CLI profiles).
  - Independent modular install (R07): users may also install individual published plugin packages (e.g. `dsh plugin --profile desktop add @conductable/session @conductable/provider-dsh`) or any third-party plugin built against `@conductable/api-v1`.
  - Upgrade / remove: `dsh plugin --profile desktop add @conductable/bundle@<version>` and `dsh plugin --profile desktop remove @conductable/bundle`.
- **Provenance & signing**: Even though first-party `@deepseek-ai/*` packages do not yet publish Sigstore attestations, conductable R1 should publish with **npm provenance (`pnpm publish --provenance`) from a manual-dispatch GitHub Actions release workflow using npm OIDC Trusted Publishing** (with direct publish permission on the workflow, and no long-lived npm automation token). Provenance metadata is transparently ignored by `dsh plugin add` on current DSH and verifiable via `npm audit signatures`. Packed release tarballs and `SHA256SUMS` are also archived on the GitHub Release; offline/air-gapped installs of `@conductable/bundle` require a populated local pnpm store or local registry containing the full `@conductable/*` dependency closure (a single bundle `.tgz` alone declares separate package dependencies).
- **Pre-release `INSTALL-01` validation**: `scripts/test-install.mjs` packs every workspace package via `pnpm pack:all` (verified against `SHA256SUMS`), serves them over a disposable loopback HTTP registry mirroring the public npm packument/tarball layout (`@conductable:registry=http://127.0.0.1:<port>`), and runs the exact same `dsh plugin --profile desktop add/remove @conductable/...` commands against the unmodified packaged Desktop.
- **Release-time owner steps (blocked until explicit R1 go)**:
  1. Create/claim the `@conductable` organization on `npmjs.com` (or approve a fallback scope if unavailable).
  2. Approve and merge the release preparation PR removing `"private": true`, setting `"publishConfig": { "access": "public" }`, setting the R1 license and semver version, and adding the manual-dispatch GitHub Actions release workflow (with `id-token: write` for OIDC provenance and direct publish permission).
  3. **First-publish bootstrap** (only after explicit R1 go and all `R01`–`R08` gates pass): because npm Trusted Publishing requires each package to exist on npm before per-package OIDC Trusted Publisher settings can be configured (and npm staged publishing creates a public placeholder even before final publish), execute the initial R1 publish for each package in the R1 publish set via an owner-approved one-time bootstrap (either owner-run `pnpm publish` / short-lived granular publish token immediately revoked after first publish, or owner-approved staged publishing). Never create placeholder packages before R1 go.
  4. Configure npm **Trusted Publishing (GitHub Actions OIDC)** per published `@conductable/*` package pointing to the merged manual-dispatch release workflow so all subsequent R1.x/R2 publishes run directly via OIDC with `--provenance` and zero long-lived tokens.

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

1. **Official R1 Desktop artifact & platforms** — *Partially answered (`D316, 2027-01-01`)*: `INSTALL-01` automation targets **macOS CI only** (not yet wired in `.github/workflows/ci.yml`); Windows and Linux are **supervised manual acceptance** (checklist in §4b above, not automated). The second preview build (`0.4.1-alpha.2`, `dmg2`) is pinned in `docs/upstream-matrix.md` via the same mirror with independent SHA-256, Developer ID `TeamIdentifier=NAN929V4UM`, and Gatekeeper verification (never committed, cached, or re-hosted). Final R1 stable DSH Desktop version/URL still awaits upstream release confirmation.
2. **R1 distribution channel** — *Answered (`D316, 2027-01-01`)*: Publish R1 to `https://registry.npmjs.org/` under `@conductable/*` matching standard DSH plugin publishing (see **Distribution (`D316, 2027-01-01`)** above). Pre-release `INSTALL-01` validates the exact same commands over the disposable loopback registry with packed tarballs only; no external publish, login, token, or dist-tag until owner go at release time.
3. **Packaged Desktop headless CI contract** — **OPEN for hosted `macos-latest` CI**: Direct launch with isolated `DSH_HOME`, `--user-data-dir`, and `--remote-debugging-port=0` has been verified prompt-free on **local macOS arm64** for both `0.4.1-alpha.1` and `0.4.1-alpha.2` (`artifacts/evidence/INSTALL-01/2027-01-01T21-33-56-400Z/manifest.json`), but has **not yet been verified on a GitHub-hosted `macos-latest` runner**. Keep open until `test:install` is wired into `.github/workflows/ci.yml` and a hosted run is linked.
4. **Upgrade matrix & rollback semantics** — *Answered (`D316, 2027-01-01`)*: **BOTH** upgrade directions are mandatory for R1 (older conductable RC → final on the same DSH host, AND same conductable across DSH `0.4.1-alpha.1` → `0.4.1-alpha.2`). **Rollback** is satisfied by **backup-and-restore of the pre-upgrade DB/config snapshot** (no SQLite down-migrations required).

## Evidence / revisit trigger

Revisit when `test:install` is wired and verified on hosted `macos-latest` CI (Q3), when the first official DSH RC/stable Desktop DMG replaces the `0.4.1-alpha.1` / `0.4.1-alpha.2` preview pins in `docs/upstream-matrix.md`, or at R1 release time to execute the owner publish checklist.
