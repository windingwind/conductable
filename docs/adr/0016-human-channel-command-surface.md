# ADR-0016: Human Channel Command Surface

Status: **Proposed** (additive `@conductable/api-v1` contract ahead of the v1 `1.0.0` freeze; implementation lands in W2.5).
Owner approval: **required** before freezing `@conductable/api-v1` `1.0.0` (AGENTS.md, ADR-0004).
Requirements: **R02**, **R03**, **R04**, **R05**, **R06**, **R08** (`AUTH-02`, `P30-04`).
Spec references: `spec p.12`, `spec p.18`, `spec p.19`, `spec p.26`, `spec p.27`, `spec p.28`, `spec p.29`, `spec p.30`.

## Context

Conductable's organization model is kind-agnostic (`spec p.18`): humans, agents, and services are
all `Participant`s with stable identities, endpoint bindings, scoped memberships, and capability
grants. At the channel surface today (ADR-0013), however, a non-owner human on Telegram, Discord,
or Feishu can only approve structured Decisions and send free text to one fixed recipient.

To treat humans as full participants across Telegram, Discord, and Feishu without introducing a
second authorization engine or weakening `P30-04` / `AUTH-02`, this ADR defines:
1. A shared human command grammar and interactive affordance model across all three channel platforms.
2. Per-endpoint reply correlation for outbound deliveries and independent task reports.
3. Ambiguity, confirmation, idempotency, rate-limit, non-leaking error, and audit semantics.
4. A minimal, additive `@conductable/api-v1/messaging` contract (`channel-commands.ts`) landing
   before the `@conductable/api-v1` `1.0.0` freeze.

## Decision

### 1. Authentication and single authority

- Every inbound channel command is authenticated strictly from the verified platform user ID via
  `AccessServiceV1.authenticate({ kind: 'channelIdentity', ingressId, assertion })` (ADR-0007,
  ADR-0013 §4), producing a `BoundClientV1` bound to the sending human's `AccessPrincipalV1`.
- Chat, group, channel, and guild IDs NEVER grant authority (`P30-04`, `AUTH-02`).
- Every command DTO (`ChannelCommandV1`) is strictly identity-free: no DTO may carry `caller`,
  `sender`, `from`, `actor`, `owner`, `chatId`, `groupId`, `channelId`, `guildId`, `token`,
  `secret`, or `principal`.
- Every command executes strictly by mapping to existing `@conductable/api-v1` commands on
  `context.client.organization`, `context.client.messaging`, and `context.client.coordination`.
  Those services' grant checks remain the single authority; the channel dispatcher never bypasses
  or duplicates authorization.
- Plain untrusted chat text without a structured command prefix or interactive callback NEVER
  creates/assigns tasks, alters grants, or approves Decisions (`spec p.28`, `spec p.30`).

### 2. Shared grammar, command mapping, and platform affordances

All three channel adapters (`@conductable/channel-telegram`, `@conductable/channel-discord`,
`@conductable/channel-feishu`) share one canonical slash-command grammar and expose platform-native
interactive affordances where supported (Telegram inline keyboard buttons & reply-to-message;
Discord slash commands, message components & reply-to-message; Feishu interactive cards &
reply-to-message):

| Capability | Canonical grammar | Mapped `@conductable/api-v1` call(s) on `context.client` | Authorization |
| --- | --- | --- | --- |
| **(a) Send to recipient** | `/send @<participant\|role> [--scope <scopeId>] <message>` | `organization.query('participants', ...)` → `messaging.command('send', SendRequestV1)` | Sending human's `messaging.send` grant in resolved scope |
| **(b) Reply into thread or report** | Native platform reply-to-message on an outbound delivery or report, or `/reply <deliveryId\|reportId> <message>` | Per-endpoint correlation lookup (`ChannelReplyCorrelationRefV1`) → `messaging.command('reply', ReplyRequestV1)` (or `messaging.command('send', ...)` linked to `taskId`/`correlationId` for report-only notifications) | Verified `correlation.endpointRef === context.endpointRef` + sending human's `messaging.send` grant on the target scope (`packages/messaging/src/public/service.ts`) |
| **(c) Create task** | `/task create [--scope <scopeId>] [--mode exclusive\|collaborative] [--assign @<participant\|role>] <title> -- <goal>` | `coordination.command('createTask', CreateTaskInputV1)` (+ optional `coordination.command('delegate', DelegateTaskInputV1)` with `:delegate` `RequestId` suffix) | Sending human's `coordination.task.create` (+ `coordination.task.delegate` if assigning) grant |
| **(c) Assign task** | `/task assign <taskId> @<participant\|role> [--expires <iso8601>] [--caps <c1,c2>]` | `coordination.command('delegate', DelegateTaskInputV1)` | Sending human's `coordination.task.delegate` grant (and bounded by delegator authority for cross-team grants) |
| **(d) Grant capability** | `/grant @<participant\|role> <capability> --scope <scopeId> [--resource <ref>] [--effect allow\|deny] [--expires <iso8601>]` | `organization.command('commit', { changes: [{ kind: 'grantCapability', ... }] })` | Sending human's admin grant (`organization.commit` / grant authority in explicit `scopeId`; no implicit wildcard scope) |
| **(d) Revoke grant or binding** | `/revoke grant <grantId>` or `/revoke binding <bindingId>` | `organization.command('revoke', RevokeInputV1)` | Sending human's admin grant (`organization.revoke`) |
| **Confirm** | Inline button (`confirm:<token>`) or `/confirm <token>` | Validates and consumes the single-use hashed token bound to `(endpointRef, commandDigest)`, then executes the staged domain command | Same `endpointRef` + live `BoundClientV1` re-authorized at confirmation time |
| **Cancel** | Inline button (`cancel:<token>`) or `/cancel <token>` | Invalidates/consumes the staged confirmation token bound to `endpointRef` without executing any domain command (any subsequent `/confirm <token>` is rejected) | Same `endpointRef` + live `BoundClientV1` |

Note on active conductor stage override: a human overriding an active conductor stage on a pending
Decision uses the existing structured Decision approval callback (`coordination.command('respondDecision')`
with revision CAS, preserving `DecisionId`, recording override audit, and superseding the conductor
stage), never plain chat text.

### 3. Per-endpoint reply correlation (`ChannelReplyCorrelationRefV1`)

- **Lookup key, NOT trusted facts**: `ChannelReplyCorrelationRefV1` is a lookup key, never an
  authoritative fact source.
- When a channel adapter delivers an outbound message (`DeliveryId`, `MessageId`, `CorrelationId`,
  `ScopeId`, optional `TaskId`) or an independent task report (`ReportId`, `TaskId`, `ScopeId`,
  optional `DeliveryId`/`MessageId`/`CorrelationId`) to a human's bound `EndpointRef`, the adapter
  records `(endpointRef, externalMessageId) -> ChannelReplyCorrelationRefV1` in its profile-scoped
  SQLite store (`ADR-0005`, ADR-0013 §3).
- When the human replies to that platform message (or runs `/reply <id>`), the dispatcher MUST:
  1. Validate `correlation.endpointRef === context.endpointRef` (failing closed with `FORBIDDEN` on
     mismatch), preventing cross-user or cross-endpoint thread/report hijacking.
  2. Re-resolve the delivery (`deliveryId`) or report (`reportId`) server-side through the
     authenticated human's `context.client`, confirming the delivery or report was actually
     delivered to this human.
  3. Take authoritative `scopeId`, `taskId`, `messageId`, and `correlationId` strictly from the
     server-side stored record — never trusting `scopeId` or `taskId` carried on the ref.

### 4. Ambiguity, confirmation, and idempotency

- **Scoped selector resolution & ambiguity (no oracle, never guess)**:
  - Free-text `@participant` and `@role` selectors MUST resolve ONLY within participants and scopes
    visible to the sending human's `context.client.organization`.
  - If `@role` or `@participant` resolves to >1 visible candidate in the target scope, or if
    `--scope` is omitted and the caller belongs to >1 scope, the dispatcher MUST NOT guess or
    fan-out silently. It returns `ChannelCommandOutcomeV1` `{ kind: 'confirmationRequired', confirmationToken, expiresAt, prompt, options }` with bounded candidate buttons/options.
  - If `@role` or `@participant` resolves to 0 visible candidates — whether the target does not
    exist or exists outside the human's authorized scope — the dispatcher MUST return the exact
    same generic refusal (`"Command not permitted or target unavailable."`) so selectors never act
    as a cross-scope existence oracle.
- **High-impact confirmation**:
  - `grant` and `revoke` MUST require explicit confirmation (inline button or `/confirm <token>`)
    when `confirmationToken` is absent.
  - Confirmation tokens are opaque, **single-use**, **short-TTL** (default 5 minutes), **bound to
    `(endpointRef, commandDigest)`**, and **stored hashed** (e.g. SHA-256 hex, never plaintext) in
    SQLite. Confirming re-authorizes the live `BoundClientV1` so a revoked endpoint or revoked
    grant cannot execute a previously staged confirmation.
- **Idempotency (`eventId -> RequestId`)**:
  - `deriveChannelCommandRequestId(platform, endpointRef, eventId, suffix?)` maps every verified
    platform event (`update_id` / `callback_query.id` / `interaction.id` / `message.id` / `event_id`)
    to a deterministic, collision-free `RequestId`
    (`chcmd_v1:<platform>:<botOrAppId>:<platformUserId>:<eventId>[:<suffix>]`). The `:` delimiter
    is reserved and rejected in `eventId` and `suffix` (adapters whose platform event IDs contain
    `:` or exceed 128 chars pre-hash `eventId` with SHA-256 hex before calling the helper) so
    distinct `(eventId, suffix)` pairs can never collide.
  - Webhook retries, gateway reconnects, and host restarts replay idempotently through the domain
    services' transactional command ledgers (`ADR-0007 §7`) without duplicate messages, tasks,
    grants, or revocations.
  - Multi-step `createTask` + `assignee` uses distinct deterministic suffixes (`create` / `delegate`)
    so a retry after `createTask` succeeds replays `createTask` idempotently and completes `delegate`.

### 5. Non-leaking errors, rate limits, and audit

- **Errors with no information leak**:
  - At the external channel surface, `NOT_FOUND`, `FORBIDDEN`, and cross-scope selector misses map
    to a generic refusal (`"Command not permitted or target unavailable."`) so external callers
    cannot probe whether a participant, role, scope, task, grant, or binding exists outside their
    authority.
  - Confirmation prompts include only candidates already authorized for the caller's own bound
    organization view and never echo tokens, secrets, or raw internal error stacks.
- **Rate limits**:
  - Adapters enforce per-bound-`EndpointRef` token-bucket limits (with a stricter bucket for
    `grant`, `revoke`, and confirmation-token minting) on top of ADR-0013 §4 per-IP/webhook limits,
    returning `RATE_LIMITED` before invoking domain services.
- **Audit**:
  - Every dispatch records a secret-free audit event (actor `ParticipantId`, `endpointRef`,
    `bindingEpoch`, `platform`, `eventId`, `requestId`, `command.kind`, `scopeId`, outcome
    `'executed' | 'confirmationRequired' | 'denied' | 'error'`, and resulting domain IDs) alongside
    the domain services' own authorization audit rows.

### 6. Minimal additive `@conductable/api-v1` contract

Added under `@conductable/api-v1/messaging` (`packages/api-v1/src/messaging/channel-commands.ts`,
re-exported from `packages/api-v1/src/messaging/index.ts`; zero new subpaths, zero breaking changes,
browser-safe):
- Types: `ChannelRecipientSelectorV1`, `ChannelReplyCorrelationRefV1`, `ChannelCommandV1`,
  `ChannelCommandDispatchContextV1`, `ChannelCommandConfirmationOptionV1`, `ChannelCommandOutcomeV1`,
  `ChannelCommandDispatcherV1` (reusing `ChannelEndpointPlatform` from `@conductable/api-v1/organization`
  and `ReportId` / `AssignmentId` / `TaskMode` from `@conductable/api-v1/coordination`).
- Pure runtime validators & helper: `validateChannelReplyCorrelationRefV1`,
  `validateChannelCommandV1`, `deriveChannelCommandRequestId`.

## Implicit assumptions and trade-offs

Recorded in `docs/assumptions/L1.md` (`A-L1-17`–`A-L1-19`):
1. **`BoundClientV1` as the dispatcher principal handle (`A-L1-17`)**: `AccessPrincipalV1` remains
   encapsulated inside `AccessServiceV1` / `BoundViewProviderV1` (ADR-0007); channel adapters pass
   the authenticated human's `BoundClientV1` plus verified canonical `EndpointRef` on
   `ChannelCommandDispatchContextV1` rather than exposing raw `AccessPrincipalV1` outside trusted
   view providers.
2. **Scoped role resolution (`A-L1-18`)**: `@role` selector resolution uses existing organization
   participant/relation metadata within the caller's visible scope(s); if W2.5 requires dedicated
   first-class role entities beyond participant metadata/relations, that stays an additive
   organization query rather than a channel-layer shortcut.
3. **Browser-safe deterministic `RequestId` (`A-L1-19`)**: `deriveChannelCommandRequestId` builds
   a canonical collision-free string (`chcmd_v1:<platform>:<botOrAppId>:<userId>:<eventId>[:<suffix>]`)
   without `node:crypto`, reserving `:` as the segment delimiter and rejecting `:` in `eventId` and
   `suffix` to preserve `@conductable/api-v1`'s browser-safe zero-Node-dependency boundary;
   adapters whose platform event IDs contain `:` or exceed 128 chars or contain arbitrary bytes
   pre-hash `eventId` (e.g. SHA-256 hex) before calling the helper.

## Alternatives considered

1. **Add a new `@conductable/api-v1/channels` subpath**: Rejected for pre-freeze minimalism;
   channel transports, endpoint addresses, and routing policies already live in
   `@conductable/api-v1/messaging`, so keeping `channel-commands.ts` there avoids expanding the
   package export surface while staying 100% additive.
2. **Pass `AccessPrincipalV1` directly from channel adapters**: Rejected — violates ADR-0007's
   encapsulation boundary where `AccessPrincipalV1` is only handed to `BoundViewProviderV1.open`.
3. **Allow silent fan-out on ambiguous `@role` or implicit scope on `/grant`**: Rejected — risks
   unintended message blasts and privilege escalation across scopes.

## Consequences

- `@conductable/api-v1` freezes at `1.0.0` with the full G1 human command contract in place; W2.5
  implementation lanes (`channel-telegram`, `channel-discord`, `channel-feishu`, plus shared
  parser/dispatcher wiring) build against these frozen types with zero breaking API changes.
- All three channel platforms share identical authorization, confirmation, idempotency, and
  non-leaking error semantics.

## Test plan

- **This PR (contract + unit)**: `packages/api-v1/src/messaging/channel-commands.test.ts` verifies
  all 6 command DTO variants, forbidden identity/container/secret key rejection, per-endpoint
  `ChannelReplyCorrelationRefV1` `FORBIDDEN` enforcement, explicit `scopeId` on `grant`, ISO
  timestamp validation, deterministic `RequestId` derivation, and platform/endpoint mismatch
  rejection; `tests/architecture/boundaries.test.ts` verifies browser-safety and zero new deps.
- **W2.5 implementation lanes**:
  - `test:contract`: grammar parser parity across Telegram, Discord, and Feishu; confirmation token
    single-use/TTL/endpoint binding; rate-limit enforcement.
  - `test:e2e:fake`: non-owner human sending via `@role`/`@participant`, replying to delivery and
    report refs, creating/assigning tasks, admin `grant`/`revoke` with confirmation,
    `cancel:<token>` followed by `/confirm <token>` negative control (zero domain commands
    executed), cross-endpoint reply hijack refused `FORBIDDEN`, unauthorized `grant`/`revoke`
    denied with audit row and zero existence leak, and event-retry idempotency.
  - `test:host` / `test:smoke:channels`: real-host restart persistence of correlation/confirmation
    tables and live DM human command round-trip across Telegram, Discord, and Feishu.
