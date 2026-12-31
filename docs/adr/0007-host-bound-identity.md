# ADR-0007: Host-bound identity and v1 contract alignment

Status: **Proposed — needs recorded owner approval** (security model change, AGENTS.md §Execution 4).
Trigger: independent audit 2026-12-31, findings B1, B2, M8, M18 (`docs/review/audit-2026-12-31-triage.md`).

## Context
Spec pp.17, 26, 30 and AGENTS.md require sender identity to be bound by the host at authenticated
ingress. The merged v1 contracts instead take identity as request data: `CallerBindingV1`
(`participantId`, `endpointRef`, `epoch`) in organization commands and `AuthenticatedSenderV1` in
messaging. None of these values is secret, `bindings` can be read without identity, and the default
owner triple is the constant `owner` / `local:owner`. Any code that can build the triple acts as that
participant. The session service gives every consumer an owner view by default.

Trust model unchanged (AGENTS.md §Security): authorization is cooperative inside a trusted host;
installed plugins are trusted. Identity binding protects against LLM output, tool payloads and external
users, not against malicious plugins or same-UID processes.

## Decision
1. **Identity is an opaque handle, not data.** `PrincipalV1` (api-v1/common) is an opaque,
   non-serializable object passed as host call context (a separate argument), never inside DTOs,
   ledgers, events or traces. Services never accept a caller triple in a request. Tool and channel
   payloads have no identity fields. This supersedes the sender/reader triples in ADR-0006.
2. **Only ingress mints principals.** The organization service issues them for a binding that an
   ingress has verified: `issuePrincipal(binding) → PrincipalV1` and `resolvePrincipal(principal) →
   { participantId, bindingEpoch } | undefined`. Ingress keeps its own credential store private:
   agent-tools maps its token (or a DSH `ToolExecution.agent`) to the execution endpoint, looks up the
   single active binding for it and asks organization for the principal. Services resolve the principal
   on every use, so revocation and epoch rotation apply immediately (`FORBIDDEN`).
3. **Credentials.** Binding tokens minted by agent-tools per binding (ADR-0006); channel identities
   verified by the channel adapter (W5); the local owner credential is a random secret created on first
   start in the profile data directory (mode 0600) and read by the local owner ingress (DSH UI/CLI). No
   constant owner identity remains.
4. **Organization absent (owner-only mode).** Only the local owner exists: session and messaging serve
   trusted host plugins as owner and reject external ingress (agent tools, channels) with
   `UNAVAILABLE`. No default owner view is handed to arbitrary consumers once organization is present.
5. **Authority follows scope (B1, M8).** `bindEndpoint` requires authority over the target participant
   **and** a host-verified association with the endpoint (an execution endpoint is bound by the ingress
   that controls it, never named by string alone). An execution endpoint has at most one active
   binding; a conflicting bind is rejected, and ambiguous lookups fail closed (`FORBIDDEN`). One human
   may hold several distinct endpoints. Organization commits are authorized at the affected scope;
   delegation never exceeds the caller's own rights, expiry or resource limits.
6. **Replay respects identity.** A repeated request returns the recorded result only after the
   principal resolves and matches the original caller and operation; replay comes before mutable
   execution checks (request expiry, provider availability), and a fresh dispatch is authorized as
   usual.
7. **Hop accounting is host-derived (M7).** A turn started by a delivery carries that delivery's
   causation context; every send or reply from that turn inherits it, whether or not the payload names
   a causation id. Two agents that wake each other with plain `send` reach the hop limit.
8. **Session authorization port in api-v1.** The `AuthorityAdapter` interface moves from
   `@conductable/session` to `api-v1/session` so organization can supply it without a package import.
9. **v1 alignment in the same pass (M18).** All services return receipts / `ConductableErrorV1` at the
   public boundary (no thrown package error classes), list queries use `PageQueryV1` / `nextCursor`,
   timestamps are ISO-8601 strings, and `SESSION_API_VERSION` and related API versions become
   `1.0.0-alpha.N` (semver helper accepts prerelease) until the freeze in ADR-0004. Provider
   registrations (L2–L4) move to a range that admits the prerelease (`^1.0.0-alpha.0`) in the same
   change, with a test that all three register. Messaging
   `subscribe` is additive and lands with its first consumer (W5).

## Consequences
- Breaking changes to draft v1 signatures in organization, messaging and session; acceptable before the
  ADR-0004 freeze and cheaper now than after wave 2 builds on them.
- Order: this ADR (owner approval) → L5 organization + messaging, L1 api-v1 common/session + session
  service (after #15), L2–L4 registration ranges, in one contract pass with ADR-0006 → wave-2 lanes
  start on the new contracts.
- `docs/assumptions.md` records the trusted-plugin limit; `docs/architecture.md` links this ADR.

## Alternatives rejected
- Signed tokens (HMAC/JWT) for in-process calls: adds key management without protecting against
  trusted plugins, which can read keys anyway.
- Keeping `CallerBindingV1` and adding a secret field: secrets would travel in DTOs and ledgers.
