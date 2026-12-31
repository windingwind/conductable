# @conductable/messaging

Profile-scoped SQLite implementation of `MessagingServiceV1` (`conductableMessagingV1`).

## Purpose
Provides authenticated direct messaging with host-bound sender identity, transactional
message + delivery + outbox commits with `requestId` dedupe, explicit-ack `processed` transitions,
lease-based outbox delivery with retries/dead-letter and `IN_DOUBT` reconciliation, per-delivery
endpoint deduplication, and wakeup controls (batching, cooldown, priority, hop limit, budget,
running-target queueing). Works standalone without `@conductable/coordination` or `@conductable/conductor`.

## Public surface
- Cordis plugin: `name = 'conductable-messaging'`, `apply(ctx, config)` providing `conductableMessagingV1`.
- Contract: `@conductable/api-v1/messaging` (`MessagingServiceV1`, `EndpointProviderV1`, `WakeupPolicyV1`).

## Configuration
- `dbPath?: string`: explicit SQLite path override (e.g. `:memory:` in tests). When omitted,
  resolves `$DSH_HOME/data/profiles/<profileName>/conductable-messaging/messaging.sqlite` via host
  `profileContext` + `dshPath` and fails closed if profile scope is unavailable (ADR-0005).
- `journalMode?: 'WAL' | 'DELETE' | 'TRUNCATE' | 'PERSIST'` (default `'WAL'`).
- `standaloneOwnerId?: string`: owner participant ID permitted when `conductableOrganizationV1` is
  absent (fail-closed owner-only policy, default `'owner'`).

## Limits
- Rejects any payload-supplied `from` field; sender identity must come from host-bound ingress.
- `IN_DOUBT` deliveries are never blindly retried; they require `EndpointProviderV1.reconcile`.
