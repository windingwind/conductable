import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  classifyNotVerifiedBlocker,
  findPublicSafetyViolations,
  renderIcPrBody,
  validateW2IcPrBody,
} from './index.mjs'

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
    gateChanges: [{ sha: '091c867000000000000000000000000000000000', prNumber: '218', subject: 'tools(merge-pr): add docs/install/' }],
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
        tbdViolations.some((v) => /Supplementary checks \(uncounted\) missing markdown table rows/.test(v)),
      'must reject TBD placeholder replacing supplementary table',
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
  })
})
