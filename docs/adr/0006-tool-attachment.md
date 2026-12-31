# ADR-0006: Scoped Tool Attachment & Credential Isolation Contract

Status: **Proposed** (Wave 2 Step 1 — awaiting coordinator acceptance before L1 lands `@conductable/api-v1/session` changes and L2/L3/L4 wire provider injection).

## Context
Requirement R03 (spec pp.13, 26; `docs/lanes/L5-agent-tools.md`) requires DSH, Codex, and Claude
sessions to **actively** send, reply, ack, and query inbox/delivery status through host-authenticated
tools without any Conductor or LLM relay, and without ever accepting sender identity from tool inputs
or leaking binding credentials into persisted/observable DTOs, command ledgers, traces, prompts, or
tool schemas.

Measured per-provider paths from Wave 1 P0 probes:
- **Codex (P0-A, `codex-cli 0.180.0`):** per-thread `config.mcp_servers.conductable` passed on
  `thread/start` and `thread/resume` over a single managed `codex app-server --stdio` process,
  spawning a scoped stdio MCP bridge with `CONDUCTABLE_BROKER_URL` and `CONDUCTABLE_BINDING_TOKEN`
  (`tests/integration/codex/P0-A-IDENTITY-BINDING.md`, `tests/integration/codex/p0-a-mcp-bridge.mjs`).
- **Claude Code (P0-B, Claude Agent SDK `0.3.358`):** per-query `options.mcpServers.conductable`
  passed on `sdk.query()` for both initial turn and `resume` (`tests/integration/claude/p0-b-scenarios.mjs`).
- **DSH (P0-C, `dsh-v0.4.1-alpha.1`):** native host tool registration through DSH's documented tool
  API where the host supplies the calling agent/session identity on `ToolExecution.agent` in-process
  (no external MCP bridge or bearer token needed).

Today `@conductable/api-v1/session` (`packages/api-v1/src/session/{commands,observation,provider,service}.ts`)
has no mechanism to attach a scoped tool endpoint to `create`/`resume` or advertise provider support.
Furthermore, package-boundary rules (`tests/architecture/boundaries.test.ts`) prohibit providers from
importing `@conductable/agent-tools` directly.

## Decision

### 1. Capability advertisement (`@conductable/api-v1/session`, L1-owned)
Add `'session.toolAttachment'` to `SESSION_CAPABILITIES` in `packages/api-v1/src/session/observation.ts`.
Providers advertise `'session.toolAttachment'` in `ProviderDescriptorV1.supportedCapabilities` and
evaluate its three-axis state (`supported`, `available`, `authorized`) in `CapabilitySet`.

### 2. Secret-free attachment reference on `create` and `resume`
Introduce an opaque, non-secret correlation handle:
```ts
export type ToolAttachmentRef = Branded<string, 'ToolAttachmentRef'> // e.g. "att_<uuid>"
```
Add optional `readonly toolAttachmentRef?: ToolAttachmentRef` to:
- `CreateSessionInputV1` (`packages/api-v1/src/session/commands.ts`)
- `RuntimeCommandV1` (`kind: 'resume'`) and `SessionCommandsV1['resume']['input']`

Because `ToolAttachmentRef` is an opaque lookup ID — **not** a bearer token, env map, or URL — it is
safe to pass through `SessionServiceV1`, persist in the command ledger, and appear in diagnostics or
redacted traces. Possessing a `ToolAttachmentRef` outside the host process grants zero access.

### 3. Host-local secret resolution via `ToolAttachmentResolverV1`
`@conductable/agent-tools` registers an in-process resolver on `SessionServiceV1` (returns `Disposer`):
```ts
export type ResolvedToolAttachmentV1 =
  | {
      readonly kind: 'mcp-stdio'
      readonly serverName: 'conductable'
      readonly command: string
      readonly args: readonly string[]
      /** Process env for the child stdio bridge (contains loopback URL + ephemeral bearer token). */
      readonly env: Readonly<Record<string, string>>
    }
  | {
      readonly kind: 'native-host'
      readonly bindingId: string
    }

export interface ToolAttachmentResolverV1 {
  /**
   * Resolve an opaque `ToolAttachmentRef` into in-memory launch material immediately before
   * provider spawn/resume. Implementations MUST NOT log, persist, or include the returned
   * object in any DTO, command ledger, event, prompt, or trace.
   */
  resolve(ref: ToolAttachmentRef): Promise<ResolvedToolAttachmentV1 | undefined>
}
```
- `SessionServiceV1.register('toolAttachmentResolver', resolver: ToolAttachmentResolverV1): Disposer`
  registers the active resolver (single active resolver; duplicate throws `CONFLICT`).
- When dispatching `create` or `resume` with `toolAttachmentRef`, `SessionServiceV1` invokes the
  registered resolver in-memory and passes the `ResolvedToolAttachmentV1` to the provider via a
  non-persisted, non-serializable execution option on `RuntimeProviderV1.create` / `execute`
  (never copied into `CreateSessionInputV1`, `RuntimeCommandV1`, `CommandStatusV1`, or `RuntimeEventV1`).
- If `toolAttachmentRef` is supplied on a provider that does not support `'session.toolAttachment'`,
  or if no resolver is registered / the ref is unknown or revoked, the command fails closed with
  `UNSUPPORTED` or `FORBIDDEN` before starting the session.

### 4. Per-provider injection mapping (L2 / L3 / L4)
- **Codex (`@conductable/provider-codex`, L2):** consumes `kind: 'mcp-stdio'` and injects
  `config.mcp_servers[serverName] = { command, args, env }` on `thread/start` and `thread/resume`.
  Native approval round trips (`mcpServer/elicitation/request` for `serverName: "conductable"`) stay
  bound to `(id, generation)` without expanding Codex sandbox/approval policies.
- **Claude Code (`@conductable/provider-claude`, L3):** consumes `kind: 'mcp-stdio'` and injects
  `options.mcpServers[serverName] = { type: 'stdio', command, args, env }` on `sdk.query()` for both
  initial turns and `resume`.
- **DSH (`@conductable/provider-dsh`, L4):** consumes `kind: 'native-host'`. `@conductable/agent-tools`
  registers the 5 native tools (`conductable_send`, `conductable_reply`, `conductable_ack`,
  `conductable_inbox`, `conductable_delivery_status`) via DSH's documented tool API and resolves the
  caller strictly from `ToolExecution.agent` (host-supplied native session ID → active organization
  `EndpointBinding`). Missing `ToolExecution.agent` or unbound session rejects with `FORBIDDEN`.

### 5. Credential isolation, persistence, and ingress authentication
1. **Token minting (one credential per binding):** For `mcp-stdio`, `@conductable/agent-tools`
   starts a loopback-only HTTP server (`127.0.0.1`, ephemeral port) and mints a distinct 256-bit
   random opaque bearer token per `{ participantId, sessionRef, bindingEpoch }` — strictly one
   credential per binding even when multiple threads share a single Codex App Server process.
2. **Zero raw-token persistence:** Raw tokens live only in process memory and the spawned stdio bridge's
   `env` (`CONDUCTABLE_BINDING_TOKEN`). Any durable metadata stored in `@conductable/agent-tools`'s
   profile-scoped SQLite database (ADR-0005) stores only `SHA-256(token)` + `{ participantId,
   endpointRef, bindingEpoch, active }` — never the raw token.
3. **No credential leakage:** Raw tokens and `ResolvedToolAttachmentV1.env` never enter:
   - `api-v1` DTOs, `SessionObservation`, `RuntimeEventV1`, or `CommandStatusV1` ledgers;
   - system/user prompts or MCP tool schemas (schemas set `additionalProperties: false` and expose
     **no** `from`, `senderId`, or `reader` field);
   - logs or redacted traces (trace redactors scrub `Authorization` headers and `CONDUCTABLE_BINDING_TOKEN`).
4. **Ingress authentication (both sender and reader):** On every loopback `/rpc` request (and every
   DSH native tool invocation), `@conductable/agent-tools` extracts `Authorization: Bearer <token>`
   (or `ToolExecution.agent`), verifies the token record is `active`, and verifies
   `{ participantId, endpointRef, epoch }` against `conductableOrganizationV1.query('verifyCallerBinding', ...)`
   (or owner-only when organization is absent). The resulting host-bound `AuthenticatedSenderV1` is
   supplied as **both** the command `sender` (`send`, `reply`, `ack`) **and** the query `reader`
   (`InboxQueryV1.reader`, `DeliveryStatusQueryV1.reader`) on `conductableMessagingV1`.
5. **MSG-03 verification semantics:** Real three-provider rings (DSH→Codex→Claude→DSH and reverse)
   must exercise actual `reply` calls linked by `replyTo` and record distinct `accepted`, `delivered`,
   and `processed` (only after explicit `ack`) delivery states in the redacted trace.

### 6. Reattach on resume / restart, epoch rotation, and revocation
- **Host restart / cold resume:** Loopback ports and raw tokens are ephemeral across restarts. On
  `resume`, `@conductable/agent-tools` mints a fresh `ToolAttachmentRef` + fresh bearer token for the
  session's current active `{ participantId, sessionRef, bindingEpoch }` and passes `toolAttachmentRef`
  to `SessionServiceV1.command('resume', ...)`. Providers re-inject the fresh `mcp-stdio` config on
  `thread/resume` (Codex) or `sdk.query({ resume })` (Claude); DSH re-maps `ToolExecution.agent` to the
  persisted active binding.
- **Binding epoch rotation (`endpointBound`):** `@conductable/agent-tools` subscribes to
  `conductableOrganizationV1.subscribe(...)`. When a participant's active binding is replaced
  (`epoch: e -> e+1`), all tokens for `epoch <= e` are immediately marked `active = false`. Subsequent
  tool calls from the old session fail at ingress with `FORBIDDEN` (`stale_binding_epoch`), both live
  and after restart.
- **Revocation (`revoked`):** Revoking a binding immediately marks its tokens `active = false` and
  invalidates its `ToolAttachmentRef`. Any live or post-resume tool call using the revoked token is
  rejected at ingress with `FORBIDDEN` (`binding_revoked`).

## Alternatives Considered
1. **Pass raw `mcpServers` / `env` directly in `CreateSessionInputV1` and `RuntimeCommandV1`:**
   Rejected — `SessionServiceV1` persists command inputs in its ledger and exposes them in diagnostics,
   which would persist raw bearer tokens in violation of spec p.30 and `L5-agent-tools.md`.
2. **Providers import `@conductable/agent-tools` directly:**
   Rejected — violates `tests/architecture/boundaries.test.ts` (plugins may depend only on
   `@conductable/api-v1`).
3. **Passive-receive fallback when tool attachment is unavailable:**
   Rejected — explicitly forbidden by R03 (`requirements/R03.yaml`) and `AGENTS.md`.

## Consequences & Ownership
- **L1 (`@conductable/api-v1/session`, `@conductable/session`):** after this ADR is accepted, lands
  `'session.toolAttachment'`, `ToolAttachmentRef`, `ResolvedToolAttachmentV1`,
  `ToolAttachmentResolverV1`, optional `toolAttachmentRef` on `create`/`resume`, and in-memory
  resolution before provider dispatch.
- **L2 / L3 / L4 (`provider-codex`, `provider-claude`, `provider-dsh`):** consume
  `ResolvedToolAttachmentV1` in `create`/`resume` and advertise `'session.toolAttachment'`.
- **L5 (`@conductable/agent-tools`):** implements credential minting/hashing/revocation, loopback
  ingress + stdio MCP bridge, DSH native tool adapter, and `EndpointProviderV1` session bridge.
