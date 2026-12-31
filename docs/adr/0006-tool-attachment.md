# ADR-0006: Scoped Tool Attachment & Credential Isolation Contract

Status: **Accepted** (approved in PR #20 with three coordinator amendments incorporated below).

## Context
Requirement R03 (spec pp.13, 26; `docs/lanes/L5-agent-tools.md`) requires DSH, Codex, and Claude
sessions to **actively** send, reply, ack, and query inbox/delivery status through host-authenticated
tools without any Conductor or LLM relay, and without ever accepting sender or reader identity from
tool inputs or leaking binding credentials into persisted/observable DTOs, command ledgers, traces,
prompts, or tool schemas.

Measured per-provider paths from Wave 1 P0 probes:
- **Codex (P0-A, `codex-cli 0.180.0`):** per-thread `config.mcp_servers.conductable` passed on
  `thread/start` and `thread/resume` over a single managed `codex app-server --stdio` process,
  spawning a scoped stdio MCP bridge with `CONDUCTABLE_BROKER_URL` and `CONDUCTABLE_BINDING_TOKEN`
  (`tests/integration/codex/P0-A-IDENTITY-BINDING.md`, `tests/integration/codex/p0-a-mcp-bridge.mjs`).
- **Claude Code (P0-B, Claude Agent SDK `0.3.358`):** per-query `options.mcpServers` was measured
  in `tests/integration/claude/p0-b-scenarios.mjs` (using an in-process SDK server, while the
  resume scenario ran without MCP); re-injecting the `conductable` stdio MCP server on every
  `sdk.query()` turn (initial and `resume`) is the design awaiting real verification in MSG-03.
- **DSH (P0-C, `dsh-v0.4.1-alpha.1`):** native host tool registration through DSH's documented tool
  API where `@conductable/agent-tools` maps the host-supplied `ToolExecution.agent` directly to the
  active organization `EndpointBinding` in-process. DSH requires no session tool attachment.

Today `@conductable/api-v1/session` (`packages/api-v1/src/session/{commands,observation,provider,service}.ts`)
has no mechanism to attach a scoped MCP endpoint to provider dispatches or advertise provider support.
Package-boundary rules (`tests/architecture/boundaries.test.ts`) also prohibit providers from
importing `@conductable/agent-tools` directly.

## Decision

### 1. Capability advertisement (`@conductable/api-v1/session`, L1-owned)
Add `'session.toolAttachment'` to `SESSION_CAPABILITIES` in `packages/api-v1/src/session/observation.ts`.
External-process providers that inject an MCP tool endpoint (**Codex** and **Claude Code**) advertise
`'session.toolAttachment'` in `ProviderDescriptorV1.supportedCapabilities` and evaluate its three-axis
state (`supported`, `available`, `authorized`) in `CapabilitySet`.
`@conductable/provider-dsh` neither consumes nor advertises `'session.toolAttachment'`.

### 2. Attachment follows the session (`ToolAttachmentRef` + session-keyed resolution)
Introduce an opaque, non-secret correlation handle used only on `create` (before a `SessionRef` exists):
```ts
export type ToolAttachmentRef = Branded<string, 'ToolAttachmentRef'> // e.g. "att_<uuid>"
```
Add optional `readonly toolAttachmentRef?: ToolAttachmentRef` to `CreateSessionInputV1`
(`packages/api-v1/src/session/commands.ts`).

Because `ToolAttachmentRef` is an opaque lookup ID — **not** a bearer token, env map, or URL — it is
safe to pass through `SessionServiceV1`, persist in the command ledger, and appear in diagnostics or
redacted traces. Possessing a `ToolAttachmentRef` outside the host process grants zero access.
A `ToolAttachmentRef` is issued only to a bound client that has authority over the target
participant (ADR-0007 §2, §6), so a `create` caller cannot attach a session to a participant it
could not bind directly.

Once a session exists, **attachment follows the session, not individual callers**:
- **Create-path confirmation (one-shot binding before first tool use):** At `create` time, the
  resolver only has `attachmentRef`; the provider returns `sessionRef`. The credential minted for
  `attachmentRef` starts in a `pending` state and is **unusable** for any tool call until
  `SessionServiceV1` calls `resolver.confirm(attachmentRef, sessionRef)` after `provider.create`
  succeeds and before it dispatches any held `initialPrompt` (preventing a first-turn tool call
  from racing ahead of confirmation, e.g., on Codex where `thread/start` + `initialPrompt` starts
  the turn before returning the create receipt). `confirm` creates the execution endpoint binding
  for the participant the attachment was issued for — as the ingress that controls that endpoint
  (ADR-0007 §6) — promotes the credential to `active`, and rejects any second `confirm` with
  `CONFLICT`. Any tool invocation received before confirmation is rejected at ingress with
  `FORBIDDEN` (`attachment_unconfirmed`), and any failed `create` or failed `confirm` immediately
  releases the `ToolAttachmentRef` and invalidates the pending credential.
- `SessionServiceV1` resolves and passes the `ResolvedToolAttachmentV1` on **every** provider
  dispatch (`create`, `resume`, and `execute`) for an attached session. Callers of later `send`,
  `resume`, UI, or conductor operations never need to re-pass an attachment ref.
- Each provider decides when to inject it (e.g. Claude injects `options.mcpServers` on every
  `sdk.query({ resume })` turn; Codex injects `config.mcp_servers` on `thread/start` and
  `thread/resume`, including after an App Server restart).

### 3. Host-local secret resolution via `ToolAttachmentResolverV1`
`@conductable/agent-tools` registers an in-process resolver on `SessionServiceV1` (returns `Disposer`):
```ts
export interface ResolvedToolAttachmentV1 {
  readonly kind: 'mcp-stdio'
  readonly serverName: 'conductable'
  readonly command: string
  readonly args: readonly string[]
  /** Process env for the child stdio bridge (contains loopback URL + ephemeral bearer token). */
  readonly env: Readonly<Record<string, string>>
}

export type ToolAttachmentLookupV1 =
  | { readonly kind: 'attachmentRef'; readonly attachmentRef: ToolAttachmentRef }
  | { readonly kind: 'sessionRef'; readonly sessionRef: SessionRef }

export interface ToolAttachmentResolverV1 {
  /**
   * Resolve an attachment lookup into in-memory MCP launch material immediately before
   * provider dispatch. Implementations MUST NOT log, persist, or include the returned
   * object in any DTO, command ledger, event, prompt, or trace.
   */
  resolve(lookup: ToolAttachmentLookupV1): Promise<ResolvedToolAttachmentV1 | undefined>
  /**
   * Confirm a created session's one-shot association with a pending attachmentRef after
   * provider.create succeeds and before dispatching any held initialPrompt. Creates the
   * execution endpoint binding as the controlling ingress, activates the credential, and
   * rejects a second confirm with CONFLICT. Failed create/confirm releases the ref.
   */
  confirm(attachmentRef: ToolAttachmentRef, sessionRef: SessionRef): Promise<void>
}
```
- `SessionServiceV1.register('toolAttachmentResolver', resolver: ToolAttachmentResolverV1): Disposer`
  registers the active resolver (single active resolver; duplicate throws `CONFLICT`).
- On `create` with `toolAttachmentRef`, `SessionServiceV1` resolves via `{ kind: 'attachmentRef',
  attachmentRef }`, calls `provider.create` without `initialPrompt`, calls
  `resolver.confirm(attachmentRef, sessionRef)` (releasing the ref on failure), and only then
  dispatches any held `initialPrompt`. On `resume` and `execute`, `SessionServiceV1` resolves via
  `{ kind: 'sessionRef', sessionRef }`.
- `SessionServiceV1` passes the resolved `ResolvedToolAttachmentV1` to `RuntimeProviderV1.create` /
  `execute` via a non-persisted, non-serializable execution option (never copied into
  `CreateSessionInputV1`, `RuntimeCommandV1`, `CommandStatusV1`, or `RuntimeEventV1`).
- **Resolver `undefined` vs fail-closed semantics:**
  - For `{ kind: 'sessionRef', sessionRef }`, the resolver returns `undefined` **only** when no
    conductable binding ever existed for that session (an ordinary unattached session, so standalone
    `send`/`resume` dispatches continue to work without MCP tools). If a conductable binding is
    revoked or ambiguous (>1 active binding), the resolver throws `FORBIDDEN` so fail-closed does
    not depend on what `SessionServiceV1` knows locally. If a session was created with a
    `toolAttachmentRef` and no resolver is registered, `SessionServiceV1` fails closed with
    `UNSUPPORTED`.
  - For `{ kind: 'attachmentRef', attachmentRef }`, an attachment was explicitly requested: if the
    provider does not support `'session.toolAttachment'` or no resolver is registered, fail closed
    with `UNSUPPORTED`; if `resolve(...)` returns `undefined` or the ref is unknown, already
    consumed, or revoked, fail closed with `FORBIDDEN` before starting the provider session.
- **Unique execution binding lookup:** Any `sessionRef`-only lookup (on `resume`/`execute` or after
  restart) MUST match **exactly one** active execution binding for that session. If more than one
  active execution binding matches the same session/endpoint, the resolver MUST fail closed with
  `FORBIDDEN` (consistent with ADR-0007 §6: at most one active binding per execution endpoint).

### 4. Per-provider behavior (L2 / L3 / L4)
- **Codex (`@conductable/provider-codex`, L2):** advertises `'session.toolAttachment'`, consumes
  `ResolvedToolAttachmentV1` (`mcp-stdio`), and injects `config.mcp_servers[serverName] = { command,
  args, env }` on `thread/start` and `thread/resume`. Native approval round trips
  (`mcpServer/elicitation/request` for `serverName: "conductable"`) stay bound to `(id, generation)`
  without expanding Codex sandbox/approval policies.
- **Claude Code (`@conductable/provider-claude`, L3):** advertises `'session.toolAttachment'`,
  consumes `ResolvedToolAttachmentV1` (`mcp-stdio`), and injects `options.mcpServers[serverName] =
  { type: 'stdio', command, args, env }` on every `sdk.query()` turn (create and `resume`).
- **DSH (`@conductable/provider-dsh`, L4):** requires no tool attachment and does not advertise
  `'session.toolAttachment'`. `@conductable/agent-tools` registers the 5 native tools
  (`conductable_send`, `conductable_reply`, `conductable_ack`, `conductable_inbox`,
  `conductable_delivery_status`) directly with DSH's documented tool API and resolves the caller
  strictly from `ToolExecution.agent` → active organization `EndpointBinding`. Missing
  `ToolExecution.agent`, unbound session, or ambiguous (>1 active) execution binding rejects with
  `FORBIDDEN`.

### 5. Credential isolation, memory-only tokens, and ingress authentication
1. **Token minting (one credential per binding):** For `mcp-stdio`, `@conductable/agent-tools`
   starts a loopback-only HTTP server (`127.0.0.1`, ephemeral port) and mints a distinct 256-bit
   random opaque bearer token per `{ participantId, sessionRef, bindingEpoch }` — strictly one
   credential per binding even when multiple threads share a single Codex App Server process.
2. **Memory-only tokens (no SQLite token table):** Tokens are ephemeral and reminted on restart
   from the active organization binding, so token records stay strictly in host process memory
   (no SQLite token/hash table in `@conductable/agent-tools`).
3. **No credential leakage:** Raw tokens and `ResolvedToolAttachmentV1.env` never enter:
   - `api-v1` DTOs, `SessionObservation`, `RuntimeEventV1`, or `CommandStatusV1` ledgers;
   - system/user prompts or MCP tool schemas (schemas set `additionalProperties: false` and expose
     **no** `from`, `senderId`, or `reader` field);
   - logs or redacted traces (trace redactors scrub `Authorization` headers and `CONDUCTABLE_BINDING_TOKEN`).
4. **Ingress authentication (both sender and reader):** On every loopback `/rpc` request (and every
   DSH native tool invocation), `@conductable/agent-tools` extracts `Authorization: Bearer <token>`
   (or `ToolExecution.agent`), verifies the in-memory token record is `active` (not `pending` or
   revoked), and verifies `{ participantId, endpointRef, epoch }` against
   `conductableOrganizationV1` (requiring an unambiguous single active execution binding for that
   session/endpoint). When organization is absent, `@conductable/agent-tools` ingress returns
   `UNAVAILABLE` (ADR-0007 §4). The resulting host-bound identity is supplied as **both** the
   command `sender` (`send`, `reply`, `ack`) **and** the query `reader` (`InboxQueryV1.reader`,
   `DeliveryStatusQueryV1.reader`) on `conductableMessagingV1`.
   > **Note (ADR-0007 supersession):** ADR-0007 (`docs/adr/0007-identity-and-access.md`, §2)
   > supersedes the `AuthenticatedSenderV1` sender/reader triples with a bound client obtained from
   > `access.authenticate(credential)`. Once the ADR-0007 baseline lands, ingress authenticates the
   > binding credential and calls messaging through the resulting bound client; the credential
   > isolation, one-shot create confirmation, and unique-binding lookup rules in this ADR remain
   > unchanged.
5. **MSG-03 verification semantics:** Real three-provider rings (DSH→Codex→Claude→DSH and reverse)
   must exercise actual `reply` calls linked by `replyTo` and record distinct `accepted`, `delivered`,
   and `processed` (only after explicit `ack`) delivery states in the redacted trace.

### 6. Reattach on restart, epoch rotation, and revocation
- **Host restart / cold resume:** Loopback ports and in-memory tokens are ephemeral across restarts.
  After restart, when `SessionServiceV1` dispatches `resume` or `execute` for a session, it calls
  `resolver.resolve({ kind: 'sessionRef', sessionRef })`. `@conductable/agent-tools` looks up the
  active organization binding for `sessionRef` (requiring **exactly one** active execution binding;
  ambiguity fails closed with `FORBIDDEN`), mints a fresh in-memory bearer token on the new
  loopback port, and returns the fresh `ResolvedToolAttachmentV1` — no caller has to re-pass a ref.
- **Binding epoch rotation (`endpointBound`):** `@conductable/agent-tools` subscribes to
  `conductableOrganizationV1.subscribe(...)`. Invalidation is keyed by binding
  (`participantId + endpointRef + epoch`), not participant-wide, so rebinding one endpoint does not
  cut off a participant's other sessions (ADR-0007 §6). When a binding is replaced (`epoch: e -> e+1`),
  all in-memory tokens for that binding with `epoch <= e` are immediately invalidated. Subsequent
  tool calls from the old session fail at ingress with `FORBIDDEN` (`stale_binding_epoch`), both live
  and after restart.
- **Revocation (`revoked`):** Revoking a binding immediately invalidates its in-memory tokens and
  any pending `ToolAttachmentRef`. Any live or post-resume tool call using a revoked binding is
  rejected at ingress with `FORBIDDEN` (`binding_revoked`).

## Alternatives Considered
1. **Pass raw `mcpServers` / `env` directly in `CreateSessionInputV1` and `RuntimeCommandV1`:**
   Rejected — `SessionServiceV1` persists command inputs in its ledger and exposes them in diagnostics,
   which would persist raw bearer tokens in violation of spec p.30 and `L5-agent-tools.md`.
2. **Pass `toolAttachmentRef` only from `create`/`resume` callers (caller-scoped):**
   Rejected — Claude opens a fresh `sdk.query({ resume })` per turn and Codex needs `config.mcp_servers`
   re-injected after App Server restarts; caller-scoped refs would drop tools on `send` or UI/conductor
   resumes. Session-keyed resolution fixes both.
3. **Providers import `@conductable/agent-tools` directly:**
   Rejected — violates `tests/architecture/boundaries.test.ts` (plugins may depend only on
   `@conductable/api-v1`).
4. **Passive-receive fallback when tool attachment is unavailable:**
   Rejected — explicitly forbidden by R03 (`requirements/R03.yaml`) and `AGENTS.md`.

## Consequences & Ownership
- **L1 (`@conductable/api-v1/session`, `@conductable/session`):** after PR #15 merges, lands
  `'session.toolAttachment'`, `ToolAttachmentRef`, `ResolvedToolAttachmentV1`,
  `ToolAttachmentLookupV1`, `ToolAttachmentResolverV1`, optional `toolAttachmentRef` on `create`,
  and session-keyed in-memory resolution on every `create`/`resume`/`execute` dispatch.
- **L2 / L3 (`provider-codex`, `provider-claude`):** advertise `'session.toolAttachment'` and inject
  `ResolvedToolAttachmentV1` (`mcp-stdio`) on `thread/start`/`thread/resume` (Codex) and `sdk.query()`
  turns (Claude).
- **L4 (`provider-dsh`):** no attachment changes required.
- **L5 (`@conductable/agent-tools`):** implements memory-only credential minting/revocation, loopback
  ingress + stdio MCP bridge, DSH native tool adapter (`ToolExecution.agent`), and `EndpointProviderV1`
  session bridge.
