# @conductable/provider-claude

Claude Code `RuntimeProviderV1` adapter for conductable (R01, R03; work package **W2c**). Uses the
exact-pinned `@anthropic-ai/claude-agent-sdk` (`0.3.358`, bundled Claude Code `2.1.358`).

## Public surface

- Cordis plugin entry (`src/index.ts`): `name = 'conductable-provider-claude'`,
  `inject = [SESSION_SERVICE_KEY]`. `apply(ctx, config)` registers `ClaudeRuntimeProvider` with
  `conductableSessionV1` and disposes owned handles on teardown.
- Programmatic factory: `createClaudeProvider(config?, transport?, logger?)`, `ClaudeRuntimeProvider`,
  and `ClaudeSdkTransport`.
- Compile-time conductable dependency: `@conductable/api-v1` only (enforced by `tests/architecture`).

## Configuration & preset behavior

- **Native session identity:** `create()` allocates a UUID and pins it via SDK `sessionId` on the
  first turn (`resume` on subsequent turns) so `SessionRef` stays identical across rediscovery and
  restarts.
- **System prompt:** Always uses `{ type: 'preset', preset: 'claude_code' }` (with optional
  `appendSystemPrompt`) so native Claude Code instructions and prompt caching stay intact.
- **Settings (`settingSources`):** Defaults to `['user', 'project', 'local']` so user configuration
  and project `CLAUDE.md` load explicitly without being silently dropped. Passing `settingSources: []`
  disables filesystem settings, including user-level `apiKeyHelper`.
- **Profile isolation (`configDir`):** Explicit `configDir` is always passed as `CLAUDE_CONFIG_DIR`
  to subprocesses regardless of auth method, and in-process `getSessionMessages`/`listSessions`
  reads serialize scoped `process.env.CLAUDE_CONFIG_DIR` overrides.
- **Authentication:** Uses `ANTHROPIC_API_KEY` or an officially permitted SDK/CLI method (development
  probes and `PROV-03` smoke run via the agent-deck `claude-rai` `apiKeyHelper` slot). Distribution
  authentication policy remains pending owner decision `Q-02`; no claude.ai token transfer or
  subscription workaround is permitted.

## Limits & recovery semantics

- **Approvals (`canUseTool`):** Live `canUseTool` callbacks are held pending in-process as
  `PendingRequest` items bound to `(nativeRequestId, actionDigest, generation)`. On process crash,
  disconnect, or `reload()`/`dispose()`, live requests expire safely (`EXPIRED`) and stale approvals
  are never replayed.
- **Deferred approvals (`PreToolUse` `defer`):** SDK feasibility was verified in P0-B.3
  (`fixtures/traces/claude/0.3.358/p0-b-3-defer-and-restart.jsonl`), but cross-process durable
  decision storage is Wave 2; in M2, any `deferred_tool_use` event is explicitly expired
  (`request.closed` with `status: 'expired'`).
- **Ownership & disposal:** `dispose()` stops only `managed` handles, leaves `observed` sessions
  untouched, and rejects any subsequent `create()`/`execute()` with `UNAVAILABLE`.
- **MCP tools & hooks:** Host-scoped tools are injected via in-process SDK MCP servers
  (`source: 'sdk'`) with host-bound caller identity. Claude hooks emit labelled `source: 'hook'`
  (`confidence: 'low'`) observations only and never grant authorization.
- **Unsupported capability:** `session.steer` is reported `supported: false` (Claude Agent SDK does
  not expose mid-turn steer).
