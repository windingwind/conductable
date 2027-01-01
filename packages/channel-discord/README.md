# @conductable/channel-discord

Independent DSH (Cordis) plugin implementing Discord human-channel ingress and outbound delivery
per **ADR-0013** (R06, `AUTH-02`, `P30-04`). Disabled by default in `@conductable/bundle`.

## Capabilities

- **Canonical identity (`EndpointRef`)**: `discord:<appId>:<verifiedUserId>` via
  `buildDiscordEndpointRef` / `parseDiscordEndpointRef`. Snowflake validation checks syntax only
  (rejecting guild/channel-prefixed strings); user identity is established by extracting the
  verified Discord event field (`author.id`, `member.user.id`, or `user.id`).
- **Host-bound ingress (`IngressVerifierV1`)**: single-use, TTL-bounded, memory-only
  `channelIdentity` assertions registered on `conductableAccessV1`. Verifies Discord Ed25519
  interaction webhook signatures (`verifyDiscordSignature`), rejects bot-authored messages, and
  conceals `NOT_FOUND` vs `FORBIDDEN` behind a generic external refusal notice.
- **Outbound delivery (`EndpointTransportV1`, id `'discord'`)**: per-member `MemberReceiptV1[]`
  settlement (`delivered`, `in_doubt`, `failed`) and single-member `reconcile(deliveryId, address)`
  backed by a profile-scoped SQLite correlation/dedupe/cursor store (`ADR-0005`).
- **Secret isolation**: callers must source bot tokens only from DSH credential/secret storage or
  isolated process env (never committed config); the adapter scrubs configured tokens from all
  errors, receipts, and SQLite records.
- **Untrusted text containment**: plain chat messages dispatch only as untrusted text via
  `BoundClientV1.messaging.command('send', ...)`; structured component interactions route to
  `onDecisionCallback` (or fail closed with `UNAVAILABLE` when coordination is absent).
