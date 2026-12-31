# L1 — Public API v1 (common, session) + `@conductable/session`

Work package W1 · Requirements R01, R07, R08 · Spec pp.14–17, 20, 24–25, 32.

Process and quality: [lane rules](README.md) (naming, PR flow, completion line) and
[`docs/CODE_STYLE.md`](../CODE_STYLE.md) apply in full.

## Scope
Define the session contract that the three provider lanes implement, and the session service that owns
the runtime registry, lifecycle projection, durable command ledger and native request tracking.

## Owns
- `packages/api-v1/src/common/**`, `packages/api-v1/src/session/**`, `packages/api-v1/src/index.ts`,
  `packages/api-v1/package.json` (exports only for these subpaths)
- `packages/session/**`
- `tests/contracts/provider/**` (shared provider contract suite + fake provider used only by it),
  `tests/contracts/session*.test.ts`

## Must define (api-v1)
- `common`: keep error codes; add id/branding helpers, `Page<T>` + cursor, `CommandReceiptV1`
  (`accepted | rejected | in-doubt`, requestId, error?), revision/expected-revision primitives,
  JSON schema helpers if used for strict request validation. Only what ≥2 services reuse.
- `session`: `SessionRef` (providerInstanceId + nativeId, opaque canonical id), `ExecutionRef`,
  `WorkspaceRef`, `SessionObservation` (lifecycle cold/live/archived/unknown; ownership
  managed/adopted/observed; activity idle/running/unknown; connectivity; observedAt, source,
  confidence, generation), `PendingRequest` (native id, kind approval/question/blocked, action
  digest, generation, expiry), `CapabilitySet` (supported/available/authorized), `RuntimeEvent`
  (generation + sequence), `RuntimeProviderV1` SPI (describe, discover, snapshot, capabilities,
  create, execute(resume/send/steer/interrupt/detach/resolveRequest), subscribe),
  `ProviderRegistrationV1` (id, apiRange, capabilities, implementation), `SessionServiceV1`
  (query/command/register/subscribe per spec p.16 and inventory p.17).

## Must implement (session)
- Plugin providing `conductableSessionV1`; provider registration validates apiRange/capabilities/namespace,
  rejects duplicate keys, returns disposer; disposed generation's callbacks are ignored.
- Command ledger: every command carries requestId; idempotent on (requestId, caller, operation);
  `accepted ≠ done`; unknown outcome → `IN_DOUBT`, reconcile via snapshot, never re-send.
- State reducer: replayable, drops duplicate / out-of-order / stale-generation events; reconnect →
  snapshot reconcile; gap → resync.
- Provider reload: fence generation, keep ledger, re-register, reconcile, then resume deliveries.
- Ownership rules (spec p.24); unloading a provider never deletes sessions or stops non-owned ones.
- Standalone install uses an explicit owner-only policy; when an organization authority adapter is
  installed, use it; if it disappears, deny non-owner operations (never fall back to permissive).
- Persistence: implement behind a package-private repository; production backend follows ADR-0005
  (L5). Until then only test adapters exist and persistence/recovery gates stay NOT_VERIFIED.

## Milestones
- **M1 (first, unblocks L2–L4):** session contract draft + `runProviderContractSuite` + fake provider
  passing it. Merge early; announce to coordinator.
- M2: session service with registry, ledger, reducer, request tracking; unit + contract tests.
- M3: real-host integration with at least one real provider from L2–L4 (link install, isolated home).

## Done when
`tests/contracts/provider/**` and `session*` contract tests pass; unit tests cover reducer
(duplicate/out-of-order/stale), ledger idempotency and IN_DOUBT, registration negative cases;
`.d.ts` reviewed by Codex; no `@conductable/*` import other than api-v1; no host types leak into DTOs.

## Do not
Import providers; put protocol branches into session; expose live handles/secrets in DTOs; create a
dispatcher/base-class framework; edit organization/messaging subpaths.
