# Lane PR loop on integration/m2

Source: owner directive D303 (2027-01-01, lane self-merge and pr-loop; kept with the owner directives outside the repo). The coordinator can revoke self-merge for any lane or PR at any time.

1. **Open or update** your PR against integration/m2, with a directive §11 body: finding/requirement → commit → test ID → command → environment versions → result.
2. **Ask for review yourself** with `agent-deck session send <reviewer> --no-tag "..."`, giving the PR number, the head SHA and the scope:
   - **dsh-codex-review3** (ledger, session, messaging, providers, CI) or **dsh-codex-review4** (tests, probes, evidence, docs): for everything. Codex messages start with "New task, ignore earlier task context." and use neutral wording. Never write exploit, attack, bypass, inject or escalation; write "permission scope widening", "unexpected key", "duplicate delivery after a lost receipt".
   - **dsh-claude-review**: also ask it whenever the PR touches identity, authorization, credentials, bound clients, approval binding or tool-attachment authority.
   - On a re-review, name the earlier findings and the delta.
   - Review rules 1-7 apply: only Blocker/Major block; every Blocker/Major needs a concrete repro; reviews stay proportional; fixes are the simplest that work.
3. **Fix** every Blocker/Major:
   - Use the simplest change, plus a regression test that drives the reviewer's repro through the real entry point.
   - Push, then ask for a re-review.
   - Fix a Minor when it is cheap; otherwise record it in the PR body.
4. **Merge it yourself** only when ALL of these hold:
   - Every required CI check is green on the current head, including `host`. A red `host` check is a failure to investigate, never one to retry until it passes.
   - The latest verdict of every reviewer you asked is APPROVE or has no open Blocker/Major. That verdict must be on the current head. The one exception is when the only delta since the verdict is a conflict-free merge of integration/m2: `git show --remerge-diff <merge-commit>` prints nothing. A merge in which you resolved conflicts needs a re-review of that delta.
   - No NEED: to the coordinator about this PR is unresolved.
   - The PR changes only files on your lane's ownership list.
   - Merge with `gh pr merge <N> --squash --match-head-commit <head>`.
   - Never force-push. Never push to integration/m2 or main directly.
5. **Coordinator-only changes.** The coordinator merges these, so write NEED: instead of merging:
   - the gate files tests/pending-gates.json and tests/suites.json, anything under .github/, and the architecture boundary gate scripts and tests (D300b: needs a Codex APPROVE that names the gate change, plus the post-merge audit by dsh-audit at the Integration Candidate);
   - packages/api-v1 (the contract).
6. **Main is unchanged.** The coordinator builds the M2 Integration Candidate, the joint gates and the independent review (dsh-audit) come next, and then one squash PR goes to main.
7. **After a merge:**
   - Tell the coordinator in one line: `merged #N <sha>`.
   - Merge origin/integration/m2 into your other open branches.
   - Start the next brief in your queue at once. If the queue is empty, write `NEED: next brief`.
8. **Cross-lane needs.** When you need a change in a file another lane owns, message that lane directly (`agent-deck session send dsh-gem-N ...`), or write NEED: to the coordinator. Never edit the file yourself.
