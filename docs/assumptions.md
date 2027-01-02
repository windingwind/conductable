# Assumptions, trade-offs and open questions

Every implicit assumption or compromise that affects behaviour, compatibility or acceptance is listed
here with an owner. Project-wide rows live here; lane rows live in `docs/assumptions/<lane>.md`
(one file per lane, so parallel PRs do not conflict). Rows are added in the same PR that introduces them. "Owner decision" items must not
be resolved by implementers.

## Assumptions (current)

| ID | Assumption | Why / risk | Revisit when |
| --- | --- | --- | --- |
| A-01 | Development host is the installed official DSH 0.4.1-alpha.1 preview, not an RC/stable build. | Spec requires owner-confirmed RC; none confirmed yet. Results do not transfer automatically. | Owner names RC/stable target |
| A-02 | `engines.dsh` is `>=0.4.1-alpha.1 <0.5.0`. | Matches pinned host line only; 0.4.0 RCs untested. | Each host bump |
| A-03 | Package names use npm scope `@conductable/*` (from spec). | Scope ownership on npm unverified; renaming later touches every manifest and import. | Owner confirms distribution channel |
| A-04 | Plugin packages declare `license: UNLICENSED` and `private: true`. | Internal until release; license is an owner decision. | Release planning |
| A-05 | `@deepseek-ai/cordis` is the only host peer at W0; lanes add `@deepseek-ai/dsh-*` peers only for documented services they use. | Each extra peer widens the host coupling surface. | Per lane PR |
| A-06 | Isolated `DSH_HOME` homes have no credentials; model-calling tests provision them explicitly. | Prevents accidental use of the owner's profile/quota without record. | — |
| A-07 | Bundle inserts channel rows `disabled: true`; enabling is a user patch. | Spec p.12 "channels by user authorization"; means a fresh bundle install has no channel active. | — |
| A-08 | Dev machine Node is 24.21.0 while the DSH runtime and CI use 24.22.3. | Minor drift; host code runs on the Electron-embedded Node, not either of these. | Local upgrade |
| A-09 | conductable tarballs built by `pack:all` reference siblings by exact `0.0.0`; clean-install testing needs a staging registry. | Tarball paths alone cannot satisfy inter-package deps. | Packages move off `0.0.0` / real staging or npm registry is used |
| A-10 | Empty gate suites are tolerated only while listed in `tests/pending-gates.json`; CI shows them as NOT_VERIFIED warnings. Owner: coordinator. | Keeps build-out PRs mergeable without hiding failures. A listed suite that gains tests fails until delisted; a previously retired (non-listed) suite that loses its tests fails. The PR that adds a suite's first tests removes the suite from the list in the same change. | Each suite's first tests (retire entry); release CI must fail on NOT_VERIFIED |
| A-11 | The repository allows squash merges only (merge commits and rebase merges disabled). Owner: coordinator. | Each merged PR is exactly one first-parent commit on `main`, which the main-via-PR audit relies on. | Change of merge policy |
| A-12 | `main` integrity is enforced by squash-only merges (A-11), the merge train, the post-push audit (`scripts/ci/check-main-via-pr.mjs`), and the local pre-push hook (`scripts/git-hooks/pre-push`), rather than GitHub branch protection. Detection only on the server side: a direct or forced push still lands and must be reverted via PR; a direct push that also edits `.github/workflows/ci.yml` can disable the audit itself. Owner: coordinator. | Branch protection remains unused while the workflow above guards `main`; enabling it is a repository-settings change for the owner. | Owner enables branch protection with required checks |
| A-13 | CI downloads gitleaks 8.30.1 from its GitHub release and verifies the SHA-256 from the official checksums file before running it on repository history. Owner: coordinator. | Avoids an Action with broader token access; trust rests on the pinned hash. | gitleaks version bump (update version + hash together) |
| A-14 | The `host` CI job runs on a GitHub-hosted macOS runner (`macos-latest`, arm64), free for the public repository (owner decision D305 = B). It downloads DSH on every run from the owner-provided mirror (A-17), pinned by version, SHA-256 and Developer ID team (`DSH_DMG_URL`, `DSH_DMG_SHA256`, `DSH_TEAM_ID` in `.github/workflows/ci.yml`), copies the app bundle to the job's temp directory and points `DSH_APP`/`DSH_CLI` at it; the DMG is never cached, uploaded or committed. A DMG fetched with curl carries no quarantine attribute, so Gatekeeper does not block the bundled CLI. No self-hosted runner is used, so fork PR code never runs on a developer machine; outside-contributor workflows need approval and no workflow uses `pull_request_target`. Owner: coordinator. | Public repository: hosted macOS minutes are free, and a self-hosted runner would execute fork PR code. | The vendor stops offering pinned downloads, or the repository becomes private again |
| A-15 | Real-host suites run their test files serially (`fileParallelism: false` for the `host` and `probes` projects in `vitest.config.ts`): DSH 0.4.1-alpha.1 shutdown blocks in macOS FSEvents teardown, which fseventsd serializes across processes (one host exits in ~4 s, seven in parallel took 26-36 s; upstream issue to report via the owner). Real-host suites (`test:host`, `test:probes`, `test:smoke:*`, `test:install`) run one at a time per machine: `scripts/with-host-lock.mjs` holds a lock directory at `~/.local/share/conductable/host-suite.lock` (override `CONDUCTABLE_HOST_LOCK`), shared by the lanes on the development Mac (host CI runs on GitHub macOS, see A-14). Acquisition is an atomic rename of a staged directory holding one owner file; the lock holder leads its own process group and records pid and pgid once, so the record is complete when published; a stale owner is taken over by unlinking its owner file, which only one waiter can do; a directory with any other content is refused, never cleaned. The lock stays held while any process of the command's group runs, even if the wrapper dies; after the command exits, leftover group processes get 10 s, then SIGTERM, then SIGKILL, before release. Processes that leave the group (setsid) are not covered. Owner files carry a `kind` marker and are published only by rename; any other content in the lock path is refused, never deleted. Pid/pgid reuse can keep a stale lock until the 60-minute timeout. Running those tests through `vitest` directly bypasses the lock. Owner: coordinator. | Parallel real DSH hosts on one Mac under memory pressure missed graceful-shutdown deadlines and failed unrelated PRs' `host` job. | Host CI moved to GitHub macOS (A-14); the lock now is taken on every run, including CI's own macOS VM; it now only coordinates runs on the same machine (CI no longer shares a machine with development) |
| A-16 | If the DSH pin is missing or the pinned download is unreachable, the `host` job (bundle, checksum and signature failures are not skips: they fail the job, A-17) writes `host: SKIPPED (reason)` to the job summary with a warning and exits 0 without running the suite; it never falls back to another runner. Such a run is NOT a pass: the `host` check is green but the suite did not run, so release and the Integration Candidate must treat it as NOT_VERIFIED and require a run with the real suite. A push to main or a PR into main never skips: an unreachable source fails the job there, and host always runs for those events. The `install` job (INSTALL-01, D316) follows the same rule for both pinned DMGs (alpha.1 and alpha.2): a warning named `install skipped (NOT_VERIFIED)` elsewhere, a hard fail for main. The merge train and ic-build don't read that annotation yet (a W2 IC follow-up). Owner: coordinator. | Owner decision D305 = B: no self-hosted fallback; a vendor outage must not block unrelated work. | Downloads prove reliable → consider failing instead of skipping everywhere. Integrity and signature mismatches already fail (A-17). |
| A-17 | CI installs DSH 0.4.1-alpha.1 from an owner-provided third-party GitHub mirror (the vendor host was unreachable on 2027-01-01). Trust rests on the pinned SHA-256 (a0307cf9…) plus checks after mounting: `codesign --verify --deep --strict`, TeamIdentifier `NAN929V4UM` (Hangzhou DeepSeek Artificial Intelligence Co., Ltd) and Gatekeeper `spctl --assess` acceptance. Any mismatch fails the host job; only an unreachable download skips it (A-16). The DMG is never committed, cached or re-hosted. Switch back to the vendor URL when it is reachable. Owner: coordinator. |
| A-18 | Public-repository scrub (owner decision D305, 2027-01-01): owner directives, audit reports and triage, lane coordination notes, the reviewer brief, the progress log and the per-finding audit evidence matrix are internal records kept outside the repository; tracked files cite them by decision id only, never by path. Machine-specific paths come from env vars: `CONDUCTABLE_TEST_CODEX_HOME` (isolated test Codex home, conventionally `<workspace>/test-homes/codex`; probes never fall back to a default), `CONDUCTABLE_AUDIT_MATRIX` (matrix path for `tools/audit-matrix`, no default), `CONDUCTABLE_COORDINATOR_SESSION` (agent-deck session that `tools/pr-loop` pings for idle lanes; unset means no coordinator pings). Owner: coordinator. | Git history before the scrub stays visible (owner accepted). Contributors see decision ids without the records; technical content each decision fixed is stated in the ADRs and requirement files. |

## Trade-offs taken

| ID | Trade-off | Alternative rejected |
| --- | --- | --- |
| T-01 | Plain `tsc -b` output, no bundling (ADR-0001). | tsdown bundling: no benefit for host-resolved plugins, blurs `.d.ts`. |
| T-02 | Boundary rules as one regex-based architecture test (ADR-0003). | dependency-cruiser: extra config/dependency. Computed import specifiers are not caught. |

## Lane records

- [L1](assumptions/L1.md)
- [L2](assumptions/L2.md)
- [L3](assumptions/L3.md)
- [L4](assumptions/L4.md)
- [L5](assumptions/L5.md)
- [L6](assumptions/L6.md)
- [L7](assumptions/L7.md)
- [L8](assumptions/L8.md)
- [L9](assumptions/L9.md)

## Open questions for the owner

| ID | Question | Blocks |
| --- | --- | --- |
| Q-01 | Target DSH RC/stable version, freeze window and plugin distribution channel (npm scope? DSH plugin market?). | A-01..A-03, W6, final gates |
| Q-02 | Claude provider authentication path permitted for distribution (API key vs. other official method). | L3 / R01 Claude, release |
| Q-03 | Deprecation window policy for api-v1 after 1.0 (ADR-0004 proposes ≥6 months + 2 minors). | API freeze |
| Q-04 | Dedicated test bots/accounts for Telegram and Discord and two real human identities. | W5, E04 |
| Q-05 | License for conductable packages. | Release |
| Q-06 | Confirm requirements R01–R08 (`requirements/*.yaml`, all `approval: pending-owner-confirmation`); spec p.35 makes them the anchor against scope reduction. | Before wave 2 completes |
