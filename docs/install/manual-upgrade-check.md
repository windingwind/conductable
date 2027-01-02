# Manual Windows & Linux Upgrade Check (`INSTALL-01` / `E07`, D316)

Per owner decision `D316` (`2027-01-01`) and [ADR-0014](../adr/0014-install-upgrade-packaged-desktop.md), `INSTALL-01` is automated in CI on `macos-latest` (`pnpm test:install`), while **Windows** and **Linux** are verified manually before R1 sign-off on each platform. Record each platform in its own run directory; any unexecuted platform remains `NOT_VERIFIED`.

**No credentials or personal data:** never include API keys, OAuth tokens, bot secrets, cookies, emails, or personal home paths in logs, screenshots, or the evidence JSON.

## 1. Prerequisites

- **Clean isolated profile**: use a dedicated test OS user or disposable `DSH_HOME` and Electron `--user-data-dir` (never the operator's ordinary `~/.dsh` or default Desktop `userData` directory).
- **Verified official DSH Desktop installers** (unmodified):
  - Base host: `0.4.1-alpha.1`
  - Upgrade host target: `0.4.1-alpha.2`
  - Verify SHA-256 and vendor signature before launching (Authenticode on Windows; vendor checksum / GPG signature on Linux).
- **Clean conductable checkout**: `git status --porcelain` is empty (`gitDirty: false`); record the 40-character commit SHA (`git rev-parse HEAD`).
- **Two verified conductable tarball sets**:
  - Base package set (`<base-ver>`, e.g. `0.0.0`), produced from the base checkout via `pnpm pack:all` (`scripts/pack-all.mjs` packs the checkout's existing package versions) and verified against its `SHA256SUMS`.
  - Candidate package set (`<candidate-ver>`, e.g. `0.0.1`), produced either by running `pnpm pack:all` on the candidate release checkout, or — for a single-commit rehearsal matching `scripts/test-install.mjs:152-168` — by rewriting the base tarball closure from `<base-ver>` to `<candidate-ver>` and recording the per-package SHA-256 hashes of the generated set. Record the exact base and candidate tarball SHA-256s per [ADR-0014 §4b](../adr/0014-install-upgrade-packaged-desktop.md).
  - Serve both versions over a disposable loopback registry (`@conductable:registry=http://127.0.0.1:<port>`).
- **Retained frozen RC consumer (`E07`)**: when verifying `E07`, obtain the retained frozen COMP-01 RC consumer tarball (`@conductable/e07-frozen-rc-consumer`) and its pinned `dist/consumer.js` SHA-256 digest. Note that the wrapper plugin (`scripts/lib/install-e07-rc.mjs:186-189`) returns early unless `CONDUCTABLE_E07_RC_PROBE_OUT`, `CONDUCTABLE_E07_RC_PROBE_NONCE`, and `CONDUCTABLE_E07_RC_PROFILE_DIR` are set in the Desktop launch environment. If omitted or if no fresh report is written, set `frozenRcConsumerUnmodified: false` and leave `E07` `NOT_VERIFIED`.

## 2. Step-by-Step Procedure (`0.4.1-alpha.1` → `0.4.1-alpha.2` → Rollback)

### Stage 1 — Clean Install (`0.4.1-alpha.1` + Bundle `<base-ver>`)

1. Export disposable `DSH_HOME`, `DSH_TELEMETRY_DISABLED=1`, and a disposable `NPM_CONFIG_USERCONFIG` pointing `@conductable:registry=http://127.0.0.1:<port>` at the loopback registry.
2. Pin the initial base versions explicitly so pnpm cannot select `<candidate-ver>` early:
   ```sh
   dsh plugin --profile desktop add @conductable/bundle@<base-ver> @conductable/example-provider@<base-ver>
   ```
   *(When verifying `E07`, also install the retained frozen RC consumer plugin and record its `dist/consumer.js` SHA-256.)*
3. Launch packaged DSH Desktop `0.4.1-alpha.1` directly with `--user-data-dir=<disposable-dir>` and `--profile desktop`.
   - *(When verifying `E07`)*: set fresh per-boot environment variables before launch (`scripts/lib/install-e07-rc.mjs:186-189`):
     - `CONDUCTABLE_E07_RC_PROBE_OUT=<disposable-dir>/e07-rc-stage1.json` (fresh file path)
     - `CONDUCTABLE_E07_RC_PROBE_NONCE=<unique-stage1-nonce>`
     - `CONDUCTABLE_E07_RC_PROFILE_DIR=<DSH_HOME>/profiles/desktop`
4. **Observe (`INSTALL-01` clean install)**:
   - `dsh --profile desktop --dump-config` lists all installed `@conductable/*` plugin IDs at `<base-ver>`.
   - Packaged Desktop activates cleanly with zero fatal `startup-*.log` errors and zero unresolved Cordis service-pending warnings.
   - *(When verifying `E07`)*: confirm the freshly written `CONDUCTABLE_E07_RC_PROBE_OUT` JSON matches `<unique-stage1-nonce>`, the pinned `dist/consumer.js` `consumerSha256`, `apiV1Version === "<base-ver>"`, and `ok === true` with the expected COMP-01 `consumerOutput`.

### Stage 2 — Seed User State, Record Patch Hash, and Snapshot Backup

1. Seed durable profile state:
   - At least one managed/adopted session binding.
   - Organization state (e.g. apply `team-two-level-conductor` and rename one participant via user edit).
   - At least one durable inbox/outbox message.
   - One operator-owned `cordis.patch.yml` / profile config override.
   - *(Optional)* One pending volatile native request to confirm it is expired rather than replayed after upgrade.
2. Shut down DSH Desktop `0.4.1-alpha.1` cleanly.
3. Record the raw-byte SHA-256 of the operator patch/config file(s):
   - Windows (PowerShell): `(Get-FileHash <path> -Algorithm SHA256).Hash.ToLower()`
   - Linux: `sha256sum <path>`
4. Copy the profile's SQLite databases (`organization.sqlite`, `messaging.sqlite`, `session.sqlite`) and profile config into a pre-upgrade backup directory, and record backup SHA-256 digests.

### Stage 3 — Upgrade (Bundle `<base-ver>` → `<candidate-ver>`, then DSH `0.4.1-alpha.1` → `0.4.1-alpha.2`)

1. **Stage 3a — Conductable bundle upgrade on `0.4.1-alpha.1`**:
   - Upgrade the bundle while leaving the frozen RC consumer unmodified:
     ```sh
     dsh plugin --profile desktop add @conductable/bundle@<candidate-ver>
     ```
   - Relaunch DSH Desktop `0.4.1-alpha.1` against the same isolated `DSH_HOME` and `--user-data-dir`. When verifying `E07`, set a **new** disposable `CONDUCTABLE_E07_RC_PROBE_OUT` path, a **new** `CONDUCTABLE_E07_RC_PROBE_NONCE`, and `CONDUCTABLE_E07_RC_PROFILE_DIR=<DSH_HOME>/profiles/desktop`.
   - **Observe**: installed `@conductable/bundle` version is now `<candidate-ver>`, activation succeeds with zero fatal `startup-*.log` errors, and all seeded records survive before changing the host.
   - Shut down `0.4.1-alpha.1` cleanly.
2. **Stage 3b — Cross-host DSH Desktop upgrade (`0.4.1-alpha.1` → `0.4.1-alpha.2`)**:
   - Launch unmodified packaged DSH Desktop `0.4.1-alpha.2` against the **same** isolated `DSH_HOME` and `--user-data-dir`. When verifying `E07`, set another **new** disposable `CONDUCTABLE_E07_RC_PROBE_OUT` path, a **new** `CONDUCTABLE_E07_RC_PROBE_NONCE`, and `CONDUCTABLE_E07_RC_PROFILE_DIR=<DSH_HOME>/profiles/desktop`.
   - **Observe (`INSTALL-01` / `E07` upgrade)**:
     - Clean activation on `0.4.1-alpha.2` with zero fatal `startup-*.log` errors.
     - Operator patch/config SHA-256 matches Stage 2 **byte-for-byte**.
     - Seeded session bindings, organization template history, user-edited participant name, and durable messages are intact.
     - Any pre-upgrade volatile native request is expired/rejected on replay, never resurrected.
     - *(When verifying `E07`, matching `scripts/test-install.mjs:510-535`)*: inspect the freshly written `CONDUCTABLE_E07_RC_PROBE_OUT` report on both Stage 3a and Stage 3b and confirm: (a) `nonce` matches that boot's `CONDUCTABLE_E07_RC_PROBE_NONCE`, (b) `consumerSha256` matches the pinned `dist/consumer.js` SHA-256 (zero recompilation), (c) `apiV1Version` equals `<candidate-ver>`, and (d) `ok === true` with the expected COMP-01 `consumerOutput`. If no fresh report with a matching nonce is produced, set `frozenRcConsumerUnmodified: false` and leave `E07` `NOT_VERIFIED`.

### Stage 4 — Backup-Restore Rollback (`0.4.1-alpha.2` / `<candidate-ver>` → `0.4.1-alpha.1` / `<base-ver>`)

1. Shut down DSH Desktop `0.4.1-alpha.2` cleanly.
2. Verify Stage 2 backup SHA-256 digests, restore the SQLite databases and profile config into the profile directory (removing any stale `-wal`/`-shm` sidecars), and leave the operator patch file untouched.
3. Revert the conductable bundle to `<base-ver>` and switch back to packaged DSH Desktop `0.4.1-alpha.1`:
   ```sh
   dsh plugin --profile desktop add @conductable/bundle@<base-ver>
   ```
4. Relaunch packaged DSH Desktop `0.4.1-alpha.1` against the same isolated `DSH_HOME` and `--user-data-dir`.
5. **Observe (`INSTALL-01` / `E07` rollback)**:
   - Installed `@conductable/bundle` version is restored to `<base-ver>` on `0.4.1-alpha.1`.
   - Clean boot with zero schema or migration errors.
   - Pre-upgrade seeded records and user edits are restored.
   - Operator patch/config SHA-256 still matches Stage 2 **byte-for-byte**.

### Stage 5 — Uninstall/Reinstall & Mandatory Host + Runtime Refusals

1. **Independent uninstall/reinstall**: run `dsh plugin --profile desktop remove @conductable/example-provider`; confirm it disappears from `--dump-config` while `@conductable/bundle` and all user data remain intact. Reinstall `@conductable/example-provider@<base-ver>` and confirm re-activation.
2. **Incompatible `engines.dsh` host refusal (`incompatibleHostEngineRefused`, mandatory per ADR-0014 §4b step 4)**:
   - Attempt `dsh plugin --profile desktop add` with a negative fixture declaring `engines.dsh: ">=0.5.0"`.
   - **Observe**: DSH host rejects installation/activation naming the incompatible `engines.dsh` range without crashing the host or corrupting the profile.
3. **Incompatible runtime `apiRange` registry refusal (`incompatibleApiRangeRefused`, separate check)**:
   - Install `@conductable/install-neg-apirange@<base-ver>` (valid `engines.dsh`, runtime `ProviderRegistrationV1.apiRange: "^2.0.0"` against a v1-only host). Because the fixture catches the refusal internally and only writes its report when `CONDUCTABLE_NEG_APIRANGE_OUT` is set (`scripts/lib/install-neg-fixtures.mjs:353-355`), launch Desktop with a fresh disposable `CONDUCTABLE_NEG_APIRANGE_OUT=<disposable-dir>/neg-apirange-probe.json`.
   - **Observe (matching `scripts/test-install.mjs:639-652`)**: inspect the freshly written `CONDUCTABLE_NEG_APIRANGE_OUT` JSON and confirm `activatedInHost === true`, `errorCode === "UNSUPPORTED"`, `negProviderAbsent === true` (rejected provider absent from registry), `healthyProviderRegistered === true`, and `dshProviderActive === true` (healthy providers remain active). Uninstall `@conductable/install-neg-apirange` afterward and confirm healthy plugins remain intact. If no fresh report is produced or any field fails, leave `incompatibleApiRangeRefused: false` (unverified / `FAIL`). This check is recorded separately and cannot substitute for `incompatibleHostEngineRefused`.

## 3. Recording the Result (Fields-Only Evidence JSON)

Save one manifest per platform (plus sanitized `redacted.log` and `trace.jsonl`) under:

```text
artifacts/evidence/INSTALL-01/<YYYYMMDDTHHMMSSZ>-<windows|linux>/manifest.json
```

**Operator status rule (default `NOT_VERIFIED`):**
`tools/evidence-index` and `tools/ic-build` currently validate manifest structure, commit match, clean-tree (`gitDirty === false`), and a real mode (`tools/ic-build`'s `REAL_MODES` accepts `"real"` and `"real-l3"`; manual Windows/Linux checks must record `"mode": "real"`), but do **not** yet automatically enforce `operatorAttestation` or per-check `actual.*` booleans (automated enforcement in `tools/ic-build` is tracked separately). Therefore, **the operator must set `status` honestly before running the indexer**:

- Default to `"NOT_VERIFIED"` (including for any unexecuted platform).
- Set `"FAIL"` if any stage or check failed.
- Set `"PASS"` **only** when `gitDirty === false`, `operatorAttestation.attested === true`, and every required `actual.*` check below is `true`. (If the frozen RC consumer check was skipped, set `frozenRcConsumerUnmodified: false` and keep `E07` `NOT_VERIFIED`.)

```json
{
  "requirement": "R08",
  "test": "INSTALL-01",
  "status": "NOT_VERIFIED",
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
    "conductableBase": "0.0.0",
    "conductableCandidate": "0.0.1"
  },
  "environment": {
    "os": "windows",
    "arch": "x64",
    "isolatedPathsVerified": true
  },
  "operatorAttestation": {
    "attested": false,
    "operator": "<github-handle>",
    "attestedAt": "2027-01-02T00:00:00Z",
    "dshBaseInstallerSha256": "<64-hex>",
    "dshTargetInstallerSha256": "<64-hex>",
    "installerSignaturesVerified": true
  },
  "expected": {
    "cleanInstallVerified": true,
    "bundleUpgradeOnBaseHostVerified": true,
    "dshAlpha1ToAlpha2UpgradeVerified": true,
    "userPatchByteForBytePreserved": true,
    "userDataPreserved": true,
    "frozenRcConsumerUnmodified": true,
    "rollbackRestoredBaseHostAndBundle": true,
    "uninstallReinstallVerified": true,
    "incompatibleHostEngineRefused": true,
    "incompatibleApiRangeRefused": true
  },
  "actual": {
    "cleanInstallVerified": false,
    "bundleUpgradeOnBaseHostVerified": false,
    "dshAlpha1ToAlpha2UpgradeVerified": false,
    "userPatchByteForBytePreserved": false,
    "userDataPreserved": false,
    "frozenRcConsumerUnmodified": false,
    "rollbackRestoredBaseHostAndBundle": false,
    "uninstallReinstallVerified": false,
    "incompatibleHostEngineRefused": false,
    "incompatibleApiRangeRefused": false,
    "userPatchSha256": "<64-hex>",
    "baseBundleTarballSha256": "<64-hex>",
    "candidateBundleTarballSha256": "<64-hex>",
    "baseTarballManifestSha256": "<64-hex>",
    "candidateTarballManifestSha256": "<64-hex>",
    "frozenRcConsumerSha256": "<64-hex-or-null>"
  },
  "sideEffects": {
    "disposableProfileCleaned": true
  },
  "traceCount": 5,
  "notes": "Template defaults to NOT_VERIFIED; operator sets status to PASS only after attesting every required check on the target platform."
}
```

Validate before submitting:

```sh
node tools/evidence-index/cli.mjs --check
gitleaks dir --redact -c .gitleaks.toml artifacts/evidence/INSTALL-01/
```
