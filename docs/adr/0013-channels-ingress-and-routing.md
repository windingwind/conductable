# ADR-0013: Channel Adapters (`channel-telegram`, `channel-discord`) — Ingress, Routing, and Approval Callbacks

Status: **Proposed** (Wave-2 design; no package implementation yet).
Owner approval: **required** before freezing any new `@conductable/api-v1` additions (AGENTS.md, ADR-0004).
Requirements: **R05** (channel contribution to `DEC-01..03`, `E04`), **R06** (`AUTH-02`, `E04-channels`, channel contribution to `E06`), **R08** (`P30-04`, credential isolation).
Spec references: `spec p.12`, `spec p.13`, `spec p.18`, `spec p.28`, `spec p.29`, `spec p.30`, `spec p.36`, `spec p.37`.

## Context

Requirements R05 and R06 require two independent human channel plugins — `@conductable/channel-telegram`
and `@conductable/channel-discord` — alongside DSH UI and a custom client example (`spec p.13`, `spec p.29`).
Two distinct human identities must be able to receive notifications, reply, and approve domain-specific
decisions across Telegram and Discord; one human may bind multiple endpoints with independent delivery,
deduplication, primary/backup failover, and per-endpoint revocation (`spec p.18`, `spec p.29`).

M2 established host-bound identity (`AccessServiceV1`, `ChannelIdentityCredentialV1`, `IngressVerifierV1`,
ADR-0007) and outbound messaging transport (`EndpointTransportV1`, `EndpointAddressV1`). Wave 2 must
connect real Telegram and Discord adapters to those contracts without leaking bot tokens, without
conflating chat/group IDs with human identity (`P30-04` / `AUTH-02`, `spec p.18`, `spec p.29`, `spec p.30`),
and without letting untrusted chat text approve requests or widen grants (`spec p.28`, `spec p.30`).

## Decision

### 1. Contract in `@conductable/api-v1` terms and versioning

Existing v1 contracts reused as-is:
- **`@conductable/api-v1/access`** (ADR-0007): `ChannelIdentityCredentialV1`
  (`{ kind: 'channelIdentity', ingressId, assertion }`), `IngressVerifierV1`, `AccessServiceV1`,
  and `BoundClientV1` (`organization`, `messaging`, `session`).
- **`@conductable/api-v1/messaging`**: `EndpointTransportV1` (`id`, `deliver(address, outbound): Promise<readonly MemberReceiptV1[]>`,
  `reconcile?(deliveryId, address): Promise<DeliveryReceiptV1>`), `OutboundDeliveryV1`,
  `MemberReceiptV1`, `EndpointAddressV1` (`providerId`, `accountId`, `conversationId?`, `threadId?`),
  and `MessagingRegistryV1.register('endpoint', transport)`.

Additions proposed for `@conductable/api-v1` (internal pre-R1 v1 with no version bump per owner
decision D298; additive-only after the R1 public freeze per ADR-0004):
1. **Canonical channel `EndpointRef` format** (`@conductable/api-v1/organization` documentation & validator):
   - `<platform>:<botOrAppId>:<verifiedPlatformUserId>` (e.g. `telegram:<botId>:<userId>`,
     `discord:<appId>:<userId>`).
   - Group, chat, channel, and guild IDs MUST NOT appear in `EndpointRef` and MUST NOT be bound as
     identity (`spec p.18`, `spec p.29`). Conversation/thread targets travel only on `EndpointAddressV1`.
2. **Endpoint routing policy port (`EndpointRoutingPolicyV1`)** in `@conductable/api-v1/messaging`:
   - Registered via `MessagingRegistryV1.register('endpointPolicy', policy): Disposer`.
   - Pure selector: given `{ participantId, scopeId, activeBindings, eventCategory?, urgency }`,
     returns an ordered list of `{ endpointRef, address: EndpointAddressV1 }` (primary, then backups)
     so messaging can route and fail over across a human's bound endpoints (`spec p.29`).
3. **Structured decision response binding** (consuming Wave-2 `@conductable/api-v1/coordination`
   `DecisionClientV1.command('respond', ...)`):
   - Channel interactive callbacks (Telegram inline buttons / Discord components) map to
     `{ requestId, decisionId, revision, actionDigest, action: 'approve' | 'deny' | 'answer', answer?, reason? }`.
   - No identity field is present in the payload; the bound client supplies the authenticated human
     principal (`spec p.28`, ADR-0007 §2).

### 2. Package boundaries and dependencies

- **Independent plugins**: `@conductable/channel-telegram` and `@conductable/channel-discord` remain
  separate workspace packages, each inserted with `disabled: true` in `@conductable/bundle` so users
  explicitly opt in (`spec p.12`, `docs/assumptions.md` A-07).
- **Compile-time dependencies**: ONLY `@conductable/api-v1` (plus `@deepseek-ai/cordis` peer and each
  adapter's private platform SDK/HTTP client). Neither package may import `@conductable/organization`,
  `@conductable/messaging`, `@conductable/session`, `@conductable/coordination`, or the other channel
  adapter (`tests/architecture/boundaries.test.ts`, ADR-0003).
- **Runtime Cordis injections** (all optional; fail-closed when absent):
  - `conductableAccessV1` (`AccessServiceV1`) — registers the adapter's `IngressVerifierV1`
    (`accepts: ['channelIdentity']`).
  - `conductableMessagingV1` (`MessagingRegistryV1`) — registers the adapter's `EndpointTransportV1`
    (`id: 'telegram'` or `'discord'`).
  - Wave-2 `conductableCoordinationV1` (optional) — when absent, messaging send/reply still operates
    and decision-callback interactions return a safe `UNAVAILABLE` notice (`spec p.28`).
- Channel adapters never read Conductable SQLite databases directly (`spec p.29`).

### 3. Failure, idempotency, and restart semantics

- **Outbound delivery and `in_doubt` reconciliation**:
  - Each adapter maintains a profile-scoped SQLite correlation store (`ADR-0005`, isolated under
    `dshPath('data', 'profiles', profile.name, 'conductable-channel-<platform>', 'channel.sqlite')`)
    mapping `(deliveryId, endpointRef)` → `{ externalMessageId?, status, updatedAt }`.
  - `EndpointTransportV1.deliver(address, outbound)` settles **every** `OutboundMemberV1` in
    `outbound.members` by returning a `readonly MemberReceiptV1[]` keyed by `deliveryId` (even for
    a single-message batch). Any member whose platform call times out or returns an ambiguous 5xx
    response is settled as `{ deliveryId, receipt: { kind: 'in_doubt', reason } }` (and any omitted
    member is treated as `in_doubt` by messaging) rather than blindly resending; confirmed members
    in the same batch still return `{ deliveryId, receipt: { kind: 'delivered', ... } }`.
  - `EndpointTransportV1.reconcile(deliveryId, address)` resolves a single `in_doubt` member and
    returns a single `DeliveryReceiptV1` by checking persisted correlation or platform receipt state;
    unconfirmed sends stay `{ kind: 'in_doubt', reason }` for safe expiry/dead-letter handling.
- **Inbound deduplication**:
  - Platform event IDs (Telegram `update_id` / `callback_query.id`; Discord `interaction.id` /
    `message.id`) are recorded in a bounded SQLite dedupe table and mapped to deterministic
    `RequestId`s (`ch:tg:<id>`, `ch:dc:<id>`). Webhook retries, gateway reconnects, or host restarts
    never emit duplicate `messaging.send` or `decision.respond` commands.
- **Multi-endpoint failover**:
  - Each routed delivery receives its own `DeliveryId` and independent loop/wakeup accounting; if the
    primary transport is unregistered or fails non-retryably, `EndpointRoutingPolicyV1` falls back to
    the next bound endpoint (`spec p.29`).
- **Unload, reload, and restart**:
  - Plugin disposal immediately unregisters `IngressVerifierV1` and `EndpointTransportV1`, clears
    in-memory assertions, and closes polling/gateway connections.
  - On restart, adapters resume from persisted cursor/offset without replaying settled callbacks;
    stale interactive approval buttons carry `(decisionId, revision, actionDigest)` and are rejected
    by the Decision/Session services with `EXPIRED` or `CONFLICT` (`spec p.28`).
- **Organization absent (ADR-0007 §4)**:
  - `AccessServiceV1.authenticate({ kind: 'channelIdentity', ... })` returns `UNAVAILABLE`; channel
    adapters refuse inbound commands and never fall back to local owner privileges (`spec p.30`).

### 4. Security (identity, authorization, and credential isolation)

- **Identity != Channel (`P30-04`, `AUTH-02`, `spec p.18`, `spec p.29`, `spec p.30`)**:
  - Inbound handlers verify platform authenticity (authenticated polling/gateway session, or TLS +
    platform secret-token/Ed25519 signature for webhook mode), reject bot-authored and forwarded-spoofed
    messages, and extract the verified platform user ID (`from.id` / `author.id` / `member.user.id`).
  - The adapter mints a single-use, short-lived, memory-only `assertion` mapped to
    `{ endpointRef: "<platform>:<botId>:<verifiedUserId>" }` and calls
    `access.authenticate({ kind: 'channelIdentity', ingressId, assertion })`.
  - **Group impersonation (`P30-04`)**: group/chat/channel/guild IDs never authenticate a participant
    and never confer admin/owner rights. Two distinct failure paths apply:
    1. **Unbound platform user** posting in an admin group: `AuthorityAdapterV1.resolveBinding`
       returns `NOT_FOUND` (and `FORBIDDEN` for a revoked, ambiguous, or epoch-mismatched binding),
       which `AccessServiceV1.authenticate` propagates before creating any participant principal or
       bound client. At the external channel boundary, the adapter maps both `NOT_FOUND` and
       `FORBIDDEN` to a generic refusal notice so external callers cannot probe whether a platform
       user ID is bound or revoked.
    2. **Bound non-admin user** posting in an admin group: authenticates strictly as their own
       `ParticipantId`; any privileged command (admin approval, grant widening, or cross-scope
       action) is denied by authorization with `FORBIDDEN` and records an authorization audit row
       (`actorId`, `action`, `scopeId`, `decision: 'deny'`, `reason`).
- **Untrusted text cannot approve or widen grants (`spec p.28`, `spec p.30`)**:
  - Plain chat text (e.g. `"APPROVE dec_1"`, `"GRANT *"`) is delivered strictly as untrusted message
    content with sender provenance and never alters tasks, approvals, or grants.
  - Approvals use structured interactive callbacks (or structured commands that carry no caller field)
    executed through the authenticated human's bound client, where Decision revision CAS,
    `actionDigest`, `generation`, authority, and `expiresAt` are enforced.
- **Per-endpoint revocation (`spec p.29`, ADR-0007 §5)**:
  - Revoking one of a human's bound endpoints (e.g. Telegram) immediately invalidates clients and
    subscriptions bound to that endpoint while preserving the human's other bound endpoint (e.g. Discord).
- **Credential isolation (`spec p.30`, ADR-0006)**:
  - Bot tokens, webhook secrets, and signing keys reside only in DSH credentials / profile secret
    storage (mode `0600`) or isolated process env. They never appear in `api-v1` DTOs, `EndpointRef`,
    `EndpointAddressV1`, command ledgers, SQLite tables, prompts, traces, or `ConductableErrorV1`
    messages.
- **Public ingress hardening (`spec p.29`)**:
  - Loopback/outbound-connection mode is the default. Any public webhook listener requires TLS,
    cryptographic/secret-token verification, bounded request body size, per-sender/IP rate limits,
    and scoped ingress.

### 5. Test plan and requirement coverage

| Layer | Suite / File | Coverage | Requirements / IDs |
| --- | --- | --- | --- |
| Contract (`test:contract`) | `tests/contracts/channel-{telegram,discord}.test.ts` | `EndpointTransportV1.deliver` per-member `MemberReceiptV1[]` (including a mixed batch with one `delivered` and one `in_doubt` member) and `reconcile(deliveryId, address)` single `DeliveryReceiptV1`; single-use `channelIdentity` assertion; bot-author & group-ID rejection; inbound dedupe; token redaction in errors/DTOs | `R06`, `AUTH-02` |
| E2E (`test:e2e:fake`) | `tests/e2e/authz/scenarios/channel-group-impersonation.test.ts`, `tests/e2e/channels/` | Promotes **`P30-04`** from `NOT_VERIFIED` to `PASS` over real `session` + `organization` + `messaging` + channel adapters (with fake platform HTTP/gateway stubs): two human participants; one human with 2 endpoints (Telegram + Discord) exercising dedupe, **primary-to-backup failover** when the primary transport is unregistered or fails non-retryably, and per-endpoint revocation; unbound group member refused at `authenticate` with `NOT_FOUND` (concealed generically at channel boundary, no participant principal created) and bound non-admin in an admin group denied privileged action with `FORBIDDEN` + authorization audit row; free-text `"APPROVE"` refused; structured approval callback CAS + digest | `R06`, `R08`, `AUTH-02`, `P30-04`; channel contribution to `R05` (`DEC-01..03`) |
| Real host (`test:host`) | `tests/host/channels/`, `tests/host/credentials/` | Pinned DSH host load/unload/reload (`disabled: true` default in bundle); restart continuity of dedupe/correlation SQLite; canary scan confirming bot tokens & webhook secrets never leak into DTOs, ledgers, prompts, traces, or `DSH_HOME` files | `R06`, `R08`; channel contribution to `E06` (full `E06` independent provider/policy/client tarballs and template preview/apply in `spec p.37` is covered by the extension/packaging suites, see ADR-0009) |
| Real smoke (`test:smoke:channels`) | `tests/smoke/channels.mjs` | Two real humans on dedicated Telegram + Discord test bots routing domain-specific decisions, secondary endpoint binding + dedupe + revocation, redacted traces; missing credentials report `NOT_VERIFIED` (never `PASS`) | `R06`, `E04-channels`; channel contribution to `R05` / `E04` (full `E04` across all three harnesses, nested escalation, concurrency, and revocation in `spec p.36` is covered by the E04/conductor suites, see ADR-0008 and ADR-0011) |

## Alternatives considered

1. **Bind Telegram chat/group IDs or Discord channel IDs directly as `EndpointRef`**: Rejected —
   violates `spec p.18`, `spec p.29`, and `spec p.30` (`AUTH-02`, `P30-04`) by allowing any group
   member to impersonate an admin or owner.
2. **Share one combined `@conductable/channels` package for Telegram and Discord**: Rejected —
   violates the 14-package boundary mandate (AGENTS.md, ADR-0003) and prevents independent install,
   upgrade, and opt-in enabling.
3. **Pass verified platform user IDs in `SendRequestV1` or `DecisionRespondInputV1`**: Rejected —
   violates ADR-0007 §2 (no request payload declares actor/sender).

## Consequences

- `P30-04` (`AUTH-02`) moves from `NOT_VERIFIED` to `PASS` once Wave-2 channel adapters and their
  e2e/contract suites land; `E04-channels` moves to `PASS` only after real-bot smoke verification.
- Each channel adapter owns its own small SQLite correlation/dedupe store under the isolated DSH
  profile directory (ADR-0005) and no shared DB access across packages.

## Open questions for the owner

1. **Test bots and human identities (`Q-04`)**: Provisioning of dedicated Telegram and Discord test
   bots, two real human test accounts, and isolated test chat/guild for `test:smoke:channels` and
   `E04-channels`.
2. **Default transport mode for R1**: Confirm outbound-only connections (Telegram long-polling +
   Discord Gateway WebSocket) as the default R1 mode so no public HTTP ingress is required out of the
   box, with public webhook mode optional (behind TLS + rate limit + signature verification).
3. **Human endpoint pairing UX**: Confirm whether R1 pairs human Telegram/Discord accounts via a
   one-time owner-issued pairing code or explicit owner `bindEndpoint` command in UI/CLI.
4. **API v1 contract additions**: Confirm adding `EndpointRoutingPolicyV1` (`register('endpointPolicy')`)
   and the canonical channel `EndpointRef` rule inside pre-freeze `@conductable/api-v1`.
