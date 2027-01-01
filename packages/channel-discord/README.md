# @conductable/channel-discord

Independent DSH (Cordis) plugin implementing Discord human-channel ingress and outbound delivery
per **ADR-0013** (R06, `AUTH-02`, `P30-04`). Disabled by default in `@conductable/bundle`.

## Capabilities

- **Canonical identity (`EndpointRef`)**: `discord:<appId>:<verifiedUserId>` via
  `buildDiscordEndpointRef` / `parseDiscordEndpointRef`. Requires numeric snowflake IDs and rejects
  guild/channel-prefixed strings so guild/channel IDs can never authenticate a participant.
- **Host-bound ingress (`IngressVerifierV1`)**: single-use, TTL-bounded, memory-only
  `channelIdentity` assertions registered on `conductableAccessV1`. Verifies Discord Ed25519
  interaction webhook signatures (`verifyDiscordSignature`), rejects bot-authored messages, and
  conceals `NOT_FOUND` vs `FORBIDDEN` behind a generic external refusal notice.
- **Outbound delivery (`EndpointTransportV1`, id `'discord'`)**: per-member `MemberReceiptV1[]`
  settlement (`delivered`, `in_doubt`, `failed`) and single-member `reconcile(deliveryId, address)`
  backed by a profile-scoped SQLite correlation/dedupe/cursor store (`ADR-0005`).
- **Secret isolation**: bot tokens are supplied only from DSH credential/secret storage or isolated
  env and scrubbed from all errors, receipts, and SQLite records.
- **Untrusted text containment**: plain chat messages dispatch only as untrusted text via
  `BoundClientV1.messaging.command('send', ...)`; structured component interactions route to
  `onDecisionCallback` (or fail closed with `UNAVAILABLE` when coordination is absent).
