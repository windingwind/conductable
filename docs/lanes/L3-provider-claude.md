# L3 — `@conductable/provider-claude`

Work package W2c + probes P0-B, P0-E(claude) · Requirements R01, R03 · Spec pp.21–25.
Local CLI: Claude Code 2.1.346. Pin the Claude Agent SDK version you actually use (and its bundled
binary) in `docs/upstream-matrix.md`; do not mix conclusions across versions.

Process and quality: [lane rules](README.md) (naming, PR flow, completion line) and
[`docs/CODE_STYLE.md`](../CODE_STYLE.md) apply in full.

## Scope
A real Claude Code runtime provider, Claude Agent SDK first; supported CLI structured stream or ACP v1
(`@agentclientprotocol/claude-agent-acp`) only as documented fallbacks with an ADR.

## Owns
`packages/provider-claude/**`, `tests/contracts/provider-claude.test.ts`,
`tests/integration/claude/**`, `fixtures/traces/claude/**`, `docs/blockers/L3-*.md`.

## P0-B first (spec pp.22–23)
1. Pin SDK/binary. Load user-selected configuration explicitly: `systemPrompt` preset `claude_code`
   and `settingSources` — verify real behaviour and that native history is not lost.
2. Create and resume the same native session id. In a real turn, Claude actively calls a scoped MCP
   tool and triggers a harmless permission request; verify `canUseTool` approve and deny.
3. Separately verify PreToolUse `defer` / resume and process restart: is the original action linked
   to the new request? Restart recovery that cannot be proven → expire safely.
4. Authentication: follow official SDK/distribution terms; prefer an API key or officially permitted
   method. No claude.ai token transfer or subscription workaround. Open question Q-02 is the owner's;
   for development runs use the account configured in agent-deck and record which method was used.

## Must implement
- create / resume / send / interrupt / history with native session id; stable provider instance id.
- `canUseTool` callback held pending while running → `PendingRequest`; resolve only the matching
  live request; defer/resume only if P0-B proves it; otherwise cross-process recovery = expired.
- MCP injection for conductable tools with host-bound identity (design shared with agent-tools, wave 2).
- Hooks only as labelled observations; never infer authorization from them.

## Done when
Contract suite passes; PROV-03 real smoke PASS evidence; P0-B results (approve/deny, defer, restart)
recorded with traces; configuration/preset behaviour documented in the package README (short).

## Do not
Use unapproved auth flows; silently drop user settings; expand permissions; import other conductable packages.
