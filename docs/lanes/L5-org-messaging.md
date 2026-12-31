# L5 — Public API v1 (organization, messaging) + `@conductable/organization` + `@conductable/messaging`

Work package W3 (agent-tools is wave 2) + probe P0-D(storage) · Requirements R02, R03, R08 ·
Spec pp.17–19, 26, 29–32.

## Owns
`packages/api-v1/src/organization/**`, `packages/api-v1/src/messaging/**`, `packages/organization/**`,
`packages/messaging/**`, `tests/contracts/{organization,messaging}*.test.ts`,
`tests/security/{org,messaging}*`, `tests/integration/storage/**`, `docs/adr/0005-storage.md`,
`docs/blockers/L5-*.md`. Request `packages/api-v1/package.json` export changes via coordinator (L1 owns
the file; subpaths already exist).

## P0-D storage first → decide ADR-0005
Probe DSH `ctx.storage` / `storageDomain` (SQLite) at the pinned host: same-domain transaction,
unique constraint, CAS, atomic business row + outbox; injected exception rolls back all; concurrent
CAS/unique conflicts; restart durability. Use L4's integration harness. Accept native storage if it
meets the semantics; else profile-local SQLite owned per package. Write the ADR with evidence and send
it to the coordinator before building repositories on it.

## Must define (api-v1)
- organization: Participant (id, kind agent|human|service, name, rev), Unit/Scope (parentUnitId?,
  workspaceRef?), EndpointBinding (participantId, endpointRef, primary?, epoch, status), Relation
  (from, kind, to, scopeId, rev; kinds memberOf/manages/reports-route/grant), Grant (principal →
  capability → resource scope, expiry), typed change set + expectedRevision for `commit`,
  `explainAuthority` result; `OrganizationServiceV1`; policy registration.
- messaging: Message (spec p.26 fields), delivery states accepted/delivered/processed/IN_DOUBT,
  `MessagingServiceV1` (inbox, deliveryStatus, send, reply, ack), `EndpointProviderV1`
  (spec p.29), wakeup policy registration.

## Must implement
- organization: cycle rejection per scope; one primary manager per scope; cross-group membership;
  binding epochs (session replacement keeps participant, old binding rejected); default-deny
  authorization with explicit deny precedence; temporary grants expire; deterministic resolution order
  (spec p.19); audit records; default personal organization created on first start.
- messaging: caller identity from host-bound execution binding (never payload); transactional
  message + delivery + outbox, requestId dedupe; delivery worker with claim lease, retry, dead-letter;
  `processed` only on explicit ack; IN_DOUBT reconcile; wakeup batching/cooldown/priority/hop limit/
  per-participant budget; running targets queue by default; endpoint registration & dedupe per
  delivery. Messaging works without coordination or conductor installed.
- Generated N-level tree tests (≥4 depth) and the spec p.30 attack cases for these domains.

## Done when
ORG-01..03, AUTH-01..03 (org part) and MSG-01/02 deterministic parts pass; ADR-0005 decided with
evidence; storage-backed repositories with transaction/outbox tests; restart durability integration
test on the real host.

## Do not
Depend on session/providers/coordination packages; derive authority from runtime lineage; let text
content change grants; build an IAM engine or workflow DSL.
