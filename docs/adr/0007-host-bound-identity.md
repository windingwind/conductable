# ADR-0007: Host-bound identity, scoped authority and v1 contract alignment

Status: **Accepted** — owner decision D298 (2026-12-31) approves the host-bound identity direction as
specified in section 3 of the owner's M2 audit-response directive (2026-12-31; internal record), with
**no version changes**. One point awaits owner confirmation: behaviour with organization absent (§4 below).
Trigger: independent audit 2026-12-31 (B1, B2, M8, M1–M4, M15, M18; audit and triage are internal
records).

## Context
Spec pp.17, 26, 30 and AGENTS.md require identity to be bound by the host at authenticated ingress.
The merged v1 contracts take identity as request data (`CallerBindingV1` in organization,
`AuthenticatedSenderV1` in messaging). These values are not secret, `bindings` can be read without
identity, and the owner triple is the constant `owner` / `local:owner`. The session service gives
every consumer an owner view by default.

Trust model unchanged (AGENTS.md §Security, directive §3): authorization is cooperative inside a trusted
host. Ingress authentication protects against LLM output, tool payloads and external users; it is not
an OS sandbox and does not isolate trusted plugins or same-UID processes.

## Decision
1. **Four concepts, shared by every service.** Participant (stable organization identity), Endpoint
   (actual entry: a session, a chat account, a UI connection), Principal (authenticated caller),
   Authority (an operation on a resource within a scope). No payload declares actor, sender or owner.
2. **Bound clients from trusted ingress.** Ingress authenticates a credential and receives a client
   bound to the resulting principal (directive §3 shape; names are implementation detail):
   `access.authenticate(credential) → client` with `client.organization`, `client.messaging`,
   `client.session`. The principal is a runtime binding held by the issuing service (not a value an
   ordinary caller can construct; a TypeScript brand is not the boundary) and never appears in DTOs,
   ledgers, events or traces. This supersedes the sender/reader triples in ADR-0006.
3. **Credentials per ingress.** DSH native tools resolve identity from the trusted host call context
   and refuse privileged operations without it. External MCP/IPC uses credentials bound to one
   endpoint, participant and epoch (agent-tools, ADR-0006; its credential map stays private). Chat
   platforms and UI resolve identity from their authenticated connection. The local owner credential is
   a random secret created on first start in the profile data directory (mode 0600). No default owner
   view and no fixed owner credential.
   - *Amendment (2027-01-02, D326 PI-02):* `api-v1/access` adds the additive `RemoteUiCredentialV1`
     (`kind: 'remoteUi'`, `{ ingressId, token }`), `REMOTE_UI_INGRESS_ID`, and
     `RemoteUiIngressVerifierV1` / `createRemoteUiIngressVerifier` so `@conductable/ui` and remote
     clients authenticate through `AccessServiceV1.authenticate` into a `BoundClientV1` with the same
     organization-backed authority and immediate binding-invalidation semantics as channels and
     agent-tools, rather than maintaining a parallel principal model.
4. **Organization absent** (owner decision D300(d); internal record). No service falls back to "any identity": only the local owner credential
   authenticates; external ingress (agent tools, channels) returns `UNAVAILABLE`.
5. **Checked on every use.** Every query, command and subscription checks authority and binding
   validity. Revocation or epoch change invalidates existing clients and subscriptions immediately.
6. **Binding and delegation (B1, M8).** `bindEndpoint` requires authority over the target participant
   and over the endpoint: an execution endpoint is bound by the ingress that controls it, never named
   by string alone; it has at most one active binding, conflicts are rejected and ambiguous lookups
   fail closed. One human may hold several endpoints. ChangeSets are authorized for every affected
   resource and scope; delegation never exceeds the delegator's rights, scope or expiry. Management,
   reporting and grant relations stay independent; a lead manages within its authority without the
   root owner.
7. **Command ledger order (directive §4).** (1) authenticate and verify the binding; (2) look up history
   by identity namespace + requestId + canonical payload digest: same request → existing receipt or
   current state, different payload → `CONFLICT`, never another caller's record; (3) for a new
   command, check authority, target ownership and provider capability; (4) atomically persist the
   reservation and required business records before external I/O; (5) record dispatch and settlement;
   if a crash leaves execution unknown → `IN_DOUBT`, no blind resend. The session service is the only
   authority for the session business ledger; providers keep only protocol correlation and transient
   de-duplication. Organization and messaging keep their own transactional idempotency.
8. **Hop accounting is host-derived (M7).** A turn started by a delivery carries that delivery's
   causation context into every send or reply from that turn; payloads cannot reset or lower it.
9. **Authority port in api-v1.** The session authorization interface moves from `@conductable/session`
   to `api-v1/access` as `AuthorityAdapterV1`, one port for every domain, so organization supplies it
   without a package import. `AccessServiceV1` is implemented inside `@conductable/session` (an internal
   module, no new package boundary): session is part of every installation, and access must keep working
   when organization is absent (§4), so organization cannot host it.
10. **v1 alignment without version changes (M18, m8).** Queries: paging and expected errors; commands:
    receipts and correlation ids where a command has a lifecycle; registrations: lifecycle; events:
    source, order and subscription; ISO-8601 time and common id formats; no raw SQLite/RPC errors or
    secrets across the boundary; no Node-only `Buffer` in api-v1 (browser consumer test). Versions stay
    as they are; contracts and all consumers are changed directly with no compatibility layer.

## Consequences
- Breaking changes to internal v1 signatures in organization, messaging and session; all consumers
  and docs updated in the same pass. Development data needing migration or cleanup is recorded.
- Order (directive §10): this ADR and ADR-0006 → one coordinator-maintained api-v1 contract baseline →
  organization/messaging, session, three providers and testing in parallel on that baseline → M2
  Integration Candidate with joint gates → wave 2.
- `docs/assumptions.md` records the trusted-plugin limit.

## Alternatives rejected
- Signed tokens (HMAC/JWT) for in-process calls: key management without protection against trusted
  plugins, which can read the keys.
- Keeping `CallerBindingV1` with an added secret field: secrets would travel in DTOs and ledgers.
