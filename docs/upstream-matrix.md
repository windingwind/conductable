# Upstream matrix

Observed on the development machine (`pnpm versions` → `artifacts/p0/versions.json`). These are pins
for development, **not** compatibility claims; a row becomes "supported" only with gate evidence.

| Component | Pinned for development | Source / evidence | Status |
| --- | --- | --- | --- |
| DSH Desktop | 0.4.1-alpha.1, macOS arm64, official unmodified `.app` | `Info.plist`, `dsh --version` | preview baseline; owner to confirm RC/stable target |
| DSH Desktop (`dmg2`) | 0.4.1-alpha.2, macOS arm64, official unmodified `.app`; `Info.plist` & `dsh --version` `0.4.1-alpha.2`; bundled `@deepseek-ai/cordis` `4.3.1-alpha.3`; runtime `node 24.22.3`, `pnpm 11.28.5` | [v0.4.1-alpha.2 DMG](https://github.com/LinJianKun/deepseek-harness-desktop-mirror/releases/download/v0.4.1-alpha.2/deepseek-harness-0.4.1-alpha.2-mac-arm64.dmg) (DMG size: 287,840,176 bytes, `sha256:3dcd9ffb0754e716a53b556002ca0751428a0445d7bc364ea718e0fee2c0a574`); `codesign --verify --deep --strict` PASS (`TeamIdentifier=NAN929V4UM`); `spctl -a -vvv -t install` & `-t execute` accepted (`source=Notarized Developer ID`); `xcrun stapler validate`: no ticket stapled to `.app` | cross-host upgrade target (`D316, 2027-01-01`); fetched & SHA-checked per run, never committed, cached, or re-hosted |
| DSH CLI | 0.4.1-alpha.1 (`Contents/Resources/runtime/cli/bin/dsh`) | `0.4.1-alpha.1` Desktop | used for automated host tests |
| DSH source | tag `dsh-v0.4.1-alpha.1`, commit `c66d0951286d8351e85186dc50d660ae2703ba4c` | `upstream/deepseek-harness` | matches Desktop; read-only reference |
| DSH bundled runtime | node 24.22.3, pnpm 11.28.5 | `runtime/versions.json` | conductable toolchain aligned |
| `@deepseek-ai/cordis` | 4.3.1-alpha.1 (host copy); peer range `~4.3.1-alpha.1` | host `app.asar`, `dsh-base` deps | |
| conductable `engines.dsh` | `>=0.4.1-alpha.1 <0.5.0` | package manifests | to be narrowed/extended only with evidence |
| Codex CLI | codex-cli 0.180.0 | `codex --version`, `fixtures/traces/codex/0.180.0/` | P0-A PASS (#7); P0-E(codex) and PROV-02 in #12 |
| Claude Code CLI (host PATH) | 2.1.346 | `claude --version` | host-installed binary; **not** used by `@conductable/provider-claude` (SDK uses its own bundled 2.1.358) |
| Claude Agent SDK | 0.3.358 (bundled Claude Code 2.1.358) | `packages/provider-claude/package.json`, `fixtures/traces/claude/0.3.358/{p0-b-*,p0-e-lifecycle,prov-03-smoke}.jsonl` | P0-B, P0-E(claude) and contract suite PASS; PROV-03 smoke lacks interrupt and real-restart coverage (audit M16, L3 follow-up) (`apiKeyHelper` via a dedicated Claude config dir; `zod@4.6.7` exact-pinned); distribution auth (`Q-02`) pending |
| ACP (fallback) | not needed | — | main SDK path verified by P0-B |

Relevant upstream packages to evaluate for reuse (not dependencies until a lane decides with evidence):
`dsh-subagent-codex`, `dsh-subagent-claude-code`, `dsh-subagent-acp` (one-shot delegation — spec p.21
says not to confuse these with conductable's persistent providers, but their transport code is a reference),
`dsh-session*`, `dsh-api-session-controller`, `dsh-api-remote-access`, `dsh-user-approval`,
`dsh-user-questions`, `dsh-storage*`.

Change procedure: bump a pin → re-run `pnpm versions`, affected contract/integration/smoke suites and
packaged-host checks; update this table in the same PR.
