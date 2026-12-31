# Upstream matrix

Observed on the development machine (`pnpm versions` → `artifacts/p0/versions.json`). These are pins
for development, **not** compatibility claims; a row becomes "supported" only with gate evidence.

| Component | Pinned for development | Source / evidence | Status |
| --- | --- | --- | --- |
| DSH Desktop | 0.4.1-alpha.1, macOS arm64, official unmodified `.app` | `Info.plist`, `dsh --version` | preview baseline; owner to confirm RC/stable target |
| DSH CLI | 0.4.1-alpha.1 (`Contents/Resources/runtime/cli/bin/dsh`) | same artifact | used for automated host tests |
| DSH source | tag `dsh-v0.4.1-alpha.1`, commit `c66d0951286d8351e85186dc50d660ae2703ba4c` | `upstream/deepseek-harness` | matches Desktop; read-only reference |
| DSH bundled runtime | node 24.22.3, pnpm 11.28.5 | `runtime/versions.json` | conductable toolchain aligned |
| `@deepseek-ai/cordis` | 4.3.1-alpha.1 (host copy); peer range `~4.3.1-alpha.1` | host `app.asar`, `dsh-base` deps | |
| conductable `engines.dsh` | `>=0.4.1-alpha.1 <0.5.0` | package manifests | to be narrowed/extended only with evidence |
| Codex CLI | codex-cli 0.180.0 | `codex --version` | P0-A pending |
| Claude Code CLI | 2.1.346 | `claude --version` | spec review cited 2.1.358 / SDK 0.3.358; P0-B must pin the SDK actually used and not mix version conclusions |
| Claude Agent SDK | not yet selected | — | P0-B |
| ACP (fallback) | not yet selected | — | only if P0-B main path fails |

Relevant upstream packages to evaluate for reuse (not dependencies until a lane decides with evidence):
`dsh-subagent-codex`, `dsh-subagent-claude-code`, `dsh-subagent-acp` (one-shot delegation — spec p.21
says not to confuse these with conductable's persistent providers, but their transport code is a reference),
`dsh-session*`, `dsh-api-session-controller`, `dsh-api-remote-access`, `dsh-user-approval`,
`dsh-user-questions`, `dsh-storage*`.

Change procedure: bump a pin → re-run `pnpm versions`, affected contract/integration/smoke suites and
packaged-host checks; update this table in the same PR.
