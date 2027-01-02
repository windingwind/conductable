import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  classifyNotVerifiedBlocker,
  findPublicSafetyViolations,
  renderIcPrBody,
  validateW2IcPrBody,
} from './index.mjs'
import { runW2IcBuild } from './w2.mjs'

function makeBaseW2Input(overrides = {}) {
  return {
    wave: 'w2',
    icBranch: 'ic/w2-20270102',
    mainBranch: 'main',
    integrationBranch: 'integration/w2',
    mainSha: 'fa88f9448e93c3bdff168e284be0330be9e97a19',
    integrationSha: '6da1f5e000000000000000000000000000000000',
    ciRunId: 53272567770,
    diffstat: ' 2 files changed, 10 insertions(+)',
    removedFromMain: [],
    suites: {
      architecture: ['tests/architecture/**/*.test.ts'],
      compat: ['tests/compat/**/*.test.ts'],
      unit: ['packages/*/src/**/*.test.ts'],
    },
    pendingGates: [],
    evidenceCounts: { PASS: 10, NOT_VERIFIED: 6 },
    committedEvidenceStatus: 'up-to-date',
    gateChanges: [
      {
        sha: '091c867000000000000000000000000000000000',
        prNumber: '218',
        subject: 'tools(merge-pr): add docs/install/ to L4 and L8 ownership maps (#218)',
      },
      {
        sha: 'f1866c7000000000000000000000000000000000',
        prNumber: '77',
        subject: 'feat(merge-pr): batched train/<batch-id> merge train with bisection and PR-level host:SKIPPED (#77)',
      },
      {
        sha: 'b783eef000000000000000000000000000000000',
        prNumber: '173',
        subject: 'tools(ic-build): add Wave-2 evidence and IC assembly mode (ic/w2-<date>) (#173)',
      },
    ],
    notVerifiedRows: [
      {
        testId: 'PROV-03',
        artifact: '—',
        reason: 'owner input: D321 Claude re-login required before live Claude smoke/defer-resume run',
      },
      {
        testId: 'E01',
        artifact: '—',
        reason: 'owner input: D321 Claude re-login required before live three-provider E01 run',
      },
      {
        testId: 'E04-channels',
        artifact: '—',
        reason: 'owner input: Telegram and Discord test bot credentials required before live channel smoke (L7)',
      },
      {
        testId: 'E04-feishu',
        artifact: '—',
        reason: 'owner input: Feishu/Lark test app credentials required before live channel smoke (L7, D315)',
      },
      {
        testId: 'COMP-01',
        artifact: '—',
        reason: 'pending host support matrix evidence manifest under artifacts/evidence/COMP-01/ (L6)',
      },
      {
        testId: 'COMP-02',
        artifact: '`artifacts/evidence/COMP-02/2027-01-02T07-00-00Z/manifest.json`',
        reason: 'awaits Wave-2 RC freezing full runnable examples (A-L6-03)',
      },
    ],
    supplementaryRows: [
      {
        check: 'Public `@conductable/api-v1` packed-tarball browser safety, declaration portability, and deep-import rejection',
        artifact: '`artifacts/evidence/COMP-02-SURFACE/2027-01-02T07-00-00Z/manifest.json`',
        status: 'Supplementary: PASS',
        notes: 'run `2027-01-02T07-00-00Z` (6da1f5e, mode=deterministic); informational only, not counted in R01–R08 PASS totals',
      },
    ],
    tradeOffCount: 43,
    ...overrides,
  }
}

describe('tools/ic-build Wave-2 PR body completeness & fail-closed validation (direct fixture, zero git ops)', () => {
  it('classifies owner-input blockers vs code/evidence-run blockers accurately', () => {
    assert.equal(
      classifyNotVerifiedBlocker('owner input: D321 Claude re-login required before live Claude smoke'),
      'owner input',
    )
    assert.equal(
      classifyNotVerifiedBlocker('owner input: Telegram and Discord test bot credentials required'),
      'owner input',
    )
    assert.equal(
      classifyNotVerifiedBlocker('owner input: Feishu/Lark test app credentials required (D315)'),
      'owner input',
    )
    assert.equal(
      classifyNotVerifiedBlocker('awaits Wave-2 RC freezing full runnable examples'),
      'owner input',
    )
    assert.equal(
      classifyNotVerifiedBlocker('pending TASK-01 evidence manifest'),
      'code / evidence run',
    )
  })

  it('passes validateW2IcPrBody for both populated supplementary rows and legitimate empty supplementary state, and keeps M2 unchanged', () => {
    const withSup = renderIcPrBody(makeBaseW2Input())
    assert.deepEqual(findPublicSafetyViolations(withSup), [])
    assert.deepEqual(
      validateW2IcPrBody(withSup, {
        expectedNotVerifiedTestIds: ['PROV-03', 'E01', 'E04-channels', 'E04-feishu', 'COMP-01', 'COMP-02'],
        expectedSuites: ['architecture', 'compat', 'unit'],
        requireSupplementaryRows: true,
      }),
      [],
    )
    assert.match(withSup, /COMP-02-SURFACE/)

    const emptySup = renderIcPrBody(makeBaseW2Input({ supplementaryRows: [] }))
    assert.deepEqual(
      validateW2IcPrBody(emptySup, {
        expectedNotVerifiedTestIds: ['PROV-03', 'E01', 'E04-channels', 'E04-feishu', 'COMP-01', 'COMP-02'],
        expectedSuites: ['architecture', 'compat', 'unit'],
      }),
      [],
    )
    assert.match(emptySup, /\| _none_ \| — \| — \| No supplementary manifests present in this run \|/)

    // M2 output remains unchanged (no W2-only subsections, keeps origin/integration/m2)
    const m2Body = renderIcPrBody({
      wave: 'm2',
      icBranch: 'ic/m2-20270102',
      mainBranch: 'main',
      integrationBranch: 'integration/m2',
      mainSha: '8bec245000000000000000000000000000000000',
      integrationSha: '6b70fd4000000000000000000000000000000000',
      ciRunId: 53209256807,
      diffstat: '',
      removedFromMain: [],
      suites: { unit: ['packages/*/src/**/*.test.ts'] },
      pendingGates: [],
      evidenceCounts: { PASS: 12, NOT_VERIFIED: 8, OUT_OF_M2_SCOPE: 27 },
      committedEvidenceStatus: 'up-to-date',
      gateChanges: [],
    })
    assert.match(m2Body, /between `origin\/main` and `origin\/integration\/m2`/)
    assert.doesNotMatch(m2Body, /### `NOT_VERIFIED` rows and blockers/)
    assert.doesNotMatch(m2Body, /## Known issues and trade-offs/)
  })

  it('Major 1 negative controls: validateW2IcPrBody rejects missing sections, missing rows, and placeholder cells independently', () => {
    const valid = renderIcPrBody(makeBaseW2Input())
    const expectedOpts = {
      expectedNotVerifiedTestIds: ['PROV-03', 'E01', 'E04-channels', 'E04-feishu', 'COMP-01', 'COMP-02'],
      expectedSuites: ['architecture', 'compat', 'unit'],
    }
    assert.deepEqual(validateW2IcPrBody(valid, expectedOpts), [])

    // 1. Delete Scope summary section
    const noScope = valid.replace(/## Scope summary[\s\S]*?(?=## Gates table)/, '')
    assert.ok(
      validateW2IcPrBody(noScope, expectedOpts).some((v) => /missing required section: ## Scope summary/.test(v)),
      'must reject missing Scope summary section',
    )

    // 2. Delete host gate row from Gates table
    const noHostRow = valid.replace(/^\| `host` \(GitHub macOS.*$\n/m, '')
    assert.ok(
      validateW2IcPrBody(noHostRow, expectedOpts).some((v) => /Gates table missing required row: `host`/.test(v)),
      'must reject missing host gate row',
    )

    // 3. Delete COMP-02 blocker row from NOT_VERIFIED table
    const noComp02 = valid.replace(/^\| `COMP-02` \|.*$\n/m, '')
    assert.ok(
      validateW2IcPrBody(noComp02, expectedOpts).some((v) => /missing expected blocker row: COMP-02/.test(v)),
      'must reject missing COMP-02 blocker row',
    )

    // 4. Replace COMP-01 reason with TODO placeholder
    const todoReason = valid.replace(
      'pending host support matrix evidence manifest under artifacts/evidence/COMP-01/ (L6)',
      'TODO',
    )
    assert.ok(
      validateW2IcPrBody(todoReason, expectedOpts).some((v) => /placeholder or trivial reason/.test(v)),
      'must reject TODO placeholder in COMP-01 reason',
    )

    // 5. Replace supplementary table with TBD beneath its heading
    const tbdSup = valid.replace(
      /### Supplementary checks \(uncounted\)[\s\S]*?(?=## Gate changes)/,
      '### Supplementary checks (uncounted)\n\nTBD\n\n',
    )
    const tbdViolations = validateW2IcPrBody(tbdSup, expectedOpts)
    assert.ok(
      tbdViolations.some((v) => /Supplementary checks \(uncounted\) contains placeholder text/.test(v)) &&
        tbdViolations.some((v) => /Supplementary checks \(uncounted\) missing 4-column markdown table rows/.test(v)),
      'must reject TBD placeholder replacing supplementary table',
    )

    // 6. Truncate host gate row to 1 column ("| `host` (GitHub macOS, real DSH) |")
    const shortHostRow = valid.replace(/^\| `host` \(GitHub macOS.*$/m, '| `host` (GitHub macOS, real DSH) |')
    assert.ok(
      validateW2IcPrBody(shortHostRow, expectedOpts).some((v) => /Gates table row must have 4 columns/.test(v)),
      'must reject truncated 1-column host gate row',
    )

    // 7. Replace D300b audit row with "| TODO | TBD | FIXME |"
    const placeholderAuditRow = valid.replace(/^\| #218 \|.*$/m, '| TODO | TBD | FIXME |')
    const auditViolations = validateW2IcPrBody(placeholderAuditRow, expectedOpts)
    assert.ok(
      auditViolations.some((v) => /invalid PR cell/.test(v)) &&
        auditViolations.some((v) => /invalid Commit cell/.test(v)) &&
        auditViolations.some((v) => /placeholder Summary cell/.test(v)),
      'must reject placeholder D300b audit row',
    )

    // 8. Replace Acceptance matrix line with "- Acceptance matrix: TODO"
    const todoMatrix = valid.replace(/^- Acceptance matrix:.*$/m, '- Acceptance matrix: TODO')
    assert.ok(
      validateW2IcPrBody(todoMatrix, expectedOpts).some((v) => /missing valid Acceptance matrix path/.test(v)),
      'must reject placeholder Acceptance matrix line',
    )

    // 9. Replace COMP-02 artifact with TODO (and angle-bracket placeholder <path>)
    for (const badArtifact of ['TODO', '<artifact-path>']) {
      const badComp02Art = valid.replace(
        '`artifacts/evidence/COMP-02/2027-01-02T07-00-00Z/manifest.json`',
        badArtifact,
      )
      assert.ok(
        validateW2IcPrBody(badComp02Art, expectedOpts).some((v) => /invalid artifact cell for `COMP-02`/.test(v)),
        `must reject bad COMP-02 artifact "${badArtifact}"`,
      )
    }

    // 10. Replace populated supplementary row with empty-state row while requireSupplementaryRows=true
    const emptyReplacedSup = valid.replace(
      /^\| Public `@conductable\/api-v1`.*$/m,
      '| _none_ | — | — | No supplementary manifests present in this run |',
    )
    assert.ok(
      validateW2IcPrBody(emptyReplacedSup, { ...expectedOpts, requireSupplementaryRows: true }).some((v) =>
        /expected non-empty supplementary row/.test(v),
      ),
      'must reject empty supplementary table when source supplementary rows exist',
    )
  })

  it('Major 2 negative controls: refuses missing or inconsistent NOT_VERIFIED blocker data and only claims all-pass with affirmative passing matrix', () => {
    // 1. Omitted notVerifiedRows with NOT_VERIFIED=1 -> throws (never prints all-pass)
    const omittedInput = makeBaseW2Input({ evidenceCounts: { PASS: 0, NOT_VERIFIED: 1 } })
    delete omittedInput.notVerifiedRows
    assert.throws(
      () => renderIcPrBody(omittedInput),
      /notVerifiedRows must be provided explicitly/,
    )

    // 2. Empty notVerifiedRows=[] with NOT_VERIFIED=1 -> throws
    assert.throws(
      () => renderIcPrBody(makeBaseW2Input({ evidenceCounts: { PASS: 0, NOT_VERIFIED: 1 }, notVerifiedRows: [] })),
      /W2: NOT_VERIFIED=1 but notVerifiedRows is empty/,
    )

    // 3. PASS=0, NOT_VERIFIED=0, notVerifiedRows=[] -> throws (no affirmative passing evidence)
    assert.throws(
      () => renderIcPrBody(makeBaseW2Input({ evidenceCounts: { PASS: 0, NOT_VERIFIED: 0 }, notVerifiedRows: [] })),
      /cannot claim all Wave-2 criteria PASS/,
    )

    // 4. Up-to-date NOT_VERIFIED=0 contradicting non-empty notVerifiedRows -> throws
    assert.throws(
      () =>
        renderIcPrBody(
          makeBaseW2Input({
            evidenceCounts: { PASS: 10, NOT_VERIFIED: 0 },
            committedEvidenceStatus: 'up-to-date',
            notVerifiedRows: [{ testId: 'E01', artifact: '—', reason: 'owner input: D321 Claude re-login required' }],
          }),
        ),
      /contradicts 1 non-empty notVerifiedRows/,
    )

    // 5. Stale committed counts (NOT_VERIFIED=0) with fresh non-empty notVerifiedRows -> explicitly notes stale & not all pass
    const staleBody = renderIcPrBody(
      makeBaseW2Input({
        evidenceCounts: { PASS: 10, NOT_VERIFIED: 0 },
        committedEvidenceStatus: 'stale',
        notVerifiedRows: [{ testId: 'E01', artifact: '—', reason: 'owner input: D321 Claude re-login required' }],
      }),
    )
    assert.match(staleBody, /not all pass/)
    assert.doesNotMatch(staleBody, /All Wave-2 acceptance criteria are `W2: PASS`/)
    assert.match(staleBody, /\| `E01` \| — \| `owner input` \|/)

    // 6. Deduplicated test IDs (NOT_VERIFIED=2 across R01+R08, 1 unique testId E01) -> valid, never claims all pass
    const dedupBody = renderIcPrBody(
      makeBaseW2Input({
        evidenceCounts: { PASS: 10, NOT_VERIFIED: 2 },
        notVerifiedRows: [{ testId: 'E01', artifact: '—', reason: 'owner input: D321 Claude re-login required' }],
      }),
    )
    assert.deepEqual(validateW2IcPrBody(dedupBody, { expectedNotVerifiedTestIds: ['E01'] }), [])
    assert.doesNotMatch(dedupBody, /All Wave-2 acceptance criteria are `W2: PASS`/)

    // 7. Affirmative all-pass (PASS=48, NOT_VERIFIED=0, up-to-date, notVerifiedRows=[]) -> succeeds with all-pass row
    const allPassBody = renderIcPrBody(
      makeBaseW2Input({
        evidenceCounts: { PASS: 48, NOT_VERIFIED: 0 },
        committedEvidenceStatus: 'up-to-date',
        notVerifiedRows: [],
      }),
    )
    assert.deepEqual(validateW2IcPrBody(allPassBody), [])
    assert.match(allPassBody, /All Wave-2 acceptance criteria are `W2: PASS`/)

    // 8. Clearing final blocker on stale committed matrix (dry-run refresh) -> succeeds, emits refresh-required row, NEVER claims committed all-pass
    const staleClearedBody = renderIcPrBody(
      makeBaseW2Input({
        evidenceCounts: { PASS: 10, NOT_VERIFIED: 6 },
        freshEvidenceCounts: { PASS: 16, NOT_VERIFIED: 0 },
        committedEvidenceStatus: 'stale',
        notVerifiedRows: [],
      }),
    )
    assert.deepEqual(validateW2IcPrBody(staleClearedBody, { requireSupplementaryRows: true }), [])
    assert.match(staleClearedBody, /Fresh dry-run has 0 blockers; refresh committed/)
    assert.match(staleClearedBody, /W2: PASS=16/)
    assert.doesNotMatch(staleClearedBody, /All Wave-2 acceptance criteria are `W2: PASS`/)

    // 9. Missing committed matrix with fresh all-pass dry-run -> succeeds, emits refresh-required row, NEVER claims committed all-pass
    const missingClearedBody = renderIcPrBody(
      makeBaseW2Input({
        evidenceCounts: { PASS: 16, NOT_VERIFIED: 0 },
        freshEvidenceCounts: { PASS: 16, NOT_VERIFIED: 0 },
        committedEvidenceStatus: 'missing',
        notVerifiedRows: [],
      }),
    )
    assert.deepEqual(validateW2IcPrBody(missingClearedBody, { requireSupplementaryRows: true }), [])
    assert.match(missingClearedBody, /Fresh dry-run has 0 blockers; refresh committed/)
    assert.doesNotMatch(missingClearedBody, /All Wave-2 acceptance criteria are `W2: PASS`/)

    // 10. Stale dry-run where fresh counts still have NOT_VERIFIED=1 but notVerifiedRows=[] -> STILL throws
    assert.throws(
      () =>
        renderIcPrBody(
          makeBaseW2Input({
            evidenceCounts: { PASS: 10, NOT_VERIFIED: 6 },
            freshEvidenceCounts: { PASS: 15, NOT_VERIFIED: 1 },
            committedEvidenceStatus: 'stale',
            notVerifiedRows: [],
          }),
        ),
      /fresh dry-run reports W2: NOT_VERIFIED=1 but notVerifiedRows is empty/,
    )

    // 11. Exact repro without freshEvidenceCounts: stale committed matrix (6 blockers) + notVerifiedRows=[] succeeds cleanly
    const reproStale = renderIcPrBody(makeBaseW2Input({ committedEvidenceStatus: 'stale', notVerifiedRows: [] }))
    assert.deepEqual(validateW2IcPrBody(reproStale, { requireSupplementaryRows: true }), [])
    assert.doesNotMatch(reproStale, /All Wave-2 acceptance criteria are `W2: PASS`/)

    // 12. End-to-end dry-run artifact output via runW2IcBuild (pure in-memory adapter, zero git ops):
    //     committed W2-evidence.md is stale (1 NOT_VERIFIED), fresh evidence clears the final blocker (PASS=1, NOT_VERIFIED=0) ->
    //     dryRun=true writes W2-evidence.md and pr-body.md cleanly, while dryRun=false still refuses stale committed evidence.
    const tmp = mkdtempSync(join(tmpdir(), 'ic-build-w2-clear-final-'))
    try {
      const sha = '6da1f5e000000000000000000000000000000000'
      const evDir = join(tmp, 'artifacts/evidence')
      const outDir = join(tmp, 'artifacts/tmp/ic-w2')
      mkdirSync(join(evDir, 'COMP-01/2027-01-02T09-00-00Z'), { recursive: true })
      writeFileSync(
        join(evDir, 'COMP-01/2027-01-02T09-00-00Z/manifest.json'),
        JSON.stringify({
          requirement: 'R07',
          test: 'COMP-01',
          status: 'PASS',
          mode: 'deterministic',
          command: 'corepack pnpm test:compat',
          conductableCommit: sha,
          gitDirty: false,
          versions: { node: '24.21.0' },
          actual: {
            passedCases: 15,
            dshCliChecked: true,
            detectedDshCliVersion: '0.4.1-alpha.1',
            detectedCordisVersion: '4.3.1-alpha.1',
          },
        }),
      )
      const staleCommittedMd = [
        '# Wave-2 Integration Candidate — Acceptance Evidence',
        '| Acceptance Criterion | Test ID | Command | Latest Artifact | Status | Notes / Reason |',
        '| --- | --- | --- | --- | --- | --- |',
        '| Host support matrix alignment | `COMP-01` | `pnpm test:compat` | — | `W2: NOT_VERIFIED` | pending |',
      ].join('\n')
      const stubAdapter = {
        fetchBranches() {},
        revParse(ref) {
          if (ref === 'refs/remotes/origin/main') return 'fa88f9448e93c3bdff168e284be0330be9e97a19'
          return sha
        },
        verifyIntegrationPushCi: () => ({ ok: true, runId: 53272567770 }),
        diffStat: () => ' 1 file changed',
        listRemovedFromBase: () => [],
        listGateChangeCommits: () => [],
        listDirAtRef: (_sha, dir) => (dir === 'requirements' ? ['requirements/R07.yaml'] : []),
        readFileAtRef: (_sha, rel) => {
          if (rel === 'requirements/R07.yaml') {
            return 'id: R07\ntitle: "Compatibility"\nacceptance_tests: [COMP-01]\n'
          }
          if (rel === 'tests/suites.json') return JSON.stringify({ compat: ['tests/compat/**/*.test.ts'] })
          if (rel === 'tests/pending-gates.json') return '[]'
          if (rel === 'docs/delivery/W2-evidence.md') return staleCommittedMd
          return null
        },
        getParents: () => [],
        listChangedFiles: () => [],
      }

      const dryRes = runW2IcBuild({
        repoRoot: tmp,
        evidenceDir: evDir,
        outDir,
        dateStamp: '20270102',
        dryRun: true,
        adapter: /** @type {any} */ (stubAdapter),
      })
      assert.equal(dryRes.ok, true)
      assert.equal(existsSync(join(outDir, 'W2-evidence.md')), true)
      assert.equal(existsSync(join(outDir, 'pr-body.md')), true)
      const writtenEv = readFileSync(join(outDir, 'W2-evidence.md'), 'utf8')
      const writtenBody = readFileSync(join(outDir, 'pr-body.md'), 'utf8')
      assert.match(writtenEv, /\| `COMP-01` \| .* \| `W2: PASS` \|/)
      assert.match(writtenBody, /Fresh dry-run has 0 blockers; refresh committed/)
      assert.doesNotMatch(writtenBody, /All Wave-2 acceptance criteria are `W2: PASS`/)

      // Live mode (dryRun: false) MUST still refuse stale committed W2-evidence.md
      const liveRes = runW2IcBuild({
        repoRoot: tmp,
        evidenceDir: evDir,
        outDir,
        dateStamp: '20270102',
        dryRun: false,
        adapter: /** @type {any} */ (stubAdapter),
      })
      assert.equal(liveRes.ok, false)
      assert.match(liveRes.message, /refusing live IC assembly: docs\/delivery\/W2-evidence\.md is stale/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
