# Triage: independent audit 2026-12-31

Source: `/Volumes/xyw/deepseek-harness/audit/AUDIT-20261231.md` (read-only, outside the repo). The audit
read #11 and #14 before they merged; lanes check each finding at the current head and either fix it or
reply "already fixed at <sha>" with the covering test. Rules: same as reviews (proportional, simplest
fix, no infrastructure beyond what the design needs).

Phases: **A** before any wave-2 lane starts · **B** current M2 fix rounds · **C** after A, before W6.

| # | Finding (short) | Decision | Owner | Phase |
| --- | --- | --- | --- | --- |
| B1 | `bindEndpoint` holder can bind itself as owner | Accept: authority over the target participant plus host-verified endpoint association; one active binding per execution endpoint (ADR-0007 §5) | L5 | A |
| B2 | Caller-asserted identity; constant owner triple; default owner view in session | Accept: ADR-0007 (opaque principals minted at ingress), owner approval required | coord (ADR), L5, L1 | A |
| M1 | Session retry with same requestId returns a different result | Accept: replay after the caller is authenticated and matched, before mutable execution checks (ADR-0007 §6) | L1 (#15) | B |
| M2 | Crash during dispatch executes a command twice | Accept: durable reservation before dispatch, reserved → IN_DOUBT on restart; lands with ledger persistence | L1 (M3) | C |
| M3 | Provider events not checked against their registrant | Accept: check `providerInstanceId` and command ownership | L1 (#15) | B |
| M4 | Reload reconciliation off spec p.24 | Accept: remaining cases (stale snapshot, vanished sessions, accepted → IN_DOUBT, expired request events) | L1 (#15) | B |
| M5 | IN_DOUBT never reconciled in production; batch members never settle | Accept: worker drives `reconcileInDoubt`; settle every batch member | L5 | A |
| M6 | Missing endpoint provider counted as delivered | Accept: a delivery that needs a missing transport stays pending; a confirmed durable-inbox delivery needs none | L5 | A |
| M7 | `hopCount` supplied by sender | Accept: host derives hops; wake-driven turns carry the triggering delivery context into every send (ADR-0007 §7); the two-agent `send` loop is the acceptance case | L5 (+ agent-tools) | A |
| M8 | Org commits always checked at root scope; no delegation | Accept: ADR-0007 §5 (replaces the M2 owner-only simplification) | L5 | A |
| M9 | No per-session tool injection in the session contract | Accept: ADR-0006 (#20) | L1, L2, L3 | A |
| M10 | Codex listener exception crashes host; no request timeout | Accept: isolate listeners, request timeout, honour back-pressure | L2 (#12) | B |
| M11 | Codex init race; raw RPC errors leak | Accept: initialize before use, map errors to v1 codes | L2 (#12) | B |
| M12 | Claude adopted/detached sessions hang; double settle on create | Accept: verify at head (part fixed in #14); fix the rest | L3 | B |
| M13 | Claude returns accepted before the session is persisted | Accept: no accepted receipt before the SDK session exists; else IN_DOUBT | L3 | B |
| M14 | DSH adopting a running session fails; settlement hard-coded to completed | Accept | L4 (#18) | B |
| M15 | Ownership only in memory; providers each keep an idempotency ledger | Accept: ledger only in session (drop provider idempotency from the shared suite), ownership restore input on registration | L1 contract, L2–L4 | C |
| M16 | Smoke/P0-E PASS overclaims (no interrupt, scripted DSH model, trivial recall) | Accept: smoke covers interrupt/resume/approval or reports NOT_VERIFIED; scripted model is not `mode: real` (DSH account available for a real model run); Claude P0-E checks the new reply and labels in-process reload as such | L2, L3, L4 | B |
| M17 | CI skips deterministic integration tests; credentialed probes mixed in | Accept: split credentialed probes into their own suite; deterministic integration runs in CI | coord | A |
| M18 | v1 inconsistent across domains, marked 1.0.0 | Accept: ADR-0007 §9 (receipts/errors, paging, ISO time, prerelease version, provider registration ranges); messaging `subscribe` deferred to its first consumer (W5) | L5, L1, L2–L4 | A |
| M19 | Requirements R01–R08 unconfirmed by owner | Accept: owner question Q-06; asked via conductor | coord | A |
| m1 | Throwing subscriber blocks later subscribers | Accept | L1 (#15) | B |
| m2 | Three digest algorithms; DSH digest omits tool arguments | Accept: DSH digest covers arguments (L4, #18); shared digest helper → follow-up | L4 | B |
| m3 | Boundary test misses some import forms | Accept: switch to a TS-parser scan (also W0 issue #2) | coord | C |
| m4 | Raw SQLite errors cross the boundary; pre-migration backup missing | Accept errors (with M18); backup → R08 work | L5 | A / C |
| m5 | Idempotency check outside `BEGIN IMMEDIATE`; mismatched payload silently dropped | Accept: check inside the transaction, mismatch → CONFLICT | L5 | A |
| m6 | Claude child inherits full host env; global `CLAUDE_CONFIG_DIR` | Accept: env allowlist for the child, and no process-wide `CLAUDE_CONFIG_DIR` change (pass it to the child only) | L3 | B |
| m7 | DSH tests rewrite committed traces; flaky shutdown assertion | Accept | L4 (#18) | B |
| m8 | `Buffer` in api-v1 breaks browser UI | Accept: `TextEncoder` | L1 | A |
| m9 | Status docs stale (API README, ADR index, upstream matrix) | Accept | coord | A |
| m10 | Direct push that edits `ci.yml` can disable the main audit | Accept: record in A-12 | coord | A |
| m11 | Long factory functions | Accept: in the fix rounds above | L1, L2 | B |

Wave 2 (L5 agent-tools, L3 coordination) starts when phase A contracts are merged.
