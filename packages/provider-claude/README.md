# @conductable/provider-claude

Claude Code runtime provider for conductable (R01, R03; work package **W2c**).
Current branch state (Milestone 1): **W0 Cordis scaffold + pinned SDK (`0.3.358`, bundled Claude Code
`2.1.358`) + P0-B feasibility probes**. The `RuntimeProviderV1` adapter implementation ships in
Milestone 2.

## Public surface (current scaffold)

- Cordis plugin entry: `name = 'conductable-provider-claude'` (registers nothing in M1; will register
  with `conductableSessionV1` in M2).
- Compile-time conductable dependency: `@conductable/api-v1` only (enforced by `tests/architecture`).

## Measured P0-B observations (`fixtures/traces/claude/0.3.358/`)

- **System prompt & settings (`p0-b-1-config-preset-history.jsonl`):** Passing
  `systemPrompt: { type: 'preset', preset: 'claude_code' }` with
  `settingSources: ['user', 'project', 'local']` loaded project `CLAUDE.md` and user-level
  `apiKeyHelper`, preserved native history (`getSessionMessages`/`getSessionInfo`), and resumed the
  same native `session_id`. Passing `settingSources: []` disables user settings, including
  `apiKeyHelper`.
- **MCP & `canUseTool` (`p0-b-2-mcp-and-canusetool.jsonl`):** An in-process SDK MCP server
  (`source: 'sdk'`) executed with host-bound caller identity, and `canUseTool` allowed an exact
  in-workspace `Write` while denying another `Write`.
- **Deferred resume (`p0-b-3-defer-and-restart.jsonl`):** `PreToolUse` `permissionDecision: 'defer'`
  halted tool execution (`terminal_reason: 'tool_deferred'`), and resuming in a separate Node process
  re-emitted the matching `(session_id, toolUseID, toolName, actionDigest)`.

## Intended M2 design & pending items

- **Authentication:** Development probes used the agent-deck `claude-rai` `apiKeyHelper` slot.
  Distribution authentication policy remains **pending owner decision (`Q-02`)**; no claude.ai token
  transfer or subscription workaround is permitted.
- **Recovery (`P0-E`, pending M2):** Live `canUseTool` callbacks are intended to expire safely
  (`EXPIRED`) on process crash/restart, with cross-process linkage restricted to `PreToolUse`-deferred
  actions matched by `(sessionId, toolUseID, toolName, actionDigest)`.
- **Acceptance gates (`NOT_VERIFIED` in M1):** `PROV-03` real smoke, `P0-E(claude)` crash recovery,
  and the shared `RuntimeProviderV1` contract suite.
