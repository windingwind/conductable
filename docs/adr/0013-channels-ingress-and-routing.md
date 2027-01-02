# ADR-0013: Channel Adapters (`channel-telegram`, `channel-discord`, `channel-feishu`) — Ingress, Routing, and Approval Callbacks

Status: **Proposed** (Wave-2 design; Telegram & Discord core landed; Feishu/Lark amended per owner decision D315).
Owner approval: **required** before freezing any new `@conductable/api-v1` additions (AGENTS.md, ADR-0004).
Requirements: **R05** (channel contribution to `DEC-01..03`, `E04`), **R06** (`AUTH-02`, `E04-channels`, `E04-feishu`, channel contribution to `E06`), **R08** (`P30-04`, credential isolation).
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
3. **Human endpoint pairing UX — Resolved (owner decision D325)**: Humans are full organization
   participants. R1 implements owner-issued one-time pairing codes alongside explicit `bindEndpoint`
   (retained as the admin fallback):
   - `@conductable/organization` exposes `issuePairingCode(participantId, channel, ttlMs <= 15 min)`
     and `revokePairingCode(pairingCodeId)` on `OrganizationCommandsV1`, plus single-slot
     per-channel `registerPairingIngress(channel, verifier)` (duplicate -> `CONFLICT`) and
     `redeemPairingCode({ code, credential })` on `OrganizationRegistryV1`.
   - Issued codes are high-entropy single-use secrets returned ONLY on initial issuance
     (`replayed === false`); only their SHA-256 hash is persisted in SQLite (never plaintext at
     rest, in idempotency receipts, audit records, outbox, events, logs, or errors).
   - `@conductable/channel-telegram`, `@conductable/channel-discord`, and
     `@conductable/channel-feishu` handle `/pair <code>` exclusively in direct messages (`private` /
     no `guildId` / `p2p`), minting a single-use `channelIdentity` assertion from the
     platform-verified sender ID. Group/guild/channel `/pair` messages are refused without calling
     `redeemPairingCode`. All redemption failures (unknown, expired, revoked, replayed, wrong
     channel, impostor, or per-sender brute-force rate limit) return a uniform generic `FORBIDDEN`
     with no existence oracle.
4. **API v1 contract additions**: Confirm adding `EndpointRoutingPolicyV1` (`register('endpointPolicy')`)
   and the canonical channel `EndpointRef` rule inside pre-freeze `@conductable/api-v1`.

---

## Amendment A: Feishu / Lark Channel Adapter (`@conductable/channel-feishu`, owner decision D315)

Per owner scope decision **D315** (2027-01-01), conductable adds **Feishu / Lark** as a third
independent human channel plugin alongside `@conductable/channel-telegram` and
`@conductable/channel-discord`.

### A.1 Package, app model, and configurable domain

- **Independent plugin**: `@conductable/channel-feishu` is a separate workspace package, inserted
  with `disabled: true` in `@conductable/bundle` so users opt in explicitly (`spec p.12`,
  `docs/assumptions.md` A-07). Compile-time dependencies remain strictly `@conductable/api-v1`,
  peer `@deepseek-ai/cordis`, and Node 24 built-ins (`node:crypto`, `node:sqlite`, `fetch`,
  `WebSocket`) — zero imports from other conductable packages (ADR-0003).
- **App model**: Feishu custom app (企业自建应用) with the **Bot** capability enabled.
- **Single adapter for Feishu & Lark**: one package serves both Feishu (`https://open.feishu.cn`)
  and Lark (`https://open.larksuite.com`) via a configurable `domain: 'feishu' | 'lark'` option
  (default `'feishu'`). Only allowlisted official API base URLs are permitted via user/plugin
  config; any test base-URL override is strictly programmatic-only (injected into the HTTP/WS
  client in tests, never accepted from user config or environment variables) so `App Secret` and
  `tenant_access_token` can never be redirected to a non-official host.

### A.2 Event intake, verification, and minimal app scopes

- **Default transport — Long-connection (WebSocket) mode**: outbound-only persistent connection
  from the local host to the Feishu/Lark event gateway so no public HTTP URL or tunnel is required
  for normal operation (`spec p.29`).
- **Optional transport — HTTP event subscription (webhook) mode**: behind TLS, requiring **both**
  `Encrypt Key` and `Verification Token` as mandatory configuration — if HTTP mode is enabled
  without either secret, the adapter refuses to start (and rejects any HTTP request with
  `FORBIDDEN`). Both `im.message.receive_v1` and `card.action.trigger` HTTP deliveries MUST traverse
  this single authenticated path (never a separate unsigned callback URL):
  1. **Mandatory encrypted envelope**: reject every unencrypted HTTP body lacking `{ encrypt }`
     with `FORBIDDEN`.
  2. **Request signature verification**: validate `X-Lark-Signature` against
     `SHA-256(X-Lark-Request-Timestamp + X-Lark-Request-Nonce + encryptKey + rawBody)` using
     constant-time comparison (`timingSafeEqual`), with a timestamp freshness window (`±300s` /
     ±5 minutes).
  3. **Nonce replay rejection over the full freshness window**: retain every accepted nonce until
     `timestamp + 300s` (time-based expiration only); if the bounded nonce cache reaches capacity,
     fail closed by rejecting new requests (`FORBIDDEN` / HTTP 503) rather than evicting live
     unexpired nonces.
  4. **Payload decryption (`Encrypt Key`)**: decrypt `{ encrypt }` using AES-256-CBC
     (`key = SHA-256(encryptKey)`, `iv = ciphertext[0..16]`) before parsing event fields.
  5. **Verification Token check**: constant-time comparison (`timingSafeEqual`) of the decrypted
     payload's `header.token` (v2) / `token` (v1) against the configured `Verification Token`.
  6. **Fail-closed parsing**: unsigned, unencrypted, expired, replayed, or mismatched requests are
     rejected with `FORBIDDEN` before dedupe or cursor updates; identity and callback fields are
     extracted exclusively from the verified, decrypted raw body.
- **Bot-author filtering**: messages where `sender.sender_type` is `'app'` or `'bot'` (or where
  `sender.sender_id.open_id` is absent) are dropped with `FORBIDDEN` before authentication.
- **Subscribed events**:
  - `im.message.receive_v1` (p2p direct messages and group `@bot` mentions).
  - Interactive card action callbacks (`card.action.trigger`).
- **Minimal app scopes**:
  - `im:message:send_as_bot` (send notifications and cards),
  - `im:message.p2p_msg:readonly` and `im:message.group_at_msg:readonly` (receive p2p and group `@` messages),
  - `im:chat:readonly` (read chat metadata when routing replies),
  - `contact:user.id:readonly` ONLY if explicitly needed for optional human pairing UX (not
    required for runtime ingress, delivery, or card callbacks).

### A.3 Message types, identity (`P30-04` / `AUTH-02`), and decision callbacks

- **Identity (`open_id` only; `chat_id` never identity)**:
  - Canonical `EndpointRef`: `feishu:<appId>:<openId>`, where `appId` is the custom app ID
    (e.g. `cli_...`, which is app- and tenant-scoped across Feishu and Lark and therefore isolates
    identities per app/domain under the shared `feishu:` prefix) and `openId` is the app-scoped
    user `open_id` matching `/^ou_[A-Za-z0-9_-]{8,128}$/`.
  - `chat_id` (`oc_...`), `message_id` (`om_...`), and `union_id` (`on_...`) are NEVER bound as
    identity and are rejected both syntactically (`INVALID`) and at ingress.
  - Bound as `ChannelIdentityCredentialV1` (`{ kind: 'channelIdentity', ingressId: 'channel-feishu', assertion }`)
    through the same single-use, TTL-bounded, memory-only `FeishuAssertionStore` (scoped strictly
    to `feishu:<appId>:<openId>`) → `AccessServiceV1.authenticate` → `BoundClientV1` flow as
    Telegram and Discord.
  - **`P30-04` / `AUTH-02` parity**:
    1. Unbound Feishu user posting in an admin group (`oc_...`) fails at `authenticate` with
       internal `NOT_FOUND` (no participant principal created) and receives the generic external
       refusal `'Access denied.'`.
    2. Bound non-admin posting in an admin group authenticates strictly as their own
       `ParticipantId`; privileged actions are denied with `FORBIDDEN` and record a durable
       `decision: 'deny'` authorization audit row with zero secrets.
- **Outbound message types**: `text` and `post` (rich text) for notifications; `interactive` cards
  for decisions (`DEC-01..03`).
- **Interactive card callbacks & plain-text containment**:
  - Card actions (`card.action.trigger`) extract the clicking user's `operator.open_id`, authenticate
    via `ChannelIdentityCredentialV1`, and map the structured action payload to
    `{ requestId: 'ch:fs:card:<eventId>', decisionId, revision, actionDigest, action, answer?, reason? }`
    using Feishu's stable `header.event_id` (never persisting any raw callback `token` in
    `inbound_dedupe`, ledgers, or logs) with no caller/identity field. Callbacks whose `decisionId`
    or `actionDigest` contains any configured secret are rejected (`INVALID`) before invoking the
    decision handler; `answer` and `reason` are scrubbed.
  - Plain chat text (e.g. `"APPROVE dec_1"`, `"GRANT *"`) is forwarded strictly as untrusted
    `kind: 'text'` content via `BoundClientV1.messaging.command('send', ...)` and never approves
    decisions or widens grants (`spec p.28`, `spec p.30`).

### A.4 Credentials and secret isolation (`ADR-0006`, `spec p.30`)

- **`tenant_access_token`**: acquired on demand from `App ID` + `App Secret` via
  `POST /open-apis/auth/v3/tenant_access_token/internal`, kept **in memory only**, proactively
  refreshed before expiry, and cleared on plugin `dispose()`. Never written to SQLite, traces, or
  disk.
- **Credential storage (test-profile-only per D315)**: in runtime and live smoke (`E04-feishu`),
  `App Secret`, `Verification Token`, and `Encrypt Key` live exclusively in the DSH profile
  credential store (`ADR-0006`, mode `0600` under the isolated test profile) — never sourced from
  process environment variables or committed config. If the test profile credential store lacks
  these secrets, live smoke reports `NOT_VERIFIED` (never `PASS`). Synthetic fake-tier contract,
  e2e, and real-host tests inject runtime-generated synthetic fixtures programmatically. None of the
  four secrets ever appear in `api-v1` DTOs, `EndpointRef`, `EndpointAddressV1`, command ledgers,
  SQLite tables, prompts, tool schemas, traces, or logs.
- **Redaction & canary coverage**: the adapter scrubs `appSecret`, `verificationToken`,
  `encryptKey`, and the current in-memory `tenantAccessToken` (raw, URL-encoded, base64, base64url)
  from all HTTP errors, receipt reasons, forwarded inbound text/callbacks, and SQLite rows; real-host
  tests run `canary-scanner.ts` over all four secrets across every trace record and `DSH_HOME` file.

### A.5 Delivery, `in_doubt` reconciliation, cursor safety, and rate limits

- **Outbound transport (`EndpointTransportV1`, `id: 'feishu'`)**:
  - Profile-scoped SQLite store at
    `dshPath('data', 'profiles', profile.name, 'conductable-channel-feishu', 'channel.sqlite')`
    (ADR-0005), using composite key `PRIMARY KEY (delivery_id, endpoint_ref)`, bounded
    `inbound_dedupe`, `channel_cursor`, and `unresolved_cursors` watermark barrier (same crash/race
    semantics as Telegram and Discord).
  - **Retaining `appId` through `EndpointAddressV1`**: Feishu `EndpointAddressV1.accountId` carries
    `<appId>:<openId>` (e.g. `cli_A:ou_12345678`, requiring no `EndpointTransportV1` interface
    change; coordinated with L5 in `@conductable/messaging`). Before any outbound I/O in `deliver`
    and before correlation lookup in `reconcile`, the adapter parses `(addrAppId, openId)` from
    `address.accountId`, validates `openId` against `FEISHU_OPEN_ID_RE`, and verifies
    `addrAppId === configuredAppId`:
    - If `addrAppId !== configuredAppId` (e.g. a stale `cli_A` binding delivered after rotating to
      `cli_B`), `deliver` performs zero network I/O and settles `{ kind: 'failed', retryable: false, errorCode: 'FS_APP_MISMATCH' }`,
      and `reconcile` returns `{ kind: 'in_doubt', reason: 'feishu appId mismatch' }` rather than
      returning another app's receipt.
    - When matched, the adapter reconstructs `endpointRef = feishu:<addrAppId>:<openId>` for
      `(delivery_id, endpoint_ref)` correlation keying.
  - `deliver(address, outbound)` settles every `OutboundMemberV1` into `readonly MemberReceiptV1[]`:
    - Sends to `receive_id_type = 'chat_id'` when `address.conversationId` (`oc_...`) is set, or
      `receive_id_type = 'open_id'` using the parsed `openId` (`ou_...`).
    - Validates Feishu `data.message_id` strictly against `/^om_[A-Za-z0-9_-]{8,128}$/`; malformed
      or secret-bearing success IDs settle as `{ kind: 'in_doubt', reason }`.
    - Timeouts and 5xx settle as `{ kind: 'in_doubt', reason }` (never blindly resending).
    - **Rate-limit handling**: HTTP 429 and Feishu rate-limit codes (e.g. `99991400`, `230020`)
      return `{ kind: 'failed', retryable: true, errorCode: 'FS_RATE_LIMIT' }` (honoring
      `Retry-After` backoff when present).
    - Non-retryable 4xx (e.g. bot removed from chat, invalid `receive_id`, or `FS_APP_MISMATCH`)
      return `{ kind: 'failed', retryable: false, errorCode }` so `EndpointRoutingPolicyV1` can
      fail over to a backup endpoint (e.g. Telegram or Discord).
  - `reconcile(deliveryId, address)` validates `addrAppId === configuredAppId`, matches
    `(deliveryId, endpointRef)` in persisted SQLite, and returns a single `DeliveryReceiptV1`
    (cross-account and cross-app mismatches return `in_doubt`).

### A.6 Proposed `@conductable/api-v1` diff and L5 messaging seam (coordinator-merged)

To support `feishu:<appId>:<openId>` cleanly in `@conductable/api-v1/organization` (and keep L5's
`@conductable/messaging` canonical mapping in sync), the following exact additive diff is proposed
for `packages/api-v1/src/organization/endpoint-ref.ts` (coordinator-merged, separate PR touching
only `packages/api-v1`):

```diff
-export const CHANNEL_ENDPOINT_PLATFORMS = ['telegram', 'discord'] as const
+export const CHANNEL_ENDPOINT_PLATFORMS = ['telegram', 'discord', 'feishu'] as const

 /** Positive unsigned decimal ID (Telegram Bot API integer user ID or Discord snowflake). */
 const POSITIVE_DECIMAL_ID_RE = /^[1-9]\d*$/
+/** App-scoped Feishu/Lark open_id (rejects oc_* chat_id, om_* message_id, on_* union_id). */
+const FEISHU_OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{8,128}$/

-  if (!platformUserId || !POSITIVE_DECIMAL_ID_RE.test(platformUserId)) return undefined
+  if (!platformUserId) return undefined
+  const validUserId =
+    platform === 'feishu'
+      ? FEISHU_OPEN_ID_RE.test(platformUserId)
+      : POSITIVE_DECIMAL_ID_RE.test(platformUserId)
+  if (!validUserId) return undefined
   return { platform, botOrAppId, platformUserId }
```

- **L5 messaging seam**: in `@conductable/messaging` (`packages/messaging/src/public/service.ts`),
  **both** `parseBindingEndpointRef` and `filterPolicyCandidatesByActiveBindings` MUST reuse the
  same canonical mapping: `telegram` and `discord` refs continue to map to
  `{ providerId: platform, accountId: platformUserId }`, while `feishu` refs map to
  ``{ providerId: 'feishu', accountId: `${parsed.botOrAppId}:${parsed.platformUserId}` }`` so both
  default routing and policy-selected delivery/failover retain `appId` through `deliver` and
  `reconcile` with zero `EndpointTransportV1` interface changes (coordinated with L5).

### A.7 Test plan, acceptance rows (`E04-feishu`, `AUTH-02`), and coordinator-only gate updates

| Layer | Suite / File | Coverage | Requirements / IDs |
| --- | --- | --- | --- |
| Contract (`test:contract`) | `tests/contracts/channel-feishu.test.ts` | Canonical `feishu:<appId>:<openId>` validation (rejecting `oc_*`, `om_*`, `on_*`); Feishu vs Lark domain selection; WebSocket + mandatory-encrypted HTTP webhook verification (startup refused / `FORBIDDEN` without `Encrypt Key` + `Verification Token`, unencrypted HTTP body rejected, `card.action.trigger` over same signed+encrypted path, SHA-256 signature, ±5 min freshness, full-window nonce replay + full-cache fail-closed rejection, Verification Token, AES-256-CBC decrypt); bot-author drop; `tenant_access_token` in-memory refresh & dispose clear; per-member `MemberReceiptV1[]` mixed `delivered` + `in_doubt` + rate-limit `retryable: true` + strict `om_*` validation; cross-account AND **same-`openId`/different-`appId` restart `deliver`/`reconcile` control**; concurrent dedupe & unresolved-cursor watermark; 4-secret redaction | `R06`, `AUTH-02` |
| E2E (`test:e2e:fake`) | `tests/e2e/authz/scenarios/channel-group-impersonation.test.ts` | Extends `P30-04` / `AUTH-02` to Feishu over real `session` + `organization` + `messaging` + `channel-feishu`: `oc_*` `chat_id` rejected at `bindEndpoint` and never authenticates; unbound user in admin group → `NOT_FOUND` + generic `'Access denied.'`; bound non-admin → `FORBIDDEN` + durable `deny` audit row; plain text `"APPROVE dec_1"` contained as untrusted text; interactive card callback bound to `operator.open_id`; per-endpoint revocation; active Feishu bindings with an explicit `EndpointRoutingPolicyV1` accepting the app-qualified `accountId` (`cli_A:ou_...`) and rejecting bare (`ou_...`) or foreign-app (`cli_B:ou_...`) candidates; primary-to-backup failover across Feishu ↔ Telegram/Discord | `R06`, `R08`, `AUTH-02`, `P30-04`; channel contribution to `R05` (`DEC-01..03`) |
| Real host (`test:host`) | `tests/host/channels/` | Pinned DSH host activation of `@conductable/channel-feishu` (`disabled: true` default in bundle); restart SQLite correlation/cursor/dedupe continuity; full `DSH_HOME` + trace canary scan covering `appSecret`, `verificationToken`, `encryptKey`, and `tenantAccessToken` | `R06`, `R08`; channel contribution to `E06` |
| Live smoke (`test:smoke:channels`) | `tests/smoke/channels.mjs` | Dedicated owner-provided Feishu/Lark test app with credentials loaded **only from the isolated test DSH profile credential store** (never env) and two real human test accounts. Passing `E04-feishu` requires affirmative evidence for all three D315 criteria: (1) **domain-routed decisions** reaching each designated human separately and settling via verified interactive card callbacks; (2) **group-impersonation refusal** (`P30-04` / `AUTH-02` in a Feishu group `oc_...`, linked with the fake-tier `P30-04` e2e evidence); and (3) **token/secret isolation** (redacted traces + scan confirming `App Secret`, `Verification Token`, `Encrypt Key`, and `tenant_access_token` never appear in DTOs, ledgers, traces, prompts, tool schemas, or `DSH_HOME` files, linked with the real-host 4-secret canary scan). Missing live credentials or any required criterion leaves `E04-feishu` `NOT_VERIFIED` (never `PASS`) | `R06`, `E04-feishu` |

**Coordinator-only gate / manifest files requiring update for Step 2**:
1. `packages/api-v1/src/organization/endpoint-ref.ts` (and `endpoint-ref.test.ts`) — exact diff in §A.6.
2. `requirements/R06.yaml` — add Feishu/Lark to `must`, add `E04-feishu` to `acceptance_tests`, and add the Feishu `oc_...` group-impersonation criterion to `AUTH-02`.
3. `tests/architecture/boundaries.test.ts` — add `'channel-feishu'` to `REQUIRED_PACKAGES` (14 → 15 per D315) and `CHANNELS`.
4. `packages/bundle/package.json` and `packages/bundle/cordis.patch.yml` — add `@conductable/channel-feishu` with `disabled: true`.
5. `tools/merge-pr/index.mjs` — add `packages/channel-feishu/` and `tests/contracts/channel-feishu.test.ts` to L7 ownership.
