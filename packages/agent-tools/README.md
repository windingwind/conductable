# @conductable/agent-tools

DSH native tools, scoped `mcp-stdio` bridge, `ToolAttachmentResolverV1`, and agent
`EndpointTransportV1` with host-bound caller identity (ADR-0006, ADR-0007, D300c–d).

## Purpose
Enables active, authenticated agent-to-agent messaging across DSH, Codex, and Claude Code without
a Conductor relay:
- Registers `endpointBinding` (`conductable-agent-tools:mcp`) and `hostCall`
  (`conductable-agent-tools:dsh`) `IngressVerifierV1`s on `conductableAccessV1`.
- Implements `ToolAttachmentResolverV1` (`resolve` → one-shot `confirm` → `release`, plus cold
  `sessionRef` lookup) on `conductableSessionV1`, keeping ephemeral bearer tokens memory-only and
  excluded from DTOs, schemas, and `toJSON()`.
- Runs a loopback-only (`127.0.0.1`) HTTP broker backed by a stdio MCP bridge (`mcp-stdio-bridge`)
  for Codex/Claude and registers the collaboration tools (`conductable_send`, `conductable_reply`,
  `conductable_ack`, `conductable_inbox`) plus ADR-0011 §2 conductor decision & session read tools
  (`conductable_decision_get`, `conductable_decision_explain_route`, `conductable_decision_respond`,
  `conductable_decision_escalate`, `conductable_session_get`, `conductable_session_history`) on
  DSH's `tools` service. Decision tools fail closed with `UNAVAILABLE` when `@conductable/coordination`
  is absent.
- Registers `createAgentEndpointTransport` (`EndpointTransportV1`) on `conductableMessagingV1`
  with durable profile-scoped SQLite `WakeCorrelationStore` for reload-safe batch reconciliation,
  fresh attempt IDs after conclusive retryable `CONFLICT`, and post-commit cleanup.

## Public surface
- Cordis plugin: `name = 'conductable-agent-tools'`, `inject = []` (optional services attached via
  `ctx.inject([key], ...)` inside `apply()`), `apply(ctx, config)`.
- Exports: `createAgentToolsRuntime`, `createAttachmentController`, `createAgentEndpointTransport`,
  `createSqliteWakeCorrelationStore`, `createInMemoryWakeCorrelationStore`,
  `EphemeralCredentialStore`, `AGENT_TOOL_DESCRIPTORS`, `executeAgentTool`, `startLoopbackBroker`.

## Configuration
- `getAuthority?: () => AuthorityAdapterV1 | undefined`: organization authority adapter (defaults
  to standalone fail-closed `() => undefined`; invalidation subscription attaches on startup or
  lazily when an authority appears).
- `bindExecutionEndpoint?: BindExecutionEndpointFn`: host binder called during `confirm()`.
- `getSessionClient?: SessionClientProvider`: host-bound `SessionClientV1` used by the agent
  endpoint transport to wake sessions (expected to be the host-bound owner client; `A-L5-03`).
- `correlationStore?: WakeCorrelationStore` / `correlationDbPath?: string`: optional override for
  durable wake correlations (defaults to profile-scoped SQLite when `profileContext` + `dshPath`
  are present, otherwise in-memory).

## Limits (M2)
- Standalone mode (no organization authority): every agent tool and attachment ref issuance returns
  `UNAVAILABLE`, while `resolve({ kind: 'sessionRef' })` returns `undefined` so ordinary unattached
  sessions continue normally (D300d, ADR-0006 §3).
- Relies on `AuthorityAdapterV1.resolveBinding` returning `NOT_FOUND` (never bound) vs `FORBIDDEN`
  (revoked/replaced/ambiguous/epoch mismatch) (`A-L5-02`).
- Proof of endpoint control during `bindEndpoint` (B1 remainder) is required before untrusted
  external ingresses bind arbitrary `codex:`/`claude:` endpoints (`A-L5-03`).
- Deterministic L1 contract tests cover the three-harness ring with real spawned `mcp-stdio`
  bridges; live three-model MSG-03 verification runs separately in L3 probes (`T-L5-05`).
