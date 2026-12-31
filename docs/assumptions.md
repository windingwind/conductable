# Assumptions, trade-offs and open questions

Every implicit assumption or compromise that affects behaviour, compatibility or acceptance is listed
here with an owner. Lanes add rows in the same PR that introduces them. "Owner decision" items must not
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
| A-09 | conductable tarballs built by `pack:all` reference siblings by exact `0.0.0`; clean-install testing needs a staging registry. | Tarball paths alone cannot satisfy inter-package deps. | W6 implements `test:install` |
| A-10 | Empty gate suites are tolerated only while listed in `tests/pending-gates.json`; CI shows them as NOT_VERIFIED warnings. Owner: coordinator. | Keeps build-out PRs mergeable without hiding failures. A listed suite that gains tests fails until delisted; a previously retired (non-listed) suite that loses its tests fails. The PR that adds a suite's first tests removes the suite from the list in the same change. | Each suite's first tests (retire entry); release CI must fail on NOT_VERIFIED |
| A-11 | The repository allows squash merges only (merge commits and rebase merges disabled). Owner: coordinator. | Each merged PR is exactly one first-parent commit on `main`, which the main-via-PR audit relies on. | Change of merge policy |
| A-12 | `main` integrity is enforced by a post-push audit (`scripts/ci/check-main-via-pr.mjs`), not branch protection. Detection only: a direct or forced push still lands and must be reverted via PR. Owner: coordinator. | GitHub returns 403 for branch protection/rulesets on this private repo's plan. | Repo moves to GitHub Pro / team plan or becomes public → enable protection with required checks |
| A-13 | CI downloads gitleaks 8.30.1 from its GitHub release and verifies the SHA-256 from the official checksums file before running it on private history. Owner: coordinator. | Avoids an Action with broader token access; trust rests on the pinned hash. | gitleaks version bump (update version + hash together) |
| A-L5-01 | Stateful `@conductable/*` packages use Node's built-in `node:sqlite` (`DatabaseSync`) under `$DSH_HOME/data/profiles/<profile>/conductable-<dir>/` (ADR-0005). | Relies on Node >=24.21 / DSH bundled Node 24.22.3 exposing `node:sqlite` and host `profileContext` + `dshPath`; fails closed if profile scope is absent. | Any Node/DSH runtime downgrade or future DSH SQL storage facet |
| A-L2-01 | Codex active tool injection relies on per-thread `config.mcp_servers` isolation on a single managed stdio App Server (verified on `codex-cli 0.180.0` in P0-A). | Future Codex CLI releases could change per-thread `config.mcp_servers` scoping or `mcpServer/elicitation/request` approval shape. | Every Codex CLI pin bump (re-run `tests/integration/codex/p0-a-active-comms.test.ts`) |
| A-L1-01 | `SESSION_API_VERSION` is `'1.0.0'` while `@conductable/api-v1` package version remains `0.0.0` during drafting. | Allows providers to register with `apiRange: '^1.0.0'` during P0/P1; contract remains draft until L2–L4 P0 validation and ADR-0004 freeze. | Freeze of `api-v1/session` after L2–L4 P0 |
| A-L1-02 | `toSessionId(providerInstanceId, nativeId)` derives deterministic opaque `sess_v1_<base64url>` IDs using length-prefixed encoding. | Avoids a central ID allocator at the provider SPI layer while preventing delimiter collisions; callers must still treat `SessionId` as opaque. | If remote/sharded providers need non-deterministic aliases |
| A-L4-01 | `tests/integration/support/` detects `web` profile readiness via stdout matching `/dsh web:\s+(https?:\/\/\S+)/` (observed on pinned DSH `0.4.1-alpha.1`). | A CLI startup banner format change would break default `web` readiness detection unless `readyPattern` is overridden. | Each DSH version bump or when DSH ships a structured readiness signal |
| A-L4-02 | After readiness output, `bootDshProcess()` waits `100ms` (`STDERR_FLUSH_GRACE_MS`) for concurrent optional-plugin activation warnings to flush to stderr before auditing activation. | Under heavy host load, slower stderr flushing could miss an optional warning; configurable via `BootProcessDeps.stderrFlushGraceMs`. | If DSH reports activation audit synchronously before readiness or if CI flakes appear |
| A-L3-01 | `@conductable/provider-claude` pins `@anthropic-ai/claude-agent-sdk@0.3.358` (bundled CLI `2.1.358`); dev probes run with agent-deck `claude-rai` (`apiKeyHelper`). | Bundled binary differs from host PATH CLI `2.1.346`; distribution auth policy still awaits owner decision Q-02. | Owner answers Q-02 / SDK bump |
| A-L3-02 | When Claude auth uses `apiKeyHelper` in user settings (no `ANTHROPIC_API_KEY`), `settingSources` must include `'user'`, and in-process `getSessionMessages`/`getSessionInfo` read `process.env.CLAUDE_CONFIG_DIR`. | Passing `settingSources: []` drops `apiKeyHelper` (`no_credential`); per-query `env` alone does not redirect in-process history reads. | SDK adds per-call configDir option or `ANTHROPIC_API_KEY` is mandated |
| A-L3-03 | Live `canUseTool` callbacks are volatile across process restart; only `PreToolUse` `defer` + `resume` matched by `(sessionId, toolUseID, toolName, inputDigest)` can link across restart. | Unmatched or non-deferred live requests must expire safely (`EXPIRED`) rather than replaying. | SDK protocol change |

## Trade-offs taken

| ID | Trade-off | Alternative rejected |
| --- | --- | --- |
| T-01 | Plain `tsc -b` output, no bundling (ADR-0001). | tsdown bundling: no benefit for host-resolved plugins, blurs `.d.ts`. |
| T-02 | Boundary rules as one regex-based architecture test (ADR-0003). | dependency-cruiser: extra config/dependency. Computed import specifiers are not caught. |
| T-03 | api-v1 subpaths ship only service keys + contract inventories until lanes define them. | Pre-writing full DTOs from the spec would freeze shapes before P0 evidence (spec p.16). |
| T-L5-01 | Profile-local `node:sqlite` per package with `PRAGMA user_version` migrations (ADR-0005). | DSH `ctx.storageDomain`: KV-only (no multi-table transactions, secondary unique constraints, or SQL CAS) and `storage-sqlite` is not mounted by default in `dsh-base`. |
| T-L1-01 | `api-v1/common` includes a minimal zero-dependency semver comparator (`satisfiesApiRange`) and strict object validator instead of adding `semver`/`zod`. | Preserves `api-v1`'s zero-runtime-dependency boundary (`tests/architecture/boundaries.test.ts`); does not support prerelease or OR (`||`) ranges. |

## Open questions for the owner

| ID | Question | Blocks |
| --- | --- | --- |
| Q-01 | Target DSH RC/stable version, freeze window and plugin distribution channel (npm scope? DSH plugin market?). | A-01..A-03, W6, final gates |
| Q-02 | Claude provider authentication path permitted for distribution (API key vs. other official method). | L3 / R01 Claude, release |
| Q-03 | Deprecation window policy for api-v1 after 1.0 (ADR-0004 proposes ≥6 months + 2 minors). | API freeze |
| Q-04 | Dedicated test bots/accounts for Telegram and Discord and two real human identities. | W5, E04 |
| Q-05 | License for conductable packages. | Release |
