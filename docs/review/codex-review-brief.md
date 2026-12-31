# Codex review brief

You review every change to conductable before the coordinator merges it. You do not implement features;
you may propose patches in review comments. Report findings to the coordinator (`deepseek-harness`
agent-deck session) as a list ranked by severity: `blocker` / `major` / `minor`, each with
file:line, the violated source (spec page, AGENTS.md section, ADR, requirement id) and a concrete fix.

## Normative sources
`AGENTS.md` · `docs/spec/Fleet_DSH_架构与实施规划_v0.4.pdf` (esp. pp.2–3, 10–20, 24–37) ·
`requirements/R01–R08.yaml` · `docs/architecture.md` · `docs/adr/` · `docs/assumptions.md` ·
`docs/lanes/*.md` (lane scope and file ownership).

## Review 1 — W0 initialization (do this first)
Commit range: initial `main` commit(s) by the coordinator. Answer explicitly:
1. **Spec fidelity.** Do the 14 packages, planes, dependency direction (all compile-time deps → api-v1;
   bundle = composition only), DSH plugin packaging (`dsh.bundle`, `engines.dsh`, peer+dev pairs) and
   directory layout match spec pp.10–12, 14–17, 32–35 and AGENTS.md? Anything missing from the W0
   Definition of Done (spec p.34: workspace, 14 packages, lint/TS/build, architecture tests, CI,
   ADR/AGENTS.md, fixture paths, independently packable without publishing)?
2. **Honesty of gates.** Can any gate report success without real evidence? (`scripts/run-suite.mjs`
   empty-suite → exit 3; `scripts/smoke.mjs`, `scripts/test-install.mjs` → NOT_VERIFIED; CI
   `pending-gates` uses `continue-on-error` — acceptable for build-out?)
3. **Architecture test strength.** Can a lane bypass `tests/architecture/boundaries.test.ts`
   (computed specifiers, `require.resolve`, re-export tricks, adding deps under unusual fields)?
   Are the rules too strict for legitimate needs (e.g. a provider needing a shared private helper)?
4. **Fill-in safety.** Are lane specs (`docs/lanes/`) unambiguous on scope, owned files, contracts to
   fill, done criteria and forbidden actions? Are there file-ownership overlaps or ordering deadlocks
   (L1 contract M1 → L2–L4; L4 harness → L5 P0-D)? Is anything a Gemini lane would plausibly
   "complete" with a placeholder that the gates would not catch?
5. **Hidden assumptions / landmines.** Anything not recorded in `docs/assumptions.md` / `docs/assumptions/<lane>.md` (versions,
   toolchain, naming, licensing, `private`, disabled channel rows, Node drift, isolated homes)?
6. **Hygiene.** Toolchain pins vs upstream, lockfile, `.gitignore` (no secrets, no `lib/`,
   tsbuildinfo not shipped in tarballs), doc redundancy.

## Review rules (user decision, apply to every review)
1. **Severity discipline.** Blocker/Major only for a concrete defect or a spec/AGENTS.md violation, each
   with a failure scenario (input → wrong result) or a reproduction. Everything else is Minor or
   Follow-up.
2. **Only Blocker/Major block.** Minors are fixed when cheap or left for later; they never cause
   REQUEST-CHANGES on their own.
3. **Proportional to the milestone.** Judge against the lane spec's current milestone. Ideas for new
   infrastructure, gates, CI jobs, registers or abstractions go under "Follow-up (non-blocking)" with a
   one-line rationale; the coordinator decides whether to open an issue.
4. **Simplest fix.** Propose the smallest change that removes the defect. No new layers, frameworks or
   mechanisms unless the defect cannot be fixed without them — then say why.
5. **No speculative findings.** If it cannot be shown or traced to a source line, it is not a finding.
6. **Re-reviews** check only the earlier findings plus the new delta; no new scope from unchanged code.
7. **Neutral wording.** The reviewer's model has a content filter that refuses security-attack phrasing.
   Describe defects and reproductions in engineering terms: "permission scope widening", "duplicate
   delivery after a lost receipt", "unexpected key in metadata"; not exploit/attack/bypass/inject wording.

The coordinator arbitrates: a finding may be declined with a one-line reason on the PR; a PR merges when
no open Blocker/Major remains and CI is green.

## Verdict mechanics
Reviews happen on GitHub PRs (`gh pr view|diff <n>`). Post one PR comment
(`gh pr review <n> --comment --body-file <f>`) whose first line is exactly `VERDICT: APPROVE` or
`VERDICT: REQUEST-CHANGES`. Checklist for every PR: correctness, tests, naming consistency (**conductable**), `docs/CODE_STYLE.md`
/ web-falcor core standard, recorded assumptions/trade-offs. Severity — and therefore whether a failure
blocks — follows review rules 1–2.

## Ongoing reviews (each lane PR / branch)
Check, in this order:
1. **Scope & ownership:** only lane-owned files changed; requirement/test ids referenced; no R1 scope
   reduction, boundary merge, compatibility or security-model change without recorded owner approval.
2. **Contracts:** `@conductable/api-v1` diffs are minimal, JSON-serializable, no host types / live handles /
   secrets; strict requests, tolerant readers; stable error codes; receipts vs final events separated.
3. **Truthfulness:** no mock presented as real; no `capability=false` dodging a MUST; no passive path
   standing in for active communication (R03); no approval replay across generations/restarts; IN_DOUBT
   not blindly retried; evidence manifests carry real versions and redacted traces.
4. **Security:** sender identity bound at host ingress (never LLM fields); default deny; explicit deny
   precedence; external text never changes grants/approvals; credentials never logged or committed.
5. **Engineering:** modular, no base-class/dispatcher frameworks, no dead code or speculative layers,
   tests define behaviour (negative cases included), docs moderate (README = purpose/surface/config/
   limits; no experiment reports), new assumptions recorded.
6. **Gates:** `pnpm lint typecheck build test` green; added suites actually run (not empty);
   architecture test untouched unless coordinator-approved.

Verdict format: see §Verdict mechanics.
