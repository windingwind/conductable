/**
 * Unit tests for the batched + bisecting merge train (`tools/merge-pr/batch.mjs`).
 * Zero external dependencies.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { runBatchMergeTrain } from './batch.mjs'
import { acquireTrainLock, evaluateChecks } from './index.mjs'

function makePr(number, overrides = {}) {
  const head = `${String(number).padStart(7, '0')}${'a'.repeat(33)}`
  return {
    number,
    state: 'OPEN',
    baseRefName: 'integration/m2',
    headRefName: `lane/L10-pr-${number}`,
    headRefOid: head,
    mergeable: 'MERGEABLE',
    body: `PR #${number}`,
    files: [`tools/merge-pr/file-${number}.mjs`],
    reviews: [
      {
        author: { login: 'dsh-codex-review4' },
        state: 'COMMENTED',
        body: 'VERDICT: APPROVE',
        commit: { oid: head },
        submittedAt: '2027-01-01T02:00:00Z',
      },
    ],
    comments: [],
    checks: [
      { name: 'checks', status: 'COMPLETED', conclusion: 'SUCCESS' },
      { name: 'gates (test:integration)', status: 'COMPLETED', conclusion: 'SUCCESS' },
      { name: 'api-diff', status: 'COMPLETED', conclusion: 'SUCCESS' },
      { name: 'secret-scan', status: 'COMPLETED', conclusion: 'SUCCESS' },
      { name: 'host', status: 'COMPLETED', conclusion: 'SKIPPED' },
      { name: 'main-via-pr', status: 'COMPLETED', conclusion: 'SKIPPED' },
    ],
    ...overrides,
  }
}

describe('tools/merge-pr batched merge train', () => {
  it('treats PR-level host:SKIPPED as satisfied, rejects red host, and requires host SUCCESS on train tips', () => {
    const skippedHost = [
      { name: 'checks', status: 'COMPLETED', conclusion: 'SUCCESS' },
      { name: 'host', status: 'COMPLETED', conclusion: 'SKIPPED' },
    ]
    assert.equal(evaluateChecks(skippedHost, { allowSkippedHost: true }).ok, true)
    assert.equal(evaluateChecks(skippedHost, { allowSkippedHost: false }).ok, false)

    const redHost = [
      { name: 'checks', status: 'COMPLETED', conclusion: 'SUCCESS' },
      { name: 'host', status: 'COMPLETED', conclusion: 'FAILURE' },
    ]
    assert.equal(evaluateChecks(redHost, { allowSkippedHost: true }).ok, false)
  })

  it('batches green+approved PRs onto train/<batch-id>, tests once, merges in queue order, deletes remote branch, and releases lock', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'merge-train-batch-ok-'))
    const lockDir = join(tmp, 'merge-train.lock')
    const prs = new Map([
      [10, makePr(10)],
      [11, makePr(11, { checks: [{ name: 'checks', conclusion: 'SUCCESS' }, { name: 'host', conclusion: 'SUCCESS' }] })],
      [12, makePr(12)],
    ])
    const mergedCalls = []
    const deletedBranches = []
    let pollCount = 0
    let baseSha = 'base000000000000000000000000000000000000'
    let seq = 0

    const adapter = {
      fetch() {},
      viewPr: (n) => prs.get(n),
      isAncestor: () => true,
      getParents: () => [],
      getRemergeDiff: () => '',
      listOpenPrNumbers: () => [10, 11, 12],
      getBaseSha: () => baseSha,
      combineAndPush({ batchId, prs: batch }) {
        return {
          branchName: `train/${batchId}`,
          combinedHead: `comb${batchId.padEnd(36, '0').slice(0, 36)}`,
          treeSha: 'tree111111111111111111111111111111111111',
          merged: batch,
          conflicted: [],
        }
      },
      getTrainRunStatus() {
        pollCount += 1
        return pollCount === 1
          ? { state: 'pending', detail: 'pending=[host:IN_PROGRESS]' }
          : { state: 'passed', detail: 'all jobs including host succeeded' }
      },
      deleteRemoteBranch: (b) => deletedBranches.push(b),
      mergePr(n, head) {
        mergedCalls.push([n, head])
        baseSha = `after-${n}`.padEnd(40, '0')
      },
      notifyLane() {},
    }

    try {
      const res = await runBatchMergeTrain({
        lockDir,
        ciPollMs: 10,
        sleep: async () => {},
        log: () => {},
        makeBatchId: () => `b${++seq}`,
        adapter,
      })
      assert.equal(res.ok, true)
      assert.deepEqual(
        mergedCalls,
        [
          [10, prs.get(10).headRefOid],
          [11, prs.get(11).headRefOid],
          [12, prs.get(12).headRefOid],
        ],
      )
      assert.deepEqual(deletedBranches, ['train/b1'])
      assert.equal(pollCount, 2)

      // Lock released
      const nextLock = await acquireTrainLock({ label: 'after-batch', lockDir, log: () => {} })
      nextLock.release()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('bisects on red CI, merges healthy PRs, evicts the culprit, and notifies its lane', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'merge-train-bisect-'))
    const lockDir = join(tmp, 'merge-train.lock')
    const prs = new Map([
      [10, makePr(10, { headRefName: 'lane/L10-a' })],
      [11, makePr(11, { headRefName: 'lane/L10-b' })],
      [12, makePr(12, { headRefName: 'lane/L7-culprit', files: ['tests/e2e/foo.test.ts'] })],
      [13, makePr(13, { headRefName: 'lane/L10-d' })],
    ])
    const testedBatches = []
    const mergedNumbers = []
    const notifications = []
    const deletedBranches = []
    let baseSha = 'base000000000000000000000000000000000000'
    let seq = 0

    const adapter = {
      fetch() {},
      viewPr: (n) => prs.get(n),
      isAncestor: () => true,
      getParents: () => [],
      getRemergeDiff: () => '',
      listOpenPrNumbers: () => [10, 11, 12, 13],
      getBaseSha: () => baseSha,
      combineAndPush({ batchId, prs: batch }) {
        testedBatches.push(batch.map((p) => p.number))
        return {
          branchName: `train/${batchId}`,
          combinedHead: `comb${batchId.padEnd(36, '0').slice(0, 36)}`,
          treeSha: 'tree',
          merged: batch,
          conflicted: [],
        }
      },
      getTrainRunStatus({ branchName }) {
        const idx = Number(branchName.replace('train/b', '')) - 1
        const batchNums = testedBatches[idx] ?? []
        return batchNums.includes(12)
          ? { state: 'failed', detail: 'failed=[host:FAILURE]' }
          : { state: 'passed', detail: 'all jobs succeeded' }
      },
      deleteRemoteBranch: (b) => deletedBranches.push(b),
      mergePr(n) {
        mergedNumbers.push(n)
        baseSha = `after-${n}`.padEnd(40, '0')
      },
      notifyLane(session, msg) {
        notifications.push({ session, msg })
      },
    }

    try {
      const res = await runBatchMergeTrain({
        lockDir,
        ciPollMs: 10,
        sleep: async () => {},
        log: () => {},
        makeBatchId: () => `b${++seq}`,
        adapter,
      })
      assert.equal(res.ok, false)
      assert.deepEqual(testedBatches, [[10, 11, 12, 13], [10, 11], [12, 13], [12], [13]])
      assert.deepEqual(mergedNumbers, [10, 11, 13])
      assert.deepEqual(
        res.evicted.map((e) => e.number),
        [12],
      )
      assert.equal(notifications.length, 1)
      assert.equal(notifications[0].session, 'dsh-gem-7')
      assert.match(notifications[0].msg, /evicted PR #12/)
      assert.equal(deletedBranches.length, 5)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('evicts conflicting PRs during combine, skips unapproved PRs, and aborts if base drifts during CI', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'merge-train-edge-'))
    const lockDir = join(tmp, 'merge-train.lock')
    const prs = new Map([
      [20, makePr(20, { headRefName: 'lane/L10-ok' })],
      [21, makePr(21, { headRefName: 'lane/L9-conflict', files: ['tests/probes/foo.ts'] })],
      [22, makePr(22, { reviews: [] })], // unapproved -> skipped
    ])
    const notifications = []
    const mergedNumbers = []
    let baseSha = 'base000000000000000000000000000000000000'

    const adapter = {
      fetch() {},
      viewPr: (n) => prs.get(n),
      isAncestor: () => true,
      getParents: () => [],
      getRemergeDiff: () => '',
      listOpenPrNumbers: () => [20, 21, 22],
      getBaseSha: () => baseSha,
      combineAndPush({ batchId, prs: batch }) {
        return {
          branchName: `train/${batchId}`,
          combinedHead: 'comb000000000000000000000000000000000000',
          treeSha: 'tree',
          merged: batch.filter((p) => p.number !== 21),
          conflicted: batch
            .filter((p) => p.number === 21)
            .map((pr) => ({ pr, files: ['tests/probes/foo.ts'], reason: 'merge conflict on tests/probes/foo.ts' })),
        }
      },
      getTrainRunStatus: () => ({ state: 'passed', detail: 'ok' }),
      deleteRemoteBranch() {},
      mergePr: (n) => mergedNumbers.push(n),
      notifyLane: (session, msg) => notifications.push({ session, msg }),
    }

    try {
      const res = await runBatchMergeTrain({
        lockDir,
        ciPollMs: 10,
        sleep: async () => {},
        log: () => {},
        makeBatchId: () => 'c1',
        adapter,
      })
      assert.deepEqual(mergedNumbers, [20])
      assert.deepEqual(
        res.skipped.map((s) => s.number),
        [22],
      )
      assert.deepEqual(
        res.evicted.map((e) => e.number),
        [21],
      )
      assert.equal(notifications.length, 1)
      assert.equal(notifications[0].session, 'dsh-gem-9')

      // Base drift during CI -> throws & refuses to merge (preserving tested-tip equivalence guarantee)
      let calls = 0
      const driftAdapter = {
        ...adapter,
        listOpenPrNumbers: () => [20],
        getBaseSha: () => {
          calls += 1
          return calls === 1 ? 'base111111111111111111111111111111111111' : 'base222222222222222222222222222222222222'
        },
        combineAndPush: ({ batchId, prs: batch }) => ({
          branchName: `train/${batchId}`,
          combinedHead: 'comb000000000000000000000000000000000000',
          treeSha: 'tree',
          merged: batch,
          conflicted: [],
        }),
      }
      await assert.rejects(
        () =>
          runBatchMergeTrain({
            lockDir,
            ciPollMs: 10,
            sleep: async () => {},
            log: () => {},
            makeBatchId: () => 'd1',
            adapter: driftAdapter,
          }),
        /drifted from/,
      )
      // Lock still released after drift error
      const afterDrift = await acquireTrainLock({ label: 'after-drift', lockDir, log: () => {} })
      afterDrift.release()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
