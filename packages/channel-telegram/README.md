# @conductable/channel-telegram

Independent DSH (Cordis) plugin implementing Telegram human-channel ingress and outbound delivery
per **ADR-0013** (R06, `AUTH-02`, `P30-04`). Disabled by default in `@conductable/bundle`.

## Capabilities

- **Canonical identity (`EndpointRef`)**: `telegram:<botId>:<verifiedUserId>` via
  `buildTelegramEndpointRef` / `parseTelegramEndpointRef`. Rejects negative chat/supergroup IDs
  and group-prefixed strings so chat/group IDs can never authenticate a participant.
- **Host-bound ingress (`IngressVerifierV1`)**: single-use, TTL-bounded, memory-only
  `channelIdentity` assertions registered on `conductableAccessV1`. Rejects bot-authored messages
  and invalid webhook secret tokens; conceals `NOT_FOUND` vs `FORBIDDEN` behind a generic external
  refusal notice.
- **Outbound delivery (`EndpointTransportV1`, id `'telegram'`)**: per-member `MemberReceiptV1[]`
  settlement (`delivered`, `in_doubt`, `failed`) and single-member `reconcile(deliveryId, address)`
  backed by a profile-scoped SQLite correlation/dedupe/cursor store (`ADR-0005`).
- **Secret isolation**: callers must source bot tokens and webhook secrets only from DSH
  credential/secret storage or isolated process env (never committed config); the adapter scrubs
  configured secrets from all errors, receipts, and SQLite records.
- **Untrusted text containment**: plain chat messages dispatch only as untrusted text via
  `BoundClientV1.messaging.command('send', ...)`; structured interactive `callback_query` payloads
  route to `onDecisionCallback` (or fail closed with `UNAVAILABLE` when coordination is absent).
