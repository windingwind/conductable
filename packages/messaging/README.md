# @conductable/messaging

Profile-scoped SQLite implementation of `MessagingRegistryV1` (`conductableMessagingV1`) and
`BoundClientV1.messaging` (`@conductable/api-v1/messaging`).

## Purpose
Provides authenticated direct messaging with host-bound sender identity (stamped from the
authenticated `AccessPrincipalV1`), host-derived hop count and causation from the active turn's
triggering delivery, transactional message + delivery + outbox commits with namespace-keyed
`requestId` dedupe, explicit-ack `processed` transitions, scoped inbox subscriptions, lease-based
outbox delivery with atomic per-member batch settlement, retries/dead-letter, `IN_DOUBT`
reconciliation with post-commit cleanup hooks, pre-migration verified `0o600` `VACUUM INTO`
backups with transactional rollback, and wakeup controls (batching, cooldown, priority, hop limit,
per-participant budget, running-target queueing). Works standalone without
`@conductable/coordination` or `@conductable/conductor`.

## Public surface
- Cordis plugin: `name = 'conductable-messaging'`, `apply(ctx, config)` providing
  `conductableMessagingV1` and registering the `messaging` bound view on `conductableAccessV1`.
- Contract: `@conductable/api-v1/messaging` (`MessagingRegistryV1`, `MessagingClientV1`,
  `EndpointTransportV1`, `WakeupPolicyV1`).

## Configuration
- `dbPath?: string`: explicit SQLite path override (e.g. `:memory:` in tests). When omitted,
  resolves `$DSH_HOME/data/profiles/<profileName>/conductable-messaging/messaging.sqlite` via host
  `profileContext` + `dshPath` and fails closed if profile scope is unavailable (ADR-0005).
- `journalMode?: 'WAL' | 'DELETE' | 'TRUNCATE' | 'PERSIST'` (default `'WAL'`).
- `standaloneOwnerId?: string`: owner participant ID permitted when `conductableOrganizationV1` is
  absent (fail-closed owner-only policy, default `'owner'`).

## Limits (M2)
- Rejects any payload-supplied `from`, `hopCount`, or `causationId`; all three are host-derived.
- `IN_DOUBT` deliveries are never blindly retried; they reconcile per member via `EndpointTransportV1.reconcile`.
- Pre-migration `*.bak` files are retained without automatic pruning (`T-L5-03`).
