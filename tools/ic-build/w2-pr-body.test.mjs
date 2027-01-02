import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  buildW2IcPrBodyModel,
  classifyNotVerifiedBlocker,
  findPublicSafetyViolations,
  renderIcPrBody,
  renderW2IcPrBodyFromModel,
  validateW2IcPrBodyModel,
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

describe('tools/ic-build Wave-2 structured PR-body model & fail-closed validation (zero git ops)', () => {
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

  it('passes for populated supplementary rows, empty supplementary state, removedFromMain disclosure markup, and verbatim #77/#173 subjects, while keeping M2 unchanged', () => {
    // 1. Populated supplementary row + real #77 train/<batch-id> and #173 ic/w2-<date> subjects
    const withSup = renderIcPrBody(makeBaseW2Input())
    assert.deepEqual(findPublicSafetyViolations(withSup), [])
    assert.match(withSup, /COMP-02-SURFACE/)
    assert.match(withSup, /train\/<batch-id>/)
    assert.match(withSup, /ic\/w2-<date>/)

    // 2. Codex4 Major 1 positive control: removedFromMain emits <details>/<summary>/<code> disclosure markup cleanly
    const withRemoved = renderIcPrBody(makeBaseW2Input({ removedFromMain: ['docs/old.md', 'tests/compat/.gitkeep'] }))
    assert.match(withRemoved, /<details>/)
    assert.match(withRemoved, /- `docs\/old\.md`/)
    assert.deepEqual(findPublicSafetyViolations(withRemoved), [])

    // 3. Legitimate empty supplementary state
    const emptySup = renderIcPrBody(makeBaseW2Input({ supplementaryRows: [] }))
    assert.match(emptySup, /\| _none_ \| — \| — \| No supplementary manifests present in this run \|/)

    // 4. M2 output remains unchanged (no W2-only subsections, keeps origin/integration/m2)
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

  it('rejects missing sections, missing gate rows, invalid statuses/artifacts, and template placeholders in the structured model', () => {
    const baseModel = () => buildW2IcPrBodyModel(makeBaseW2Input())
    assert.deepEqual(validateW2IcPrBodyModel(baseModel()), [])

    // 1. Missing scope section
    const noScope = baseModel()
    noScope.scope = /** @type {any} */ (null)
    assert.ok(validateW2IcPrBodyModel(noScope).some((v) => /missing required section: scope/.test(v)))

    // 2. Placeholder in scope template field
    const badScope = baseModel()
    badScope.scope.mainBranch = '<branch>'
    assert.ok(validateW2IcPrBodyModel(badScope).some((v) => /scope\.mainBranch/.test(v)))

    // 3. Missing host gate row
    const noHost = baseModel()
    noHost.gates = noHost.gates.filter((g) => !g.name.startsWith('`host`'))
    assert.ok(validateW2IcPrBodyModel(noHost).some((v) => /gates missing required row: `host`/.test(v)))

    // 4. Incomplete/invalid gate row status
    const badGateStatus = baseModel()
    badGateStatus.gates[0].status = 'TODO'
    assert.ok(validateW2IcPrBodyModel(badGateStatus).some((v) => /invalid status/.test(v)))

    // 5. Placeholder in COMP-01 blocker reason
    const todoReason = baseModel()
    todoReason.evidence.notVerifiedRows[4].reason = 'TODO'
    assert.ok(validateW2IcPrBodyModel(todoReason).some((v) => /invalid or placeholder NOT_VERIFIED reason/.test(v)))

    // 6. Placeholder in COMP-02 artifact ("TODO" and "<artifact-path>")
    for (const badArt of ['TODO', '<artifact-path>']) {
      const m = baseModel()
      m.evidence.notVerifiedRows[5].artifact = badArt
      assert.ok(
        validateW2IcPrBodyModel(m).some((v) => /invalid artifact cell for COMP-02/.test(v)),
        `must reject bad COMP-02 artifact "${badArt}"`,
      )
    }

    // 7. Placeholder in evidenceDocRel
    const badMatrix = baseModel()
    badMatrix.evidence.evidenceDocRel = 'TODO'
    assert.ok(validateW2IcPrBodyModel(badMatrix).some((v) => /evidence\.evidenceDocRel invalid/.test(v)))

    // 8. Placeholder in supplementary row notes
    const badSup = baseModel()
    badSup.evidence.supplementaryRows[0].notes = 'TBD'
    assert.ok(validateW2IcPrBodyModel(badSup).some((v) => /supplementary row has invalid or placeholder notes/.test(v)))

    // 9. Placeholder D300b audit entry (PR=TODO, sha=TBD, summary=FIXME)
    const badAudit = baseModel()
    badAudit.gateChanges = [{ prNumber: 'TODO', sha: 'TBD', subject: 'FIXME' }]
    const auditViolations = validateW2IcPrBodyModel(badAudit)
    assert.ok(
      auditViolations.some((v) => /gateChanges invalid prNumber/.test(v)) &&
        auditViolations.some((v) => /gateChanges invalid commit sha/.test(v)) &&
        auditViolations.some((v) => /gateChanges invalid or placeholder summary/.test(v)),
    )

    // 10. Codex4 Major 2a: dropping COMP-02 via notVerifiedRows.pop() fails validation
    const poppedBlocker = baseModel()
    poppedBlocker.evidence.notVerifiedRows.pop()
    assert.ok(
      validateW2IcPrBodyModel(poppedBlocker).some((v) => /notVerifiedRows missing expected blocker ID: COMP-02/.test(v)),
      'must reject dropped COMP-02 blocker row',
    )

    // 11. Codex4 Major 2b: replacing populated supplementaryRows with [] fails validation
    const clearedSup = baseModel()
    clearedSup.evidence.supplementaryRows = []
    assert.ok(
      validateW2IcPrBodyModel(clearedSup).some((v) => /supplementaryRows missing expected check/.test(v)),
      'must reject clearing populated supplementaryRows',
    )

    // Rendering any invalid model throws
    assert.throws(() => renderW2IcPrBodyFromModel(badGateStatus), /Refusing W2 IC PR body/)
    assert.throws(() => renderW2IcPrBodyFromModel(poppedBlocker), /Refusing W2 IC PR body/)
    assert.throws(() => renderW2IcPrBodyFromModel(clearedSup), /Refusing W2 IC PR body/)
  })

  it('rejects missing/contradictory counts and blocker data (Codex4 Major 2 + earlier controls) while preserving stale/missing dry-run refresh', () => {
    // 1. Codex4 Major 2 repro A: absent NOT_VERIFIED count ({ PASS: 47 }) with notVerifiedRows: [] -> throws
    assert.throws(
      () =>
        renderIcPrBody(
          makeBaseW2Input({
            evidenceCounts: { PASS: 47 },
            notVerifiedRows: [],
          }),
        ),
      /committedCounts\.NOT_VERIFIED must be an explicit non-negative integer/,
    )

    // 2. Codex4 Major 2 repro B: up-to-date { PASS: 47, NOT_VERIFIED: 0 } contradicting freshEvidenceCounts { PASS: 47, NOT_VERIFIED: 1 } -> throws
    assert.throws(
      () =>
        renderIcPrBody(
          makeBaseW2Input({
            committedEvidenceStatus: 'up-to-date',
            evidenceCounts: { PASS: 47, NOT_VERIFIED: 0 },
            freshEvidenceCounts: { PASS: 47, NOT_VERIFIED: 1 },
            notVerifiedRows: [],
          }),
        ),
      /contradict fresh counts/,
    )

    // 3. Omitted notVerifiedRows with NOT_VERIFIED=1 -> throws
    const omittedInput = makeBaseW2Input({ evidenceCounts: { PASS: 0, NOT_VERIFIED: 1 } })
    delete omittedInput.notVerifiedRows
    assert.throws(
      () => renderIcPrBody(omittedInput),
      /notVerifiedRows must be provided explicitly/,
    )

    // 4. Empty notVerifiedRows=[] with NOT_VERIFIED=1 on up-to-date evidence -> throws
    assert.throws(
      () => renderIcPrBody(makeBaseW2Input({ evidenceCounts: { PASS: 0, NOT_VERIFIED: 1 }, notVerifiedRows: [] })),
      /W2: NOT_VERIFIED=1 but notVerifiedRows is empty/,
    )

    // 5. PASS=0, NOT_VERIFIED=0, notVerifiedRows=[] -> throws
    assert.throws(
      () => renderIcPrBody(makeBaseW2Input({ evidenceCounts: { PASS: 0, NOT_VERIFIED: 0 }, notVerifiedRows: [] })),
      /cannot claim all Wave-2 criteria PASS/,
    )

    // 6. Up-to-date NOT_VERIFIED=0 contradicting non-empty notVerifiedRows -> throws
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

    // 7. Stale committed counts (NOT_VERIFIED=0) with fresh non-empty notVerifiedRows -> explicitly notes stale & not all pass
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

    // 8. Affirmative all-pass (PASS=48, NOT_VERIFIED=0, up-to-date, notVerifiedRows=[], no pending gates) -> succeeds with all-pass row
    const allPassBody = renderIcPrBody(
      makeBaseW2Input({
        evidenceCounts: { PASS: 48, NOT_VERIFIED: 0 },
        committedEvidenceStatus: 'up-to-date',
        notVerifiedRows: [],
      }),
    )
    assert.match(allPassBody, /All Wave-2 acceptance criteria are `W2: PASS`/)

    // 8b. Codex4 Major 1a: pendingGates=['compat'] MUST prevent all-pass even when PASS=48, NOT_VERIFIED=0, notVerifiedRows=[]
    const pendingGateBody = renderIcPrBody(
      makeBaseW2Input({
        evidenceCounts: { PASS: 48, NOT_VERIFIED: 0 },
        committedEvidenceStatus: 'up-to-date',
        notVerifiedRows: [],
        pendingGates: ['compat'],
      }),
    )
    assert.doesNotMatch(pendingGateBody, /All Wave-2 acceptance criteria are `W2: PASS`/)
    assert.match(pendingGateBody, /Not all pass: required gate\(s\) remain pending\/NOT_VERIFIED \(`compat`\)/)

    // 8c. Codex4 Major 1b: mutating committedEvidenceStatus to 'stale' on a pre-built model MUST NOT trust cached allPass=true
    const mutatedModel = buildW2IcPrBodyModel(
      makeBaseW2Input({
        evidenceCounts: { PASS: 48, NOT_VERIFIED: 0 },
        committedEvidenceStatus: 'up-to-date',
        notVerifiedRows: [],
      }),
    )
    assert.equal(mutatedModel.evidence.allPass, true)
    mutatedModel.evidence.committedEvidenceStatus = 'stale'
    const mutatedBody = renderW2IcPrBodyFromModel(mutatedModel)
    assert.doesNotMatch(mutatedBody, /All Wave-2 acceptance criteria are `W2: PASS`/)
    assert.match(mutatedBody, /Fresh dry-run has 0 blockers; refresh committed/)

    // 9. Clearing final blocker on stale or missing committed matrix -> succeeds, emits refresh-required row, NEVER claims committed all-pass
    //    and missing matrix labels counts as fresh dry-run (not "from committed")
    for (const st of ['stale', 'missing']) {
      const cleared = renderIcPrBody(
        makeBaseW2Input({
          evidenceCounts: { PASS: 10, NOT_VERIFIED: 6 },
          freshEvidenceCounts: { PASS: 16, NOT_VERIFIED: 0 },
          committedEvidenceStatus: st,
          notVerifiedRows: [],
        }),
      )
      assert.match(cleared, /Fresh dry-run has 0 blockers; refresh committed/)
      assert.doesNotMatch(cleared, /All Wave-2 acceptance criteria are `W2: PASS`/)
      if (st === 'missing') {
        assert.match(cleared, /from fresh dry-run on `integration\/w2@/)
        assert.doesNotMatch(cleared, /from committed `integration\/w2@/)
      }
    }

    // 10. End-to-end dry-run artifact output via runW2IcBuild (pure in-memory adapter, zero git ops):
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
        listRemovedFromBase: () => ['docs/old.md'],
        listGateChangeCommits: () => [
          {
            sha: 'f1866c7000000000000000000000000000000000',
            prNumber: '77',
            subject: 'feat(merge-pr): batched train/<batch-id> merge train with bisection and PR-level host:SKIPPED (#77)',
          },
        ],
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
      const writtenBody = readFileSync(join(outDir, 'pr-body.md'), 'utf8')
      assert.match(writtenBody, /Fresh dry-run has 0 blockers; refresh committed/)
      assert.match(writtenBody, /- `docs\/old\.md`/)
      assert.match(writtenBody, /train\/<batch-id>/)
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
