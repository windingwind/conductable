# Triage: independent audit 2026-12-31

Source: audit report `AUDIT-20261231.md` and owner directive `2026-12-31-M2-audit-response.md` (both
outside the repo under `/Volumes/xyw/deepseek-harness/`). Priorities are the owner's (directive §2):
**P0** blocks dependent work, **P1** must be fixed before the M2 joint gates, **P2** quality, in
parallel. All findings are accepted. The audit read #11 and #14 before they merged; their fixes land in
the contract pass. Lanes check each item at the current head and fix it or show the covering test.
Delivery per finding (directive §11): status, commit, regression test id, command, environment
versions, log. Audit repro scripts are preserved at `/Volumes/xyw/deepseek-harness/audit/repro/` and
become repository tests.

| # | Finding (short) | Decision | Owner | P |
| --- | --- | --- | --- | --- |
| B1 | `bindEndpoint` holder can bind itself as owner | Authority over target participant and endpoint; one active binding per execution endpoint (ADR-0007 §6) | L5 | P0 |
| B2 | Caller-asserted identity; fixed owner credential; default owner view | Bound clients from trusted ingress (ADR-0007 §1–5) | coord contract, L5, L1 | P0 |
| M8 | Org commits checked at root scope; no delegation | Authorize every affected resource and scope; bounded delegation (ADR-0007 §6) | L5 | P0 |
| M9 | No per-session tool binding in the contract | Session tool binding contract (ADR-0006, directive §5) | coord contract, L1, L2–L4, L5 | P0 |
| M18 | v1 inconsistent across domains | ADR-0007 §10, no version change; messaging inbound subscription included | coord contract, L5, L1 | P0 |
| m8 | `Buffer` in api-v1 | `TextEncoder`; browser consumer test | L1 | P0 |
| M1 | Same requestId returns a different result | Ledger order ADR-0007 §7 | L1 | P0 |
| M2 | Crash during dispatch executes twice | Durable reservation before dispatch; unknown → IN_DOUBT | L1 | P0 |
| M3 | Provider events not checked against registrant | Source bound to the registration handle; instance, generation, session and command ownership checked | L1 | P0 |
| M4 | Reload reconciliation off spec p.24 | Re-register → reconcile → resume delivery; cursor/sequence so stale snapshots never win; missing sessions marked unavailable, not deleted; pending approvals restored or expired with events | L1 | P0 |
| M15 | Ownership only in memory; per-provider ledgers | Ledger only in session; persist managed/adopted ownership and native ids; drop provider ledger requirement from the shared suite | L1, L2–L4 | P0 |
| m5 | Idempotency outside the transaction | Inside `BEGIN IMMEDIATE`; different payload → CONFLICT | L5 | P0 |
| M5 | IN_DOUBT never reconciled; batch members unsettled | Production reconcile path; per-member correlation and settlement | L5 | P0 |
| M6 | Missing endpoint provider counted as delivered | Wait or report unavailable; confirmed durable-inbox delivery needs no provider | L5 | P0 |
| M7 | `hopCount` supplied by sender | Host-derived hops and budgets (ADR-0007 §8); two-agent loop is an acceptance case | L5 | P0 |
| m2 | Approval digests differ; DSH omits arguments | Digest covers action and key arguments, bound to request, session, generation, expiry; one binding semantic across providers | L2–L4 | P0 |
| m6 | Claude inherits host credentials; global `CLAUDE_CONFIG_DIR` | Child env allowlist; no process-wide override across awaits | L3 | P0 |
| M10 | Codex listener exception, no timeout/back-pressure | Isolate listeners, timeouts, back-pressure | L2 | P1 |
| M11 | Codex init race, raw errors | Single init barrier, cleanup and reconnect, error mapping | L2 | P1 |
| M12 | Claude adopt/detach hangs; double settle | Reconcile running state; exactly one settlement per send | L3 | P1 |
| M13 | Claude accepted before persisted | Persist a logical reservation with explicit pending state until the native id exists | L3 | P1 |
| M14 | DSH adopt of registered agent; `whenIdle` as success | Legal adopt path, handle ownership, error mapping; no success inferred from `whenIdle` | L4 | P1 |
| M16 | Smoke/P0-E overclaims | Interrupt, resume, approval, real process restart, non-trivial recall for all three; scripted model labelled; missing credentials → NOT_VERIFIED | L2–L4 | P1 |
| M17 | CI skips deterministic integration; probes mixed in | Test layers L1–L4 (directive §9): `tests/integration` L1, `tests/host` L2, `tests/probes` L3 (#23) | coord | P1 |
| m7 | Tests rewrite traces; flaky shutdown | Write to `artifacts/`, promote explicitly; fix the race, no reruns | L4 | P1 |
| M19, m9 | Requirements unconfirmed; stale status docs | Reconcile R01–R08 with spec v0.4, update real status, submit to the owner (D299); never self-approve | coord | P1 |
| m1 | Throwing subscriber blocks others | Isolate subscribers | L1 | P1 |
| m3 | Boundary test misses import forms | Cover dynamic import, `createRequire`, aliases | coord | P1 |
| m4 | Raw SQLite errors; no pre-migration backup | Structured error mapping; backup and verified restore before migration | L5 | P1 |
| m10 | CI audit can be disabled by the same PR | Needs repository protection or an independent trusted gate (open question to owner) | coord | P1 |
| m11 | Long functions; duplicated SQLite helpers | By readability and real reuse; no mechanical splitting; no boundary-breaking dedupe | all | P2 |

Order (directive §10): ADR-0006/0007 → coordinator api-v1 contract baseline → parallel implementation on
that baseline → M2 Integration Candidate with joint gates → independent review → wave 2.
