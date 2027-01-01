/**
 * Unit tests for `tools/merge-pr` with stubbed git/gh adapters (zero external deps).
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { runMergePr } from './index.mjs'

const HEAD_A = 'aaaaaaa000000000000000000000000000000000'
const MERGE_B = 'bbbbbbb000000000000000000000000000000000'
const BASE_TIP = 'ccccccc000000000000000000000000000000000'
const OLD_PARENT = '9999999000000000000000000000000000000000'

function makeStubAdapter(overrides = {}) {
  const calls = []
  const basePr = {
    number: 57,
    state: 'OPEN',
    baseRefName: 'integration/m2',
    headRefName: 'lane/L10-pr-loop',
    headRefOid: HEAD_A,
    mergeable: 'MERGEABLE',
    body: 'Clean PR body.',
    files: ['tools/pr-loop/index.mjs'],
    reviews: [
      {
        author: { login: 'windingwind' },
        state: 'COMMENTED',
        body: 'dsh-codex-review4\nVERDICT: APPROVE',
        commit: { oid: HEAD_A },
        submittedAt: '2027-01-01T02:00:00Z',
      },
    ],
    comments: [],
    checks: [
      { name: 'checks', conclusion: 'SUCCESS' },
      { name: 'host', conclusion: 'SUCCESS' },
      { name: 'main-via-pr', conclusion: 'SKIPPED' },
    ],
  }

  const adapter = {
    fetch(n) {
      calls.push(['fetch', n])
    },
    isAncestor(anc, desc) {
      calls.push(['isAncestor', anc, desc])
      return true
    },
    getParents(sha) {
      calls.push(['getParents', sha])
      return []
    },
    getRemergeDiff(sha) {
      calls.push(['getRemergeDiff', sha])
      return ''
    },
    viewPr() {
      return { ...basePr, ...overrides.pr }
    },
    updateBranch(n) {
      calls.push(['updateBranch', n])
    },
    mergePr(n, head) {
      calls.push(['mergePr', n, head])
    },
    ...overrides.methods,
  }
  return { adapter, calls }
}

describe('tools/merge-pr', () => {
  it('merges cleanly when all 4 guards pass and supports --dry-run without merging', () => {
    const dryStub = makeStubAdapter()
    const dry = runMergePr({ prNumber: 57, dryRun: true, adapter: dryStub.adapter })
    assert.equal(dry.ok, true)
    assert.equal(dry.action, 'dry-run-merge')
    assert.equal(dryStub.calls.some((c) => c[0] === 'mergePr'), false)

    const liveStub = makeStubAdapter()
    const live = runMergePr({ prNumber: 57, dryRun: false, adapter: liveStub.adapter })
    assert.equal(live.ok, true)
    assert.equal(live.action, 'merged')
    assert.deepEqual(
      liveStub.calls.find((c) => c[0] === 'mergePr'),
      ['mergePr', 57, HEAD_A],
    )
  })

  it('calls gh pr update-branch and exits "updated, wait for CI" when behind origin/integration/m2 (rule 1)', () => {
    const stub = makeStubAdapter({
      methods: {
        isAncestor: () => false,
      },
    })
    const res = runMergePr({ prNumber: 57, dryRun: false, adapter: stub.adapter })
    assert.equal(res.ok, false)
    assert.equal(res.action, 'updated')
    assert.equal(res.message, 'updated, wait for CI')
    assert.equal(stub.calls.some((c) => c[0] === 'updateBranch'), true)
    assert.equal(stub.calls.some((c) => c[0] === 'mergePr'), false)
  })

  it('refuses when required checks (checks/host) are missing or failing (rule 2)', () => {
    const stub = makeStubAdapter({
      pr: {
        checks: [
          { name: 'checks', conclusion: 'SUCCESS' },
          { name: 'host', conclusion: 'FAILURE' },
        ],
      },
    })
    const res = runMergePr({ prNumber: 57, adapter: stub.adapter })
    assert.equal(res.ok, false)
    assert.equal(res.action, 'refused')
    assert.match(res.message, /host:FAILURE/)
  })

  it('honors conflict-free sync-merge exception (empty --remerge-diff) and rejects conflicted sync merges (rule 3)', () => {
    const cleanMerge = makeStubAdapter({
      pr: { headRefOid: MERGE_B },
      methods: {
        getParents: (sha) => (sha === MERGE_B ? [HEAD_A, BASE_TIP] : []),
        getRemergeDiff: () => '',
        isAncestor: () => true,
      },
    })
    const okRes = runMergePr({ prNumber: 57, dryRun: true, adapter: cleanMerge.adapter })
    assert.equal(okRes.ok, true)
    assert.equal(okRes.action, 'dry-run-merge')

    const conflictedMerge = makeStubAdapter({
      pr: { headRefOid: MERGE_B },
      methods: {
        getParents: (sha) => (sha === MERGE_B ? [HEAD_A, BASE_TIP] : []),
        getRemergeDiff: () => 'diff --git a/foo b/foo\n+resolved conflict',
        isAncestor: () => true,
      },
    })
    const badRes = runMergePr({ prNumber: 57, dryRun: true, adapter: conflictedMerge.adapter })
    assert.equal(badRes.ok, false)
    assert.equal(badRes.action, 'refused')
    assert.match(badRes.message, /stale-verdict/)
  })

  it('keeps asked reviewers across history and requires Codex + Claude with explicit attribution and exact SHA (Majors 2 & 3)', () => {
    // (a) review3 REQUEST-CHANGES on non-equivalent parent + review4 APPROVE on head -> refused
    const droppedReviewer = makeStubAdapter({
      pr: {
        reviews: [
          {
            author: { login: 'windingwind' },
            state: 'COMMENTED',
            body: 'dsh-codex-review3\nVERDICT: REQUEST-CHANGES',
            commit: { oid: OLD_PARENT },
            submittedAt: '2027-01-01T01:50:00Z',
          },
          {
            author: { login: 'windingwind' },
            state: 'COMMENTED',
            body: 'dsh-codex-review4\nVERDICT: APPROVE',
            commit: { oid: HEAD_A },
            submittedAt: '2027-01-01T02:00:00Z',
          },
        ],
      },
    })
    const r1 = runMergePr({ prNumber: 57, dryRun: true, adapter: droppedReviewer.adapter })
    assert.equal(r1.ok, false)
    assert.match(r1.message, /dsh-codex-review3:REQUEST-CHANGES/)

    // (b) packages/agent-tools with only Claude verdict comment and zero Codex review -> refused
    const missingCodex = makeStubAdapter({
      pr: {
        headRefName: 'lane/L5-agent-tools',
        files: ['packages/agent-tools/src/index.ts'],
        reviews: [],
        comments: [
          {
            author: { login: 'windingwind' },
            body: `VERDICT: APPROVE\n\ndsh-claude-review checked ${HEAD_A.slice(0, 7)}.`,
            createdAt: '2027-01-01T02:01:00Z',
          },
        ],
      },
    })
    const r2 = runMergePr({ prNumber: 57, dryRun: true, adapter: missingCodex.adapter })
    assert.equal(r2.ok, false)
    assert.match(r2.message, /dsh-codex-review3:no-verdict/)

    // (c) Sole comment "VERDICT: APPROVE" mentioning wrong SHA 1234567 -> refused (never time alone)
    const wrongShaComment = makeStubAdapter({
      pr: {
        reviews: [],
        comments: [
          {
            author: { login: 'windingwind' },
            body: 'VERDICT: APPROVE\n\ndsh-codex-review4 reviewed 1234567.',
            createdAt: '2027-01-01T02:01:00Z',
          },
        ],
      },
    })
    const r3 = runMergePr({ prNumber: 57, dryRun: true, adapter: wrongShaComment.adapter })
    assert.equal(r3.ok, false)
    assert.match(r3.message, /stale-verdict/)

    // (d) Valid both Codex + Claude (explicitly attributed with matching SHA) -> OK
    const bothApproved = makeStubAdapter({
      pr: {
        headRefName: 'lane/L5-org-fix',
        files: ['packages/organization/src/domain/authority.ts'],
        reviews: [
          {
            author: { login: 'windingwind' },
            state: 'COMMENTED',
            body: 'dsh-codex-review3\nVERDICT: APPROVE',
            commit: { oid: HEAD_A },
            submittedAt: '2027-01-01T02:00:00Z',
          },
        ],
        comments: [
          {
            author: { login: 'windingwind' },
            body: `VERDICT: APPROVE\n\ndsh-claude-review checked ${HEAD_A.slice(0, 7)}.`,
            createdAt: '2027-01-01T02:01:00Z',
          },
        ],
      },
    })
    assert.equal(runMergePr({ prNumber: 57, dryRun: true, adapter: bothApproved.adapter }).ok, true)
  })

  it('refuses coordinator-only files (incl. scripts/architecture/) and non-integration/m2 base (Major 1 & rule 4)', () => {
    for (const protectedFile of [
      'tests/suites.json',
      'tests/pending-gates.json',
      '.github/workflows/ci.yml',
      'tests/architecture/boundaries.test.ts',
      'scripts/architecture/import-scanner.ts',
      'packages/api-v1/src/index.ts',
    ]) {
      const stub = makeStubAdapter({ pr: { files: [protectedFile] } })
      const res = runMergePr({ prNumber: 57, dryRun: true, adapter: stub.adapter })
      assert.equal(res.ok, false, protectedFile)
      assert.match(res.message, /coordinator merge/, protectedFile)
    }

    const mainBase = makeStubAdapter({ pr: { baseRefName: 'main' } })
    const resMain = runMergePr({ prNumber: 57, dryRun: true, baseBranch: 'main', adapter: mainBase.adapter })
    assert.equal(resMain.ok, false)
    assert.match(resMain.message, /coordinator merge/)
  })

  it('enforces lane ownership and blocks unresolved NEED: lines unless explicitly confirmed (Major 4)', () => {
    // Out-of-ownership file on lane/L10-merge-pr
    const outOfScope = makeStubAdapter({
      pr: {
        headRefName: 'lane/L10-merge-pr',
        files: ['packages/session/src/index.ts'],
      },
    })
    const rScope = runMergePr({ prNumber: 57, dryRun: true, adapter: outOfScope.adapter })
    assert.equal(rScope.ok, false)
    assert.match(rScope.message, /lane ownership violation/)

    // Unresolved NEED: in body
    const withNeed = makeStubAdapter({
      pr: { body: 'Summary\nNEED: coordinator decision pending' },
    })
    const rNeed = runMergePr({ prNumber: 57, dryRun: true, adapter: withNeed.adapter })
    assert.equal(rNeed.ok, false)
    assert.match(rNeed.message, /unresolved NEED:/)

    // Confirmed resolved NEED: passes
    const rConfirmed = runMergePr({
      prNumber: 57,
      dryRun: true,
      confirmNeedsResolved: true,
      adapter: withNeed.adapter,
    })
    assert.equal(rConfirmed.ok, true)
  })

  it('rejects untrusted commenter verdicts, keeps ambiguous REQUEST-CHANGES blocking, refuses unknown lanes, and allows L4 provider-dsh contract test (Round-2 Majors 1-2 + Minor)', () => {
    // 1. Unrelated user and similar-login (dsh-codex-review4-copy) VERDICT: APPROVE comments
    //    must NOT approve a single-reviewer PR; exact login dsh-codex-review4 DOES approve it.
    for (const untrustedLogin of ['unrelated-user', 'dsh-codex-review4-copy']) {
      const untrustedStub = makeStubAdapter({
        pr: {
          reviews: [],
          comments: [
            {
              author: { login: untrustedLogin },
              body: `VERDICT: APPROVE\nhead ${HEAD_A.slice(0, 7)}`,
              createdAt: '2027-01-01T02:01:00Z',
            },
          ],
        },
      })
      const rUntrusted = runMergePr({ prNumber: 57, dryRun: true, adapter: untrustedStub.adapter })
      assert.equal(rUntrusted.ok, false, untrustedLogin)
      assert.match(rUntrusted.message, /no-verdict/, untrustedLogin)
    }

    const exactLoginStub = makeStubAdapter({
      pr: {
        reviews: [],
        comments: [
          {
            author: { login: 'dsh-codex-review4' },
            body: `VERDICT: APPROVE\nhead ${HEAD_A.slice(0, 7)}`,
            createdAt: '2027-01-01T02:01:00Z',
          },
        ],
      },
    })
    const rExact = runMergePr({ prNumber: 57, dryRun: true, adapter: exactLoginStub.adapter })
    assert.equal(rExact.ok, true)
    assert.equal(rExact.action, 'dry-run-merge')

    // 1b. Single-reviewer PR with REQUEST-CHANGES from dsh-codex-review4 followed by a windingwind
    //     comment naming unrecognized reviewer tokens (suffix or prefix) must NOT fall back to
    //     the single-reviewer default; exact handle dsh-codex-review4 DOES clear it.
    for (const fakeHandle of ['dsh-codex-review4-copy', 'copy-dsh-codex-review4']) {
      const singleCopyStub = makeStubAdapter({
        pr: {
          headRefName: 'lane/L10-tool',
          files: ['tools/foo.ts'],
          reviews: [
            {
              author: { login: 'dsh-codex-review4' },
              state: 'COMMENTED',
              body: 'VERDICT: REQUEST-CHANGES',
              commit: { oid: HEAD_A },
              submittedAt: '2027-01-01T02:00:00Z',
            },
          ],
          comments: [
            {
              author: { login: 'windingwind' },
              body: `VERDICT: APPROVE\n${fakeHandle} head ${HEAD_A.slice(0, 7)}`,
              createdAt: '2027-01-01T02:01:00Z',
            },
          ],
        },
      })
      const rSingleCopy = runMergePr({ prNumber: 57, dryRun: true, adapter: singleCopyStub.adapter })
      assert.equal(rSingleCopy.ok, false, fakeHandle)
      assert.match(rSingleCopy.message, /REQUEST-CHANGES/, fakeHandle)
    }

    const singleExactStub = makeStubAdapter({
      pr: {
        headRefName: 'lane/L10-tool',
        files: ['tools/foo.ts'],
        reviews: [
          {
            author: { login: 'dsh-codex-review4' },
            state: 'COMMENTED',
            body: 'VERDICT: REQUEST-CHANGES',
            commit: { oid: HEAD_A },
            submittedAt: '2027-01-01T02:00:00Z',
          },
        ],
        comments: [
          {
            author: { login: 'windingwind' },
            body: `VERDICT: APPROVE\ndsh-codex-review4 head ${HEAD_A.slice(0, 7)}`,
            createdAt: '2027-01-01T02:01:00Z',
          },
        ],
      },
    })
    const rSingleExact = runMergePr({ prNumber: 57, dryRun: true, adapter: singleExactStub.adapter })
    assert.equal(rSingleExact.ok, true)
    assert.equal(rSingleExact.action, 'dry-run-merge')

    // 2. Unnamed windingwind APPROVE must NOT clear a prior unnamed windingwind REQUEST-CHANGES,
    //    while newer explicit approvals from ALL required reviewers DO clear it.
    const ambiguousReviews = [
      {
        author: { login: 'windingwind' },
        state: 'COMMENTED',
        body: 'dsh-codex-review3\nVERDICT: APPROVE',
        commit: { oid: HEAD_A },
        submittedAt: '2027-01-01T02:00:00Z',
      },
      {
        author: { login: 'windingwind' },
        state: 'COMMENTED',
        body: 'dsh-claude-review\nVERDICT: APPROVE',
        commit: { oid: HEAD_A },
        submittedAt: '2027-01-01T02:01:00Z',
      },
      {
        author: { login: 'windingwind' },
        state: 'COMMENTED',
        body: 'VERDICT: REQUEST-CHANGES',
        commit: { oid: HEAD_A },
        submittedAt: '2027-01-01T02:02:00Z',
      },
      {
        author: { login: 'windingwind' },
        state: 'COMMENTED',
        body: 'VERDICT: APPROVE',
        commit: { oid: HEAD_A },
        submittedAt: '2027-01-01T02:03:00Z',
      },
    ]
    const ambiguousClear = makeStubAdapter({
      pr: {
        headRefName: 'lane/L5-tools',
        files: ['packages/agent-tools/src/index.ts'],
        reviews: ambiguousReviews,
      },
    })
    const rAmbig = runMergePr({ prNumber: 57, dryRun: true, adapter: ambiguousClear.adapter })
    assert.equal(rAmbig.ok, false)
    assert.match(rAmbig.message, /unattributed REQUEST-CHANGES/)

    const partialHandleReapproved = makeStubAdapter({
      pr: {
        headRefName: 'lane/L5-tools',
        files: ['packages/agent-tools/src/index.ts'],
        reviews: [
          ...ambiguousReviews,
          {
            author: { login: 'windingwind' },
            state: 'COMMENTED',
            body: 'dsh-codex-review3-copy\nVERDICT: APPROVE',
            commit: { oid: HEAD_A },
            submittedAt: '2027-01-01T02:04:00Z',
          },
          {
            author: { login: 'windingwind' },
            state: 'COMMENTED',
            body: 'dsh-claude-review-copy\nVERDICT: APPROVE',
            commit: { oid: HEAD_A },
            submittedAt: '2027-01-01T02:05:00Z',
          },
        ],
      },
    })
    const rPartial = runMergePr({ prNumber: 57, dryRun: true, adapter: partialHandleReapproved.adapter })
    assert.equal(rPartial.ok, false)
    assert.match(rPartial.message, /unattributed REQUEST-CHANGES/)

    const explicitReapproved = makeStubAdapter({
      pr: {
        headRefName: 'lane/L5-tools',
        files: ['packages/agent-tools/src/index.ts'],
        reviews: [
          ...ambiguousReviews,
          {
            author: { login: 'windingwind' },
            state: 'COMMENTED',
            body: 'dsh-codex-review3\nVERDICT: APPROVE',
            commit: { oid: HEAD_A },
            submittedAt: '2027-01-01T02:04:00Z',
          },
          {
            author: { login: 'windingwind' },
            state: 'COMMENTED',
            body: 'dsh-claude-review\nVERDICT: APPROVE',
            commit: { oid: HEAD_A },
            submittedAt: '2027-01-01T02:05:00Z',
          },
        ],
      },
    })
    const rReapproved = runMergePr({ prNumber: 57, dryRun: true, adapter: explicitReapproved.adapter })
    assert.equal(rReapproved.ok, true)
    assert.equal(rReapproved.action, 'dry-run-merge')

    // 3. Unknown lane number (lane/L99-other) and unrecognized branch format must be refused
    for (const badBranch of ['lane/L99-other', 'feat/random-branch']) {
      const unknownLane = makeStubAdapter({ pr: { headRefName: badBranch } })
      const rBad = runMergePr({ prNumber: 57, dryRun: true, adapter: unknownLane.adapter })
      assert.equal(rBad.ok, false, badBranch)
      assert.match(rBad.message, /unknown lane branch/, badBranch)
    }

    // 4. L4 documented path tests/contracts/provider-dsh.test.ts is allowed on lane/L4-provider-dsh
    const l4Contract = makeStubAdapter({
      pr: {
        headRefName: 'lane/L4-provider-dsh',
        files: ['tests/contracts/provider-dsh.test.ts'],
        reviews: [
          {
            author: { login: 'windingwind' },
            state: 'COMMENTED',
            body: 'dsh-codex-review4\nVERDICT: APPROVE',
            commit: { oid: HEAD_A },
            submittedAt: '2027-01-01T02:00:00Z',
          },
        ],
      },
    })
    assert.equal(runMergePr({ prNumber: 57, dryRun: true, adapter: l4Contract.adapter }).ok, true)
  })
})
