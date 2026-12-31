# Requirements review 2026-12-31: R01–R08 against spec v0.4

Directive: `2026-12-31-M2-audit-response.md` §9 (audit M19/m9, Q-06). Spec: `docs/spec/Fleet_DSH_架构与实施规划_v0.4.pdf`,
pages cited by footer "NN / 40". Owner decision D301 (`/Volumes/xyw/deepseek-harness/owner-directives/2026-12-31-D301-requirements-confirmation.md`)
confirms all eight files: `approval: owner-confirmed 2026-12-31`.

Method: page references, test IDs the spec assigns, and omitted wording from each requirement's p.13 row were
fixed directly. Detail-page items were proposed as P-01…P-13 and are now in the YAMLs per D301.

Status rule: PASS needs current release evidence for every acceptance test of the requirement. That means
`artifacts/evidence/<test-id>/<run-id>/manifest.json` (spec p.35) from a joint run on one candidate. These do not
count as release evidence:

- lane-local manifests (git-ignored, individual development runs with open review findings): PROV-01
  `2026-12-31T18-26-14-921Z` PASS, PROV-02 `2026-12-31T18-41-33-788Z` BLOCKED (no test Codex home), PROV-03
  `2026-12-31T18-25-26-267Z` PASS. All three still have open M16 findings.
- CI `pack:all ci` output (`conductable-packages` artifact per run). It is not a frozen RC candidate.

| ID | Title | Reference fixes | Confirmed additions (D301) | Status | Key evidence / gaps |
| --- | --- | --- | --- | --- | --- |
| R01 | Three real providers | source + pp.11, 18, 21, 36-37; "question" requests "by supported type" (p.13) | P-01, P-02 | NOT_VERIFIED | Merged: Claude P0-B + contract suite (#6, #14), Codex P0-A (#7). Lane runs: PROV-01 PASS, PROV-02 BLOCKED, PROV-03 PASS. Merged PROV-03 smoke lacks interrupt and restart (M16); added coverage only in #26. #12, #15, #18 unmerged. E01 not run |
| R02 | Organization | source + pp.30, 36-37 | P-03, P-04 | NOT_VERIFIED | ORG-01..03 and AUTH-01..03 deterministic (#11). B1/B2/M8 open (#25 partial). ADR-0007 Accepted (D298); its §4 is resolved by D300(d) but not implemented. E03 not run |
| R03 | Direct communication | source + pp.22-23, 36-37 | P-05 | NOT_VERIFIED | MSG-01/02 deterministic (#11). Codex A↔B real send/reply + revoked binding (#7). M5–M7 in #25, M9/ADR-0006 in #20. agent-tools is a stub. No MSG-03 test, E02 not run |
| R04 | Tasks vs execution | source + pp.36-37 | P-06 | NOT_VERIFIED | coordination is a stub (spec PR #21 open). No TASK tests |
| R05 | Decisions, conductors | source + pp.25, 30, 36-37 | P-07, P-08 | NOT_VERIFIED | Only provider-level approval round trips. m2 open. coordination/conductor are stubs. No DEC tests |
| R06 | Human endpoints | source + pp.18, 36-37 | P-09, P-10 (AUTH-02 attached) | NOT_VERIFIED | Default personal org (#11). ui/channels are stubs; custom-client is a scaffold; no channel smoke driver. Q-04 open |
| R07 | Public API, extensibility | source + pp.36-37; "personal / team templates" (p.13, p.31) | P-11 | NOT_VERIFIED | api-v1 drafts, ADR-0004, CI pack artifact. M18/m8 open. Nothing frozen, no RC tarball. Examples are scaffolds, compat empty |
| R08 | Recovery, security, gates | source + pp.15, 34; compatibility + clean-profile install gate (p.13, p.34); E01–E07 (p.13) | P-12, P-13 | NOT_VERIFIED | P0-D + ADR-0005, restart integration test, Claude P0-E trace, CI pack. M2/M4/M15/m4 open; m10 per D300b. No REC tests. test-install.mjs is a scaffold. No install, upgrade or rollback run on a frozen candidate |

## Owner decisions (D301)

- Reference fixes above: confirmed.
- P-01…P-13 accepted. They restate spec v0.4, with no scope cut and nothing beyond the spec:
  - R01: uninstall/reload keeps others' sessions and data; no capability=false escape; no fake/stub/read-only substitutes.
  - R02: one primary manager per scope; lineage is read-only; deterministic report resolution with dead-letter; restricted default grants; owner-only fallback.
  - R03: complete wakeup rules; untrusted text cannot approve.
  - R04: cross-team grants scoped to the task; attempt ID per retry; execution lease.
  - R05: Conductor can be disabled; no sandbox widening; grants computed only in the Decision service.
  - R06: remote-surface security; delivery dedupe/anti-loop; primary/backup channel; group ID is not an identity; real channels before release.
  - R07: incompatible versions rejected; Host support matrix.
  - R08: restart order and crash injection.
- Test-ID sub-numbering as in the repo (PROV-01 = DSH, PROV-02 = Codex, PROV-03 = Claude; ORG-03 = default personal org, etc.): confirmed.
- AUTH-02 = group impersonation (P-10): a confirmed repo sub-number assignment. Spec p.36 gives the case to the combined AUTH family. The existing security test (`tests/security/org-messaging-security.test.ts`) combines AUTH-01/02 in one case.
- INSTALL-01 = install gate (p.37 `test:install`): confirmed.
- `NOT_APPLICABLE` only for documented optional capabilities and non-goals: confirmed.
- R08 needs all of E01–E07. This follows p.13 and resolves the difference from the p.37 table.
- AGENTS.md R07 wording synced to "personal / team organization templates".
- Still open: Q-01 (target DSH version), Q-02 (Claude distribution auth), Q-03 (deprecation window), Q-04 (bots, two humans).
