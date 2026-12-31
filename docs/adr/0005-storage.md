# ADR-0005: Durable storage backend

Status: Proposed — decision blocked on probe P0-D (owner: lane L5, see `docs/lanes/L5-org-messaging.md`).

## Context
Spec p.32: prefer DSH native storage (`ctx.storage` / `storageDomain`, SQLite backend) **if** it
provides same-domain transactions, unique constraints, CAS and atomic outbox writes. Otherwise use a
profile-local SQLite owned by conductable. Upstream packages to evaluate at the pinned revision:
`@deepseek-ai/dsh-storage`, `dsh-storage-domain`, `dsh-storage-sqlite`
(`upstream/deepseek-harness/packages/storage/`, `docs/persistence-catalog.md`).

## Decision
Pending. P0-D must produce: a real program against the pinned host writing a business row + outbox row
in one transaction, injected failure rolls back both, concurrent CAS/unique-key conflict, restart
durability; redacted trace in `fixtures/traces/storage/0.4.1-alpha.1/p0-d-storage.jsonl`.

## Constraints regardless of outcome
Per-package schema + migrations; no cross-package table access; data survives plugin uninstall;
backup/restore and migration rollback are testable (R08, E07). No Redis/Kafka/daemon/workflow DB.
