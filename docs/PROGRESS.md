# Progress

| Date | Lane | Task | State | Commit | Review |
| --- | --- | --- | --- | --- | --- |
| 2026-12-31 | coord | W0 bootstrap | done | fe60205 | Codex review running |
| 2026-12-31 | L1–L5 | wave-1 kickoff | started | — | — |
| 2026-12-31 | coord | W0 review (issue #2) | changes-required → fixing | 7d1da63 | Codex |
| 2026-12-31 | coord | rename to conductable (#3) | merged | b1a2861 | APPROVE |
| 2026-12-31 | coord | CODE_STYLE.md (#4) | merged | b6bc11d | APPROVE |
| 2026-12-31 | coord | CI + gate honesty (#1) | in review | — | REQUEST-CHANGES (triaged) |
| 2026-12-31 | L4 | M1 host harness (#5) | fixing | — | REQUEST-CHANGES (triaged) |
| 2026-12-31 | L3 | M1 P0-B (#6) | fixing | — | REQUEST-CHANGES (triaged) |
| 2026-12-31 | L2 | M1 P0-A (#7) | fixing | — | REQUEST-CHANGES (triaged) |
| 2026-12-31 | L5 | M1 P0-D + ADR-0005 (#8) | fixing | — | REQUEST-CHANGES (triaged) |
| 2026-12-31 | L1 | M1 session contract (#9) | in review | — | — |
| 2026-12-31 | L2/L3 | M2 provider adapters | done locally, PR after M1 | 53e9252 / ef50856 | — |
| 2026-12-31 | coord | CI + gate honesty (#1) | merged | d01e9a3 | APPROVE |
| 2026-12-31 | coord | pre-push hook + review rules (#10) | merged | 0f8c760 | APPROVE |
| 2026-12-31 | L5 | M1 P0-D + ADR-0005 Accepted (#8) | merged | 379f1ce | APPROVE |
| 2026-12-31 | L2 | M1 P0-A (#7) | merged | 0751f98 | APPROVE |
| 2026-12-31 | L1 | M1 session contract (#9) | merged | 032ec29 | APPROVE |
| 2026-12-31 | L4 | M1 host harness (#5) | merged | 4a5bc3b | APPROVE |
| 2026-12-31 | L3 | M1 P0-B (#6) | merged | 764bb93 | APPROVE |
| 2026-12-31 | L5 | M2 organization + messaging (#11) | fixing | 3d839ca | REQUEST-CHANGES (2 Blocker, 6 Major, all accepted) |
| 2026-12-31 | L1 | M2 session service | started | — | — |
| 2026-12-31 | L2/L3 | M2 provider adapters (port 53e9252 / ef50856) | started | — | — |
| 2026-12-31 | L4 | M2 DSH provider + P0-C/P0-D remote/P0-E | started | — | — |
| 2026-12-31 | coord | per-lane assumption files | in review | — | — |
| 2026-12-31 | coord | smoke dispatcher → lane drivers | in review | — | — |
| 2026-12-31 | L5 | M2 organization + messaging (#11) | merged | e1ce557 | APPROVE |
| 2026-12-31 | coord | smoke dispatcher (#16) | merged | 9ba63da | APPROVE |
| 2026-12-31 | coord | review wording rule (#17) | merged | 3e3bea6 | APPROVE |
| 2026-12-31 | L3 | M2 provider-claude + P0-E + PROV-03 (#14) | merged | fbc0235 | APPROVE |
| 2026-12-31 | coord | wave-2 agent-tools spec (#19) | merged | 4478ab1 | APPROVE |
| 2026-12-31 | coord | ADR-0007 host-bound identity + audit triage (#22) | merged (main) | 283fb06 | APPROVE |
| 2026-12-31 | coord | stale status docs, A-12, Q-06 (#24) | merged (main) | fd84938 | APPROVE |
| 2026-12-31 | coord | CI suite split: integration/host/probes (#23) | merged (main) | 187c487 | APPROVE |
| 2026-12-31 | L5 | ADR-0006 scoped tool attachment (#20) | merged (main) | 9d02727 | APPROVE |
| 2026-12-31 | coord | reconcile R01–R08 + D301 confirmation (#27) | merged (main) | e87528f | APPROVE |
| 2026-12-31 | coord | api-v1 M2 contract baseline (#28) | merged (`integration/m2`) | 47a733b | APPROVE |
| 2026-12-31 | coord | CI host runner location + queue fix (#29) | merged (main + `integration/m2`) | 0072ebd | APPROVE |
| 2026-12-31 | L2 | M2 provider-codex + audit fixes (#12) | merged (`integration/m2`) | 6c03e26 | APPROVE |
| 2026-12-31 | L4 | M2 provider-dsh + P0-C/D/E + PROV-01 (#18) | merged (`integration/m2`) | 7c66d6d | APPROVE |
| 2027-01-01 | L1 | M2 SessionServiceV1 + AccessServiceV1 (#15) | merged (`integration/m2`) | 3955261 | APPROVE |

## Current `integration/m2` Status & Open Lanes (cutoff `2027-01-01T00:42Z`)

- **`main` head:** `0072ebd` (`#29`)
- **`integration/m2` head:** `3955261` (includes `#20`, `#22`, `#23`, `#24`, `#27`, `#28`, `#29`, `#12`, `#18`, `#15`)
- **Audit response matrix:** `docs/delivery/M2-audit-response.md`

| Lane | Branch / PR | Target | Scope | State (at cutoff) |
| --- | --- | --- | --- | --- |
| L1 | `lane/L1-r08-restart` (`#43`) | `integration/m2` | R08 restart order & recovery re-checks | open (`f1b5946`) |
| L2 | `lane/L2-codex-l3` (`#31`) | `integration/m2` | Codex L3 real-model probes (`PROV-02`) | open (`1e904c2`) |
| L2 | `lane/L2-codex-restart-reconcile` (`#40`) | `integration/m2` | Codex R08 ordered restart reconcile | open (`47b91aa`) |
| L3 | `lane/L3-provider-claude` (`#26`) | `integration/m2` | Provider-claude audit fixes & baseline (M9, M12, M13, M15, M16, m2, m6) | open (`3742eb2`) |
| L3 | `lane/L3-claude-l3` (`#33`) | `integration/m2` | Claude L3 real-model probes (`PROV-03`) | open (`253f7e2`) |
| L3 | `lane/L3-claude-reconcile` (`#42`) | `integration/m2` | Claude R08 restart reconcile | open (`fb94f6d`) |
| L4 | `lane/L4-dsh-l3` (`#32`) | `integration/m2` | DSH L3 real-model probes (`PROV-01`) | open (`13f473e`) |
| L5 | `lane/L5-audit-fixes` (`#25`) | `integration/m2` | Organization/Messaging audit fixes & baseline (B1, B2, M5–M8, M18, m4, m5) | open (`f091676`) |
| L5 | `lane/L5-agent-tools` (`#30`) | `lane/L5-audit-fixes` | `@conductable/agent-tools` D300c/D300d ingress, resolver, ring gate | open (`714a6e1`) |
| L5 | `lane/L5-migration-backup` (`#39`) | `integration/m2` | Pre-migration backup, verified restore, and rollback | open (`8f14e2a`) |
| L6 | `lane/L6-api-architecture` (`#36`) | `integration/m2` | AST import scanner, `createRequire`, pnpm alias boundary gate (`m3`) | open (`ceb2c04`) |
| L7 | `lane/L7-e2e-authz` (`#34`) | `integration/m2` | Joint authz, approval binding, and credential isolation e2e gates | open (`1e544a8`) |
| L8 | `lane/L8-e2e-runtime` | `integration/m2` | Joint runtime e2e gate | open, no PR yet |
| L9 | `lane/L9-l3-evidence` (`#37`) | `integration/m2` | Shared probe evidence writer, REC-01/02, INSTALL-01, MSG-03 preflight | open (`3b2939b`) |
| L10 | `lane/L10-delivery` (`#35`) | `integration/m2` | Audit delivery matrix, repro test ports (`AUDIT-M10`, `AUDIT-M11`), `PROGRESS.md` | open (addressing review) |
| L10 | `lane/L10-evidence-index` (`#38`) | `integration/m2` | `tools/evidence-index/` deterministic indexer & validator | open (`65c8647`) |
| L10 | `lane/L10-audit-matrix` (`#41`) | `integration/m2` | `tools/audit-matrix/` §11 matrix updater from `gh` PR bodies | open (`35e0b95`) |
| coord | `chore/wave2-coordination` (`#21`) | `main` | Wave-2 coordination + conductor spec | open (`1041cdf`) |
