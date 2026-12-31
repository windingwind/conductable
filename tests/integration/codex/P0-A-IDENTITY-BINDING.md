# P0-A Identity Binding Design (Codex App Server)

Verified on **codex-cli 0.180.0** via `tests/integration/codex/p0-a-active-comms.test.ts`
(redacted trace: `fixtures/traces/codex/0.180.0/p0-a-active-comms.jsonl`).

## Verified scoped tool path (primary)

- **Mechanism:** Per-thread `config.mcp_servers.<name>` passed to `thread/start` and
  `thread/resume` on a **single** managed `codex app-server --stdio` child process.
- **Measured isolation:** Two concurrent threads (`A` and `B`) on the same App Server each
  spawn their own scoped `conductable` MCP bridge process with distinct
  `CONDUCTABLE_BINDING_TOKEN` env vars. Tool calls from `A` and `B` authenticate as
  `participant-a` and `participant-b` respectively with zero cross-thread leakage.
- **Fallback not required:** Because per-thread `config.mcp_servers` works natively on
  `codex-cli 0.180.0`, separate per-participant App Server processes, CLI/IPC wrappers, and
  experimental dynamic tools are not needed for the primary path.

## Binding contract for `@conductable/agent-tools` (Wave 2)

1. **Host-issued binding token:** On binding creation or epoch rotation, the Host mints an
   opaque random token mapped to `{ participantId, sessionRef, bindingEpoch, active }` in Host
   state. Raw tokens are never written to prompts, tool schemas, or traces.
2. **Ingress authentication:** The stdio MCP bridge forwards `tools/call` over loopback
   HTTP/UDS with `Authorization: Bearer <CONDUCTABLE_BINDING_TOKEN>`. The Host resolves sender
   identity strictly from the bearer token; tool input schemas expose no `from` / `senderId`
   field.
3. **Revocation & restart:** Revoking a binding marks `active = false`. Both live calls on the
   existing thread and post-restart calls after `thread/resume` with the old token are rejected
   at Host ingress with `FORBIDDEN` (`binding_revoked`).
4. **Native approval round-trip:** Under Codex's default `approvalPolicy: "on-request"`, MCP
   tool invocations emit `mcpServer/elicitation/request` with `serverName: "conductable"` and
   `_meta.codex_approval_kind: "mcp_tool_call"`. Responses must be bound strictly to the
   original `(id, generation)` and never expand Codex's sandbox or approval policy.
