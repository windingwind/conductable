# @conductable/provider-claude

Claude Code `RuntimeProviderV1` adapter for conductable (R01, R03, R08). Uses the exact-pinned
`@anthropic-ai/claude-agent-sdk` (`0.3.358`, bundled Claude Code `2.1.358`).

## Public surface

- Cordis plugin entry (`src/index.ts`): `name = 'conductable-provider-claude'`,
  `inject = [SESSION_SERVICE_KEY]`. `apply(ctx, config)` registers `ClaudeRuntimeProvider` with
  `conductableSessionV1` and disposes owned handles on teardown.
- Programmatic exports: `createClaudeProvider(config?, transport?, logger?)`,
  `ClaudeRuntimeProvider` (including `restoreOwnership` and `reconcileAfterRestart`),
  `ClaudeSdkTransport`, `reconcilePendingRequest`, `CLAUDE_RECONCILE_PHASES`,
  `computeActionDigest`, and `resolveClaudeConfig`.
- Compile-time conductable dependency: `@conductable/api-v1` only (enforced by `tests/architecture`).

## Configuration & preset behavior

- **Native session identity (`session.createEmpty`):** `create()` allocates a UUID and pins it via
  SDK `sessionId` on the first turn (`resume` on subsequent turns) so `SessionRef` stays identical
  across rediscovery and restarts.
  - Prompt-less `create()` persists pre-turn identity in `<configDir>/conductable-pending-sessions.json`
    and returns `nativeState: 'reserved'` (rejecting with `UNAVAILABLE` if no durable `configDir` or
    `CLAUDE_CONFIG_DIR` is configured).
  - `create({ initialPrompt })` awaits bounded SDK `init` confirmation (`initTimeoutMs`, default
    `15000` ms) before returning `accepted` with `nativeState: 'created'`, or returns `in-doubt`
    (`IN_DOUBT`) if `init` is not observed in time.
- **System prompt:** Always uses `{ type: 'preset', preset: 'claude_code' }` (with optional
  `appendSystemPrompt`) so native Claude Code instructions and prompt caching stay intact.
- **Settings (`settingSources`):** Defaults to `['user', 'project', 'local']` so user configuration
  and project `CLAUDE.md` load explicitly without being silently dropped. Passing `settingSources: []`
  disables filesystem settings, including user-level `apiKeyHelper`.
- **Profile & credential isolation (`configDir`):** Subprocess environments are constructed strictly
  from `CLAUDE_SUBPROCESS_ENV_ALLOWLIST` so other providers' credentials never reach Claude Code,
  and explicit `configDir` is always passed as `CLAUDE_CONFIG_DIR`. Cross-profile `listHistory` /
  `discoverPersisted` reads run in a short-lived child Node process with `{ CLAUDE_CONFIG_DIR, PATH, HOME }`
  and never mutate host `process.env.CLAUDE_CONFIG_DIR`.
- **Authentication:** M2 supports `ANTHROPIC_API_KEY` and `CLAUDE_CONFIG_DIR` authentication only
  (cloud-provider `CLAUDE_CODE_USE_*` flags are omitted from the allowlist). No claude.ai token
  transfer or subscription workaround is permitted.

## Limits & recovery semantics

- **Approvals (`canUseTool`):** Live `canUseTool` callbacks are held pending in-process as
  `PendingRequest` items bound to `(nativeRequestId, actionDigest, generation)`, where
  `actionDigest` is a SHA-256 hash of canonical `(toolName, input)`. On disconnect, crash, or
  `reload()`/`dispose()`, live requests expire safely (`EXPIRED`) and stale approvals are never
  replayed.
- **Restart reconciliation (`reconcileAfterRestart`):** Runs the 3-phase sequence `fence` ->
  `transcript-snapshot` -> `pending-request-reconcile`. Prior pending `canUseTool` requests
  continue only on a live same-generation match, close as `resolved` only when the native
  transcript contains a correlated `tool_result`, and otherwise close as `in-doubt`.
- **Deferred approvals (`PreToolUse` `defer`):** Cross-process durable decision storage is Wave 2;
  in M2, any `deferred_tool_use` event is explicitly expired (`request.closed` with
  `status: 'expired'`).
- **Ownership & disposal:** `restoreOwnership()` restores persisted `managed`/`adopted`/`reserved`
  sessions (reconciling positive native transcript evidence). `dispose()` stops only `managed`
  handles, leaves `observed` sessions untouched, and rejects subsequent `create()`/`execute()` with
  `UNAVAILABLE`.
- **MCP tools & hooks (`session.toolAttachment`):** Per-dispatch `mcp-stdio` tool attachments
  (ADR-0006) are merged into `mcpServers` without copying `launch.env` into Claude's subprocess
  environment. Claude hooks emit labelled `source: 'hook'` (`confidence: 'low'`) observations only
  and never grant authorization.
- **Unsupported capability:** `session.steer` is reported `supported: false` (Claude Agent SDK does
  not expose mid-turn steer).
