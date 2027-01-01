# ADR-0008: Wave-2 E01/E02/E05 scenario drivers and evidence-index integration

Status: **Proposed**. Owner approval: required for the open questions in §7 (evidence-index mode
separation and pre-Wave-2 `E05` status reporting).
Scope: Wave-2 design for end-to-end acceptance drivers `E01` (multi-provider lifecycle), `E02`
(active direct communication), and `E05` (host/provider crash & restart recovery) layered over the
M2 packages, and how their outputs feed `tools/evidence-index`.

## 1. Context

Spec pp.13, 35–37 define `E01` (`R01`), `E02` (`R03`), and `E05` (`R08`) as mandatory R1 release
gates. M2 delivered the core runtime packages (`@conductable/api-v1`, `session`, `organization`,
`messaging`, `agent-tools`, `provider-dsh`, `provider-codex`, `provider-claude`), deterministic
joint gates (`tests/e2e/runtime/**`), real-host scripted joint gates (`tests/host/e2e/**`), and
the evidence pipeline (`tests/probes/support/evidence.ts` → `tools/evidence-index`).

Wave 2 needs thin, reproducible scenario drivers for `E01`, `E02`, and `E05` that exercise the
composed packages end to end across three fidelity tiers (fake CI, real pinned DSH host, and live
three-harness runs) without duplicating orchestration logic or allowing non-real runs to
masquerade as release evidence (`spec pp.13, 35`).

## 2. Contract in `@conductable/api-v1` terms

- **Zero breaking changes and zero new v1 runtime services for M2-layer `E01`/`E02`/`E05`.**
  The drivers are pure consumers of the existing `@conductable/api-v1` subpaths (`access`,
  `common`, `session`, `organization`, `messaging`) and `@conductable/agent-tools` ingress/tool
  attachment (ADR-0006, ADR-0007).
- **Additive Wave-2 seam for full `E05`:** `spec p.37` requires `E05` to verify recovery of
  `inbox`, `identity`, `task`, and `decision` state. Both `task` and durable `decision` records
  belong to `@conductable/coordination` (extending the existing `@conductable/api-v1/coordination`
  subpath per ADR-0004 with strict request schemas, tolerant response readers, and no v1 breaking
  change); `@conductable/conductor` is optional and decision records remain valid with Conductor
  disabled. Until `@conductable/coordination` lands, the M2-layer `E05` driver verifies
  `session` + `organization` + `messaging` + `agent-tools` + providers and MUST NOT claim full R1
  `E05` `PASS` (see §7).
- **Evidence schema stays outside `@conductable/api-v1`:** test manifests use the internal
  `ProbeEvidenceManifest` format (`tests/probes/support/evidence.ts`) validated by
  `tools/evidence-index`, keeping test-runner DTOs out of the public plugin API.

## 3. Package boundaries and dependencies

- **Driver placement (three tiers, one shared scenario logic module per scenario):**
  - `tests/e2e/scenarios/{e01,e02,e05}.test.ts` — deterministic `test:e2e:fake` tier using
    `tests/e2e/support/compose.ts` and contract fake providers.
  - `tests/host/e2e/{e01,e02,e05}.host.test.ts` — real pinned DSH host (`test:host`) with
    `tests/host/support/` restart helpers and explicitly labelled scripted models.
  - `tests/probes/scenarios/{e01,e02,e05}.probe.test.ts` — live three-harness tier (DSH, Codex,
    Claude) emitting release-grade `mode: 'real'` manifests when isolated credentials are present.
- **Allowed dependencies:** public entrypoints of `@conductable/api-v1`, `@conductable/session`,
  `@conductable/organization`, `@conductable/messaging`, `@conductable/agent-tools`,
  `@conductable/provider-dsh`, `@conductable/provider-codex`, `@conductable/provider-claude`, plus
  test-support helpers (`tests/e2e/support/`, `tests/host/support/`, `tests/probes/support/`).
- **Forbidden crossings (enforced by ADR-0003):** no imports of package-private `src/domain/` or
  `src/infra/` internals; no direct SQLite reads/writes against package-owned tables (`spec p.32`);
  no standalone orchestration daemon or second agent loop (`spec p.32`).

## 4. Scenario semantics: failure and restart behaviour

- **E01 — Multi-provider lifecycle (`spec pp.20, 36–37`, `R01`):**
  - Composes DSH, Codex, and Claude providers in one host; runs `create`, `send`, `resume`,
    `interrupt`, native history/state queries, and supported native approval/question round trips
    with consistent `SessionRef = providerInstanceId + nativeId`.
  - Unloading or reloading one provider stops only its own `managed` handles (never `adopted`,
    `observed`, or another provider's sessions), preserves persisted session/ledger data, and
    fences stale-generation events.
  - A missing required capability or broken primary path reports `BLOCKED` or `FAIL`, never
    downgraded to `capability=false` or read-only stubs (`spec pp.13, 22, 24`).
- **E02 — Active authenticated direct communication (`spec pp.22–26, 36–37`, `R03`):**
  - Exercises lateral tool-driven sends and replies across all three harnesses
    (`DSH → Codex → Claude → DSH` and reverse) with zero Conductor/LLM relay turns.
  - Verifies receipt staging (`accepted`, `delivered`, `processed`, `in_doubt`), lost-receipt
    reconciliation without blind resend, wakeup batching/cooldown, causal hop limits, and
    per-participant budgets.
  - Any passive-only fallback is forbidden; an unavailable tool path yields `BLOCKED` (`spec p.13`).
- **E05 — Host and provider restart recovery (`spec pp.32, 36–37`, `R08`):**
  - Exercises real host and provider restarts following the `spec p.32` boot order:
    migration/backup → identity/grants → provider register/fence → native snapshot & pending-request
    reconciliation → outbox → automation.
  - Verifies durable `inbox`, `identity`, `task`, and `decision` recovery (`@conductable/coordination`)
    with automation / Conductor disabled; Conductor restart is tested as a separate optional
    automation scenario rather than a prerequisite for durable decision recovery.
  - Re-checks expiry, revocation, and binding epoch before any post-restart side effect.
  - Native requests continue only with durable + provider evidence; volatile requests without
    evidence (e.g. Codex volatile approvals) expire or settle `in_doubt` and are never replayed.
  - Unprovable external delivery settles `IN_DOUBT` and reconciles once; side-effect counts are
    asserted to prove zero duplicate execution (`spec p.32`).

## 5. Security and isolation

- **Host-bound identity (`spec pp.26, 30`, ADR-0006, ADR-0007):** every scenario authenticates
  participants through host ingress (`AccessServiceV1`); forged `from`, stale epochs, revoked
  bindings, and out-of-scope operations must be rejected and audited.
- **Untrusted content (`spec p.26`):** agent/user text in `E02` and `E05` cannot approve native
  requests or modify grants.
- **Home and credential isolation (ADR-0002):** all drivers run in disposable `artifacts/tmp/`
  profiles (`DSH_HOME`, `CONDUCTABLE_TEST_CODEX_HOME`, isolated Claude workdirs); never read
  `~/.dsh`, `~/.codex`, or `~/.claude`. Missing credentials produce `status: 'NOT_VERIFIED'`.
- **No secret leakage:** DTOs, command ledgers, prompts, tool schemas, logs, and evidence
  artifacts carry zero credentials. Every driver writes manifests, `redacted.log`, and
  `trace.jsonl` strictly through `writeProbeEvidence` (`tests/probes/support/evidence.ts`), which
  scrubs all payloads via `tests/probes/support/redactor.ts` and supports canary assertions.

## 6. Test plan and `tools/evidence-index` integration

### Tier and requirement matrix

| Scenario | Requirements | Existing foundations | `test:contract` / `test:e2e:fake` (`mode: fake`) | `test:host` (`mode: scripted`) | Live probes (`mode: real`) |
| --- | --- | --- | --- | --- | --- |
| `E01` | `R01`, `R08` | `PROV-01..03`, `tests/e2e/runtime/{provider-event-isolation,plugin-registration-lifecycle}` | Three fake providers: full lifecycle, unload/reload isolation, ownership preservation | Real DSH host + scripted model + companion provider unload/reload | Three real harnesses (DSH, Codex, Claude) with real credentials |
| `E02` | `R03`, `R08` | `MSG-01..03`, `tests/e2e/runtime/messaging-reconciliation-loops`, `tests/probes/ring/` | Three fake endpoints: lateral active ring, receipt stages, hop/budget suppression | Real DSH host + real `agent-tools` / `messaging` / `organization` ring | Live `DSH ↔ Codex ↔ Claude` active tool ring, zero conductor turns |
| `E05` | `R08` (+ `R02`, `R04`, `R05` in Wave 2) | `REC-01..02`, `tests/e2e/runtime/{command-crash-recovery,crash-matrix}`, `tests/host/{session-restart,e2e}` | Snapshot-isolated crash/restart across ledger, outbox, approvals | Real DSH host restart + SIGKILL SQLite recovery + `in-doubt` reconciliation | Real host + three-provider restart with task/decision recovery (once Wave 2 lands) |

### Feeding `tools/evidence-index`

1. Each scenario driver invokes `writeProbeEvidence` (`tests/probes/support/evidence.ts`) to emit
   `artifacts/evidence/<TEST-ID>/<timestamp>[-slug]/manifest.json`, passing `testId`
   (`E01` | `E02` | `E05`, serialized as `manifest.test`), `requirement`, `status`, `mode`
   (`fake` | `scripted` | `real`), `versions`, `conductableCommit`, `models`,
   `credentialsPresent`, `command`, `expected`, `actual`, and `sideEffects` (`spec pp.35–36`).
   Because `redacted.log` and `trace.jsonl` are written only when `logs` and `trace` are supplied,
   `E01`/`E02`/`E05` drivers MUST pass both `logs` and `trace` inputs so all three artifacts are
   produced.
2. `node tools/evidence-index/cli.mjs` scans `artifacts/evidence/`, validates manifests via
   `parseAndValidateManifest`, and regenerates `docs/delivery/evidence-index.md` deterministically.
3. **Writer checks vs index validation vs release-gate eligibility:**
   - *Writer (`writeProbeEvidence`):* enforces stricter checks on `mode: 'real'` runs (rejecting
     scripted models, requiring non-empty `models` with `kind: 'real'`, and forbidding `PASS` when
     `credentialsPresent === false`).
   - *Index (`tools/evidence-index`):* validates JSON shape, allowed `status`/`mode`, non-empty
     `versions`, `manifest.test === <TEST-ID>`, `detectScriptedAsReal`, and
     `detectMissingCredentialsPass` (explicit `credentialsPresent === false` on `real` modes only).
     It does **not** reject `mode: 'scripted'` `PASS` with `credentialsPresent: false` or
     `mode: 'real'` `PASS` when `credentialsPresent`/`models` are omitted, and its rendered table
     currently omits `mode`.
   - *Release-gate consumer:* must inspect the selected manifest directly and require
     `mode === 'real'`, affirmative `credentialsPresent === true`, and non-empty `models` with
     `kind: 'real'` before accepting `PASS` for `E01`/`E02`/`E05`.

## 7. Open questions for the owner

1. **Pre-Wave-2 `E05` test ID:** before `@conductable/coordination` (durable tasks and decisions)
   lands, should M2-layer `E05` runs emit under a scoped ID (e.g. `E05-core`) or emit under `E05`
   with `status: 'NOT_VERIFIED'` listing the missing coordination domain?
2. **Mode separation in `tools/evidence-index`:** `scanEvidenceDir` currently picks the single
   latest valid run per `<TEST-ID>`. Should `tools/evidence-index` separate `fake`/`scripted` from
   `real` (either by distinct `<TEST-ID>` suffixes such as `E01-fake` vs `E01`, or by adding a
   `Mode` column / per-mode latest row) so a local deterministic run cannot shadow a real
   acceptance manifest?
3. **Target RC host and credential provisioning:** target DSH RC/stable version and whether real
   `E01`/`E02`/`E05` acceptance runs execute in a dedicated credentialed runner or supervised
   owner-machine runs (tracks `Q-01`, `Q-02` in `docs/assumptions.md`).
4. **Harness-specific volatile approval criteria in `E05`:** confirm acceptance expectation for
   Codex volatile approvals (safe expiry / `in_doubt`) and Claude deferred approvals (resume only
   if verified on the pinned SDK version; otherwise safe expiry) (`spec p.36`).

## 8. Alternatives considered & consequences

- **Alternative rejected — single monolithic E2E harness binary:** rejected because `spec p.37`
  requires independent `test:e2e:fake` (every PR), `test:host` (real DSH host), and live smoke
  gates; sharing scenario assertions while keeping thin tier adapters avoids duplicating logic
  without pulling live credentials into PR CI.
- **Alternative rejected — adding evidence DTOs to `@conductable/api-v1`:** rejected because
  evidence manifests are internal release-gate tooling, not a plugin runtime contract (ADR-0004).
- **Consequences:** Wave-2 `E01`/`E02`/`E05` drivers can be built incrementally over the M2
  packages with zero `api-v1` churn; `writeProbeEvidence` and `tools/evidence-index` enforce
  redacted manifest hygiene while release consumers verify `mode === 'real'`, affirmative
  credentials, and real models directly on the selected manifest.
