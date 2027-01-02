# Manual Windows & Linux Upgrade Check (`INSTALL-01` / `E07`, D316)

Per owner decision `D316` (`2027-01-01`) and [ADR-0014](../adr/0014-install-upgrade-packaged-desktop.md), `INSTALL-01` is automated in CI on `macos-latest` (`pnpm test:install`), while **Windows** and **Linux** are verified manually before R1 sign-off on each platform. Any unexecuted platform remains `NOT_VERIFIED`.

**No credentials or personal data:** never include API keys, OAuth tokens, bot secrets, cookies, emails, or personal home paths in logs, screenshots, or the evidence JSON.

## 1. Prerequisites

- **Clean isolated profile**: use a dedicated test OS user or disposable `DSH_HOME` and Electron `--user-data-dir` (never the operator's ordinary `~/.dsh` or default Desktop `userData` directory).
- **Verified official DSH Desktop installers** (unmodified):
  - Base: `0.4.1-alpha.1`
  - Upgrade target: `0.4.1-alpha.2`
  - Verify SHA-256 and vendor signature before launching (Authenticode on Windows; vendor checksum / GPG signature on Linux).
- **Clean conductable checkout**: `git status --porcelain` is empty (`gitDirty: false`); record the 40-character commit SHA (`git rev-parse HEAD`).
- **Toolchain & artifacts**: Node `24.x`, `corepack pnpm@11.28.5`, frozen `pnpm pack:all` tarballs verified against `SHA256SUMS` (plus the retained frozen COMP-01 RC consumer tarball when verifying `E07`).

## 2. Step-by-Step Procedure (`0.4.1-alpha.1` → `0.4.1-alpha.2` → Rollback)

### Stage 1 — Clean Install on `0.4.1-alpha.1`

1. Export disposable `DSH_HOME`, `DSH_TELEMETRY_DISABLED=1`, and a disposable `NPM_CONFIG_USERCONFIG` pointing `@conductable:registry=http://127.0.0.1:<port>` at a local loopback registry serving the verified `pnpm pack:all` tarballs.
2. Install the bundle and an independent third-party example plugin:
   ```sh
   dsh plugin --profile desktop add @conductable/bundle @conductable/example-provider
   ```
   *(For `E07`, also install the unmodified frozen RC consumer plugin.)*
3. Launch packaged DSH Desktop `0.4.1-alpha.1` directly with `--user-data-dir=<disposable-dir>` and `--profile desktop`.
4. **Observe (`INSTALL-01` clean install)**:
   - `dsh --profile desktop --dump-config` lists all installed `@conductable/*` plugin IDs.
   - Packaged Desktop activates cleanly with zero fatal `startup-*.log` errors and zero unresolved Cordis service-pending warnings.

### Stage 2 — Seed User State, Record Patch Hash, and Snapshot Backup

1. Seed durable profile state:
   - At least one managed/adopted session binding.
   - Organization state (e.g. apply `team-two-level-conductor` and rename one participant via user edit).
   - At least one durable inbox/outbox message.
   - One operator-owned `cordis.patch.yml` / profile config override.
   - *(Optional)* One pending volatile native request to confirm it is expired rather than replayed after upgrade.
2. Shut down DSH Desktop cleanly.
3. Record the raw-byte SHA-256 of the operator patch/config file(s):
   - Windows (PowerShell): `(Get-FileHash <path> -Algorithm SHA256).Hash.ToLower()`
   - Linux: `sha256sum <path>`
4. Copy the profile's SQLite databases (`organization.sqlite`, `messaging.sqlite`, `session.sqlite`) and profile config into a pre-upgrade backup directory (verify backup SHA-256 digests).

### Stage 3 — Upgrade (`0.4.1-alpha.1` → `0.4.1-alpha.2` & Bundle Upgrade)

1. *Conductable upgrade (same host)*: upgrade `@conductable/bundle` via `dsh plugin --profile desktop add @conductable/bundle@<candidate-version>` while keeping the frozen RC consumer unmodified.
2. *Cross-host DSH upgrade*: install/launch unmodified packaged DSH Desktop `0.4.1-alpha.2` against the **same** isolated `DSH_HOME` and `--user-data-dir`.
3. **Observe (`INSTALL-01` / `E07` upgrade)**:
   - Clean activation on `0.4.1-alpha.2` with zero fatal `startup-*.log` errors.
   - Operator patch/config SHA-256 matches Stage 2 **byte-for-byte**.
   - Seeded session bindings, organization template history, user-edited participant name, and durable messages are intact.
   - Any pre-upgrade volatile native request is expired/rejected on replay, never resurrected.
   - Unmodified frozen RC consumer activates cleanly without recompilation.

### Stage 4 — Backup-Restore Rollback (`0.4.1-alpha.2` → `0.4.1-alpha.1`)

1. Shut down DSH Desktop `0.4.1-alpha.2` cleanly.
2. Verify Stage 2 backup SHA-256 digests, restore the SQLite databases and profile config into the profile directory (removing any stale `-wal`/`-shm` sidecars), and revert `@conductable/bundle` / DSH Desktop to `0.4.1-alpha.1` without touching the operator patch file.
3. Relaunch packaged DSH Desktop `0.4.1-alpha.1` against the same isolated `DSH_HOME` and `--user-data-dir`.
4. **Observe (`INSTALL-01` / `E07` rollback)**:
   - Clean boot on `0.4.1-alpha.1` with zero schema or migration errors.
   - Pre-upgrade seeded records and user edits are restored.
   - Operator patch/config SHA-256 still matches Stage 2 **byte-for-byte**.

### Stage 5 — Uninstall/Reinstall & Incompatible Version Refusal

1. Run `dsh plugin --profile desktop remove @conductable/example-provider`; confirm it disappears from `--dump-config` while `@conductable/bundle` and all user data remain intact. Reinstall it and confirm re-activation.
2. Attempt to install/activate an incompatible negative fixture (`engines.dsh: ">=0.5.0"` or runtime `apiRange: "^2.0.0"` on a v1-only host).
3. **Observe (`INSTALL-01` / `E07` refusal)**:
   - Deterministic refusal (`UNSUPPORTED`) without crashing the host, corrupting the profile, or disturbing healthy plugins.

## 3. Recording the Result (Fields-Only Evidence JSON)

Save the operator-attested manifest (plus sanitized `redacted.log` and `trace.jsonl`) under:

```text
artifacts/evidence/INSTALL-01/<YYYYMMDDTHHMMSSZ>-<windows|linux>/manifest.json
```

The Wave-2 evidence generator (`tools/ic-build`) promotes a manual Windows/Linux run from `NOT_VERIFIED` to `PASS` **only** when `gitDirty === false`, `mode === "real"`, `operatorAttestation.attested === true`, and every required `actual.*` check below is `true`. Any missing field, `attested !== true`, or `false` check remains `NOT_VERIFIED` (or `FAIL` if a stage failed).

```json
{
  "requirement": "R08",
  "test": "INSTALL-01",
  "status": "PASS",
  "mode": "real",
  "timestamp": "2027-01-02T00:00:00Z",
  "conductableCommit": "<40-char-git-sha>",
  "gitDirty": false,
  "command": "manual-upgrade-check (docs/install/manual-upgrade-check.md)",
  "versions": {
    "node": "24.22.3",
    "dsh": "0.4.1-alpha.2",
    "dshBase": "0.4.1-alpha.1",
    "dshTarget": "0.4.1-alpha.2",
    "conductable": "0.0.0"
  },
  "environment": {
    "os": "windows",
    "arch": "x64",
    "isolatedPathsVerified": true
  },
  "operatorAttestation": {
    "attested": true,
    "operator": "<github-handle>",
    "attestedAt": "2027-01-02T00:00:00Z",
    "dshBaseInstallerSha256": "<64-hex>",
    "dshTargetInstallerSha256": "<64-hex>",
    "installerSignaturesVerified": true
  },
  "expected": {
    "cleanInstallVerified": true,
    "bundleUpgradeVerified": true,
    "dshAlpha1ToAlpha2UpgradeVerified": true,
    "userPatchByteForBytePreserved": true,
    "userDataPreserved": true,
    "frozenRcConsumerUnmodified": true,
    "rollbackRestoredPreviousVersion": true,
    "uninstallReinstallVerified": true,
    "incompatibleVersionRefused": true
  },
  "actual": {
    "cleanInstallVerified": true,
    "bundleUpgradeVerified": true,
    "dshAlpha1ToAlpha2UpgradeVerified": true,
    "userPatchByteForBytePreserved": true,
    "userDataPreserved": true,
    "frozenRcConsumerUnmodified": true,
    "rollbackRestoredPreviousVersion": true,
    "uninstallReinstallVerified": true,
    "incompatibleVersionRefused": true,
    "userPatchSha256": "<64-hex>",
    "tarballManifestSha256": "<64-hex>"
  },
  "sideEffects": {
    "disposableProfileCleaned": true
  },
  "traceCount": 5,
  "notes": "Supervised manual alpha.1 -> alpha.2 install, upgrade, rollback, and refusal pass on unmodified official DSH Desktop."
}
```

Validate before submitting:

```sh
node tools/evidence-index/cli.mjs --check
gitleaks dir --redact -c .gitleaks.toml artifacts/evidence/INSTALL-01/
```
