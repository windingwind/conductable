# Requirements review 2026-12-31: R01–R08 against spec v0.4

Directive: `2026-12-31-M2-audit-response.md` §9 (audit M19/m9, Q-06). Spec: `docs/spec/Fleet_DSH_架构与实施规划_v0.4.pdf`,
pages cited by footer "NN / 40". All files remain `approval: pending-owner-confirmation`; this review approves nothing.

Rule used: applied = page references, test IDs the spec assigns, and wording from the requirement's own p.13 contract
row that the YAML had left out. Anything taken from detail pages that would add or reword a `must`/`non_goal` is
proposed (P-xx), not applied. Status is evidence-based: PASS only when every acceptance test has real evidence. No
`artifacts/evidence/**` manifest exists yet (git-ignored, none produced), so nothing qualifies.

| ID | Title | Reference fixes applied | Proposed scope changes (owner) | Status | Key evidence / gaps |
| --- | --- | --- | --- | --- | --- |
| R01 | Three real providers | source + pp.11, 18, 21, 36-37; must 4 adds "question" requests "by supported type" (p.13) | P-01, P-02 | NOT_VERIFIED | Claude P0-B + contract suite (#6, #14), Codex P0-A (#7) real traces. PROV-03 lacks interrupt and real restart (M16). PROV-02 #12, PROV-01 #18, session #15 still open. E01 not run |
| R02 | Organization | source + pp.30, 36-37 | P-03, P-04 | NOT_VERIFIED | ORG-01..03 and AUTH-01..03 deterministic (#11). B1/B2/M8 open (#25 partial; ADR-0007 Accepted, D298). E03 not run |
| R03 | Direct communication | source + pp.22-23, 36-37 | P-05 | NOT_VERIFIED | MSG-01/02 deterministic (#11). Codex A↔B real send/reply + revoked binding (#7). M5/M6/M7 in #25, M9/ADR-0006 in #20. agent-tools is a stub. No MSG-03 test, E02 not run |
| R04 | Tasks vs execution | source + pp.36-37 | P-06 | NOT_VERIFIED | coordination is a stub (spec PR #21 open). No TASK tests |
| R05 | Decisions, conductors | source + pp.25, 30, 36-37 | P-07, P-08 | NOT_VERIFIED | Only provider-level approval round trips (Claude canUseTool, Codex elicitation). m2 open. coordination/conductor are stubs. No DEC tests |
| R06 | Human endpoints | source + pp.18, 37 | P-09, P-10 | NOT_VERIFIED | Default personal org exists (#11). ui/telegram/discord are stubs, custom-client is a scaffold. Accounts and 2 humans pending (Q-04) |
| R07 | Public API, extensibility | source + pp.36-37; must 4 "simple organization templates" → "personal / team templates" (p.13; p.31 one personal default + one two-level conductor team) | P-11 | NOT_VERIFIED | api-v1 drafts (#9, #11), ADR-0004. M18/m8 open, nothing frozen, no RC tarball. Examples are scaffolds, tests/compat empty (pending gate) |
| R08 | Recovery, security, gates | source + pp.15, 34; must 4 adds "compatibility" gate + "clean-profile pack/install/upgrade" (p.13, p.34); acceptance + E01-E04, E06 (p.13 row assigns E01–E07) | P-12, P-13 | NOT_VERIFIED | P0-D + ADR-0005 (#8), org/messaging restart test, Claude P0-E trace. M2/M4/M15/m4/m10 open. No REC tests. test-install.mjs is a NOT_VERIFIED scaffold |

Checked and left unchanged: every existing `must`/`non_goals` item is backed by the spec. The E-table mapping (p.37:
E01/R01, E02/R03, E03/R02+R04, E04/R05+R06, E05/R08, E06/R06+R07, E07/R07+R08) matches all YAMLs. R05's non-goal
"Resurrecting upstream requests that expired" says the same thing as p.13's "上游请求失效可明确终止" from the other
side. The header citation p.35 is correct (also p.38).

## Proposed scope-relevant changes (not applied)

- P-01 R01: add E01 "uninstall does not stop others' sessions" and p.20 "uninstalling an adapter does not delete sessions".
- P-02 R01: add p.13/p.24 "no fake state, stub or read-only in place of bidirectional capability; required capability cannot escape via capability=false; main-path failure → BLOCKED (p.22)".
- P-03 R02: add p.19 "one primary manager per scope; runtime lineage read-only, never grants authority" (E03 "lineage unchanged"), deterministic report resolution with dead-letter, and default grants excluding interrupt / history / approve.
- P-04 R02: add p.30 "standalone session = owner-only policy; missing authority adapter denies non-owner ops (no permissive fallback)".
- P-05 R03: complete the wakeup item per p.26 (priority, running targets queued by default) and add "untrusted text cannot approve or change authorization".
- P-06 R04: add p.27 "cross-team task grants limited to the task and its expiry, revoked on complete/cancel; new attempt ID per retry with reason and evidence; per-session active execution lease".
- P-07 R05: add p.28 "Conductor can be disabled; manual management/approval still works; disabling does not invalidate message/task/decision records".
- P-08 R05: add p.28/p.30 "approval never widens sandbox or bypasses harness approval; grants are computed only in the Decision service, never by an LLM".
- P-09 R06: add p.29 remote surface "loopback default; public ingress with auth, TLS, rate limit, scope", per-delivery dedupe/anti-loop, primary/backup channel, "group ID is not an identity", "fake transport only for CI; real channels before release".
- P-10 R06: no deterministic test ID covers R06 (only E04/E06). Decide whether to attach AUTH-02 (group impersonation) and the `test:smoke:channels` gate (p.37).
- P-11 R07: add E07 "incompatible versions rejected clearly" / p.16 API-range negotiation; Host support matrix (COMP row); deprecation window stays an owner policy (p.15, Q-03).
- P-12 R08: INSTALL-01 does not exist in the spec test tables (pp.36-37); it was defined in the repo (`scripts/test-install.mjs`). Confirm it as the id for the p.34 W6 / p.37 `pnpm test:install` gate, or rename it.
- P-13 R08: add p.32 crash injection (before/after commit, external send, native approve; side-effect counts) and restart order as explicit `must`.

## Owner decisions requested

1. Confirm or reject the applied reference fixes (R01 "question", R07 templates wording, R08 compatibility gate + E01–E07).
2. Decide P-01…P-13 (accept into `must` / keep implicit in the spec / reject).
3. Confirm test-ID sub-numbering. The spec gives one combined description per group (PROV-01/02/03, MSG-01/02/03, ORG, AUTH, TASK, DEC, REC-01/02, EXT-01/02, COMP-01/02/03) and does not split them. The repo uses PROV-01=DSH, 02=Codex, 03=Claude and ORG-03=default personal org. Both are interpretations.
4. Status vocabulary: spec pp.36/38 list PASS/FAIL/BLOCKED/NOT_VERIFIED. AGENTS.md also allows `NOT_APPLICABLE`, but only for documented optional capabilities and non-goals. Confirm that rule.
5. AGENTS.md "Required scope" R07 still says "simple organization templates", while p.13 says personal/team templates. Approve syncing AGENTS.md with the confirmed YAMLs (not edited here).
6. Open dependencies that block evidence: Q-01 (target DSH version), Q-02 (Claude distribution auth), Q-04 (bots and two humans).
7. Set `approval` per file after review.
