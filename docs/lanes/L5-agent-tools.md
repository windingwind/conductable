# L5 (wave 2) — `@conductable/agent-tools`

Work package W3 (agent-tools part) · Requirements R03, R02 (scope), R08 (auth/audit) · Spec pp.13, 26
(message path; "MCP/CLI token bound by Host"), acceptance MSG-03, E02.
Builds on merged L5 M2 (`organization`, `messaging`) and L2/L3/L4 probes P0-A/P0-B/P0-C.

Process and quality: [lane rules](README.md) and [`docs/CODE_STYLE.md`](../CODE_STYLE.md) apply in full.

## Scope
The consumer package that lets DSH, Codex and Claude sessions **actively** send, reply and ack through
authenticated tools, plus the endpoint bridge that delivers messages into agent sessions. Message
semantics stay in `messaging`; agent-tools is ingress (tools → `MessagingServiceV1`) and egress
(`EndpointProviderV1` → session send / wake).

## Owns
`packages/agent-tools/**`, `tests/contracts/agent-tools*.test.ts`, `tests/security/agent-tools*`,
`tests/integration/agent-tools/**`, `fixtures/traces/agent-tools/**`, `docs/adr/0006-*.md`,
`docs/blockers/L5-*.md`, `docs/assumptions/L5.md`.

## Step 1 — ADR-0006 tool attachment contract (before any contract code)
Providers need a way to give a session its scoped tool endpoint; `api-v1/session` has none today.
Measured paths: Codex per-thread `config.mcp_servers` on `thread/start`/`resume`
(`tests/integration/codex/P0-A-IDENTITY-BINDING.md`), Claude SDK per-query `mcpServers` (P0-B), DSH
native tools with host-supplied caller (`ToolExecution.agent`, P0-C). Propose in ADR-0006:
- where the attachment travels (session create/resume input, provider SPI, or a provider-side
  registration agent-tools calls), and the provider capability that advertises it;
- how the binding credential reaches the tool process **without** entering persisted or observable DTOs,
  ledgers, traces, prompts or tool schemas;
- reattach on resume / restart / epoch rotation, and revocation behaviour (old credential → `FORBIDDEN`).
Send the ADR to the coordinator. `api-v1/session` is L1-owned: the coordinator decides who lands the
contract change once the ADR is accepted. Provider-side injection is done by L2/L3 in their packages.

## Must implement
- Host-bound identity: one credential per binding `{participantId, sessionRef, bindingEpoch}`, even
  when sessions share one App Server (P0-A); sender **and** reader (`InboxQueryV1`,
  `DeliveryStatusQueryV1`) resolved only from the credential at ingress; tool schemas have no sender
  or reader field. Revoked binding or old epoch → `FORBIDDEN`, live and after restart.
- Tools: `send`, `reply`, `ack`, `inbox`, `deliveryStatus` mapped 1:1 to `MessagingServiceV1`; requestId
  passthrough for dedupe; stable v1 error codes; untrusted content never changes authority.
- DSH: native tool registration through the host's documented tool API; missing caller agent → reject.
- Codex/Claude: one scoped MCP server (stdio bridge → loopback host ingress) adopting the P0-A design.
- Endpoint bridge: `EndpointProviderV1` for agent participants delivering via `SessionServiceV1`
  (`inbox` vs `wake`/`batch` per messaging policy); running targets queue; uncertain delivery → IN_DOUBT.
- Works with coordination/conductor absent; when organization is absent, agent-tools ingress returns `UNAVAILABLE` (ADR-0007 §4).

## Done when
ADR-0006 accepted; MSG-03 real: DSH→Codex→Claude→DSH and the reverse ring via tools, no conductor
turn, each hop answered by an actual `reply` linked by `replyTo`, and the redacted trace shows the real
caller and accepted, delivered and processed-after-explicit-ack as distinct states; AUTH cases for forged sender, old epoch and
revoked binding; E02 evidence recorded (or BLOCKED with evidence if a provider path is missing —
never a passive-receive fallback).

## Dependencies and order
ADR-0006 and the identity/ingress core can start now against `api-v1` contracts with fakes. The endpoint
bridge needs L1 M2 (`SessionServiceV1`, PR #15); real rings need L2/L3/L4 M2 merged plus their
injection support.

## Do not
Put message semantics in agent-tools; accept sender identity from tool input; store raw credentials in
DTOs, ledgers or traces; relay messages through a conductor or LLM; create a second agent loop.
