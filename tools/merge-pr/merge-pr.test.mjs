/**
 * Unit tests for `tools/merge-pr` with stubbed git/gh adapters (zero external deps).
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { runMergePr } from './index.mjs'

const HEAD_A = 'aaaaaaa000000000000000000000000000000000'
const MERGE_B = 'bbbbbbb000000000000000000000000000000000'
const BASE_TIP = 'ccccccc000000000000000000000000000000000'

function makeStubAdapter(overrides = {}) {
  const calls = []
  const basePr = {
    number: 57,
    state: 'OPEN',
    baseRefName: 'integration/m2',
    headRefName: 'lane/L10-pr-loop',
    headRefOid: HEAD_A,
    mergeable: 'MERGEABLE',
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
    getCommitTimestampMs() {
      return Date.parse('2027-01-01T01:50:00Z')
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
    // Conflict-free merge of integration/m2: empty remerge-diff -> pre-merge APPROVE on HEAD_A still counts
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

    // Non-empty remerge-diff (conflict resolved in merge) -> pre-merge APPROVE no longer counts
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
    assert.match(badRes.message, /no APPROVE verdict/)
  })

  it('counts first-line VERDICT: comments from dsh-claude-review and blocks on REQUEST-CHANGES (rule 3)', () => {
    // Org PR approved by codex-review3 review + claude-review first-line VERDICT: APPROVE comment -> OK
    const approvedStub = makeStubAdapter({
      pr: {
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
            body: `VERDICT: APPROVE\n\nClaude authz check passed on ${HEAD_A.slice(0, 7)}.`,
            createdAt: '2027-01-01T02:01:00Z',
          },
        ],
      },
    })
    assert.equal(runMergePr({ prNumber: 57, dryRun: true, adapter: approvedStub.adapter }).ok, true)

    // Same PR with VERDICT: REQUEST-CHANGES comment -> refused
    const blockedStub = makeStubAdapter({
      pr: {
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
            body: `VERDICT: REQUEST-CHANGES\n\nBlocker on ${HEAD_A.slice(0, 7)}.`,
            createdAt: '2027-01-01T02:01:00Z',
          },
        ],
      },
    })
    const blocked = runMergePr({ prNumber: 57, dryRun: true, adapter: blockedStub.adapter })
    assert.equal(blocked.ok, false)
    assert.match(blocked.message, /REQUEST-CHANGES/)
  })

  it('refuses with "coordinator merge" when gate/.github/api-v1 files changed (rule 4)', () => {
    for (const protectedFile of [
      'tests/suites.json',
      'tests/pending-gates.json',
      '.github/workflows/ci.yml',
      'tests/architecture/boundaries.test.ts',
      'packages/api-v1/src/index.ts',
    ]) {
      const stub = makeStubAdapter({ pr: { files: [protectedFile] } })
      const res = runMergePr({ prNumber: 57, dryRun: true, adapter: stub.adapter })
      assert.equal(res.ok, false, protectedFile)
      assert.match(res.message, /coordinator merge/, protectedFile)
    }
  })
})
