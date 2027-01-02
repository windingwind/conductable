/**
 * Unit tests for the batched + bisecting merge train (`tools/merge-pr/batch.mjs`).
 * Zero external dependencies.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  createLiveBatchAdapter,
  runBatchMergeTrain,
  TRAIN_PUSH_ALLOWED_SKIPPED_JOBS,
  TRAIN_PUSH_REQUIRED_JOBS,
} from './batch.mjs'
import { acquireTrainLock, evaluateChecks } from './index.mjs'

function runGitFixture(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@local',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@local',
    },
  }).trim()
}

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
      { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' },
      { name: 'host', status: 'COMPLETED', conclusion: 'SKIPPED' },
      { name: 'main-via-pr', status: 'COMPLETED', conclusion: 'SKIPPED' },
    ],
    ...overrides,
  }
}

describe('tools/merge-pr batched merge train', () => {
  it('treats PR-level host:SKIPPED as satisfied, rejects red host, and accepts PR-only skipped jobs on train/** push runs', () => {
    const skippedHost = [
      { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' },
      { name: 'host', status: 'COMPLETED', conclusion: 'SKIPPED' },
    ]
    assert.equal(evaluateChecks(skippedHost, { allowSkippedHost: true }).ok, true)
    assert.equal(evaluateChecks(skippedHost, { allowSkippedHost: false }).ok, false)

    const redHost = [
      { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' },
      { name: 'host', status: 'COMPLETED', conclusion: 'FAILURE' },
    ]
    assert.equal(evaluateChecks(redHost, { allowSkippedHost: true }).ok, false)

    const skippedVerify = [
      { name: 'verify', status: 'COMPLETED', conclusion: 'SKIPPED' },
      { name: 'host', status: 'COMPLETED', conclusion: 'SUCCESS' },
    ]
    assert.equal(evaluateChecks(skippedVerify, { allowSkippedHost: true }).ok, false)
    assert.equal(evaluateChecks(skippedVerify, { allowSkippedHost: false }).ok, false)

    // Missing host on PR rollup must NOT pass (host has not reported yet)
    const missingHost = [{ name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' }]
    const prMissingHost = evaluateChecks(missingHost, { allowSkippedHost: true })
    assert.equal(prMissingHost.ok, false)
    assert.deepEqual(prMissingHost.missing, ['host'])
    const trainMissingHost = evaluateChecks(missingHost, { allowSkippedHost: false })
    assert.equal(trainMissingHost.ok, false)
    assert.deepEqual(trainMissingHost.missing, ['host'])

    // Full #81 train/** push job list: main-via-pr is SKIPPED; verify and host are SUCCESS -> PASS
    const fullTrainPush = [
      ...TRAIN_PUSH_REQUIRED_JOBS.map((name) => ({ name, status: 'COMPLETED', conclusion: 'SUCCESS' })),
      ...TRAIN_PUSH_ALLOWED_SKIPPED_JOBS.map((name) => ({ name, status: 'COMPLETED', conclusion: 'SKIPPED' })),
    ]
    const trainOk = evaluateChecks(fullTrainPush, { allowSkippedHost: false })
    assert.equal(trainOk.ok, true)

    // If host is SKIPPED on a train push -> FAIL
    const trainSkippedHost = fullTrainPush.map((c) => (c.name === 'host' ? { ...c, conclusion: 'SKIPPED' } : c))
    const trainBadHost = evaluateChecks(trainSkippedHost, { allowSkippedHost: false })
    assert.equal(trainBadHost.ok, false)
    assert.match(trainBadHost.failed.join(','), /host:SKIPPED/)
  })

  it('batches green+approved PRs onto train/<batch-id>, tests once, merges in queue order, deletes remote branch, and releases lock', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'merge-train-batch-ok-'))
    const lockDir = join(tmp, 'merge-train.lock')
    const prs = new Map([
      [10, makePr(10)],
      [11, makePr(11, { checks: [{ name: 'verify', conclusion: 'SUCCESS' }, { name: 'host', conclusion: 'SUCCESS' }] })],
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
      const evictions = notifications.filter((n) => n.msg.includes('evicted'))
      const merges = notifications.filter((n) => n.msg.startsWith('merged #'))
      assert.equal(evictions.length, 1)
      assert.equal(evictions[0].session, 'dsh-gem-7')
      assert.match(evictions[0].msg, /evicted PR #12/)
      assert.equal(merges.length, 3)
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
      const evictions = notifications.filter((n) => n.msg.includes('evicted'))
      const merges = notifications.filter((n) => n.msg.startsWith('merged #'))
      assert.equal(evictions.length, 1)
      assert.equal(evictions[0].session, 'dsh-gem-9')
      assert.equal(merges.length, 1)
      assert.equal(merges[0].session, 'dsh-gem-10')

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

  it('re-validates latest PR verdict before each merge and rebuilds remaining batch when a PR loses approval mid-train (Major 3)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'merge-train-recheck-'))
    const lockDir = join(tmp, 'merge-train.lock')
    const pr10 = makePr(10, { headRefName: 'lane/L10-a' })
    const pr11 = makePr(11, { headRefName: 'lane/L10-b' })
    const prs = new Map([
      [10, pr10],
      [11, pr11],
    ])
    const testedBatches = []
    const mergedNumbers = []
    let revoked = false
    let seq = 0

    const adapter = {
      fetch() {},
      viewPr: (n) => prs.get(n),
      isAncestor: () => true,
      getParents: () => [],
      getRemergeDiff: () => '',
      listOpenPrNumbers: () => [10, 11],
      getBaseSha: () => 'base000000000000000000000000000000000000',
      combineAndPush({ batchId, prs: batch }) {
        testedBatches.push(batch.map((p) => p.number))
        return {
          branchName: `train/${batchId}`,
          combinedHead: `comb${batchId.padEnd(36, '0').slice(0, 36)}`,
          treeSha: 'tree1',
          prefixTrees: batch.map((p) => ({ number: p.number, treeSha: 'tree1' })),
          merged: batch,
          conflicted: [],
        }
      },
      getTrainRunStatus() {
        // While batch 1 is running, a new REQUEST-CHANGES arrives on PR #10's SAME head!
        if (!revoked) {
          revoked = true
          prs.set(10, {
            ...pr10,
            reviews: [
              ...pr10.reviews,
              {
                author: { login: 'dsh-codex-review4' },
                state: 'COMMENTED',
                body: 'VERDICT: REQUEST-CHANGES',
                commit: { oid: pr10.headRefOid },
                submittedAt: '2027-01-01T02:05:00Z',
              },
            ],
          })
        }
        return { state: 'passed', detail: 'ok' }
      },
      deleteRemoteBranch() {},
      mergePr: (n) => mergedNumbers.push(n),
      notifyLane() {},
    }

    try {
      const res = await runBatchMergeTrain({
        lockDir,
        ciPollMs: 10,
        sleep: async () => {},
        log: () => {},
        makeBatchId: () => `r${++seq}`,
        adapter,
      })
      assert.equal(res.ok, true)
      assert.deepEqual(testedBatches, [[10, 11], [11]])
      assert.deepEqual(mergedNumbers, [11])
      assert.equal(res.skipped.some((s) => s.number === 10), true)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('squash-per-PR combine matches sequential squash-merge tree even for shared-history PRs (Major 2)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'merge-train-squash-git-'))
    const originDir = join(tmp, 'origin.git')
    const repoDir = join(tmp, 'repo')

    try {
      runGitFixture(['init', '--bare', originDir], tmp)
      runGitFixture(['clone', originDir, repoDir], tmp)
      runGitFixture(['checkout', '-b', 'integration/m2'], repoDir)
      writeFileSync(join(repoDir, 'base.txt'), 'base\n')
      runGitFixture(['add', 'base.txt'], repoDir)
      runGitFixture(['commit', '-m', 'base'], repoDir)
      const baseSha = runGitFixture(['rev-parse', 'HEAD'], repoDir)
      runGitFixture(['push', '-u', 'origin', 'integration/m2'], repoDir)

      // PR #1 (A): adds x
      runGitFixture(['checkout', '-b', 'pr-a', baseSha], repoDir)
      writeFileSync(join(repoDir, 'x.txt'), 'from A\n')
      runGitFixture(['add', 'x.txt'], repoDir)
      runGitFixture(['commit', '-m', 'A adds x'], repoDir)
      const shaA = runGitFixture(['rev-parse', 'HEAD'], repoDir)
      runGitFixture(['push', 'origin', `${shaA}:refs/pull/1/head`], repoDir)

      // PR #2 (B): branches from A, deletes x, adds y
      runGitFixture(['checkout', '-b', 'pr-b', shaA], repoDir)
      rmSync(join(repoDir, 'x.txt'))
      writeFileSync(join(repoDir, 'y.txt'), 'from B\n')
      runGitFixture(['add', '-A'], repoDir)
      runGitFixture(['commit', '-m', 'B deletes x and adds y'], repoDir)
      const shaB = runGitFixture(['rev-parse', 'HEAD'], repoDir)
      runGitFixture(['push', 'origin', `${shaB}:refs/pull/2/head`], repoDir)

      // Run combineAndPush via createLiveBatchAdapter
      const liveAdapter = createLiveBatchAdapter({
        repo: 'local/test',
        baseBranch: 'integration/m2',
        repoRoot: repoDir,
      })
      const combined = liveAdapter.combineAndPush({
        batchId: 'shared-hist',
        baseSha,
        prs: [
          { number: 1, headRefOid: shaA },
          { number: 2, headRefOid: shaB },
        ],
      })
      assert.equal(combined.merged.length, 2)
      assert.equal(combined.prefixTrees.length, 2)

      // Simulate GitHub sequential `gh pr merge --squash` of #1 then #2 onto integration/m2
      runGitFixture(['checkout', 'integration/m2'], repoDir)
      runGitFixture(['merge', '--squash', shaA], repoDir)
      runGitFixture(['commit', '-m', 'squash #1'], repoDir)
      const treeAfter1 = runGitFixture(['rev-parse', 'HEAD^{tree}'], repoDir)
      assert.equal(treeAfter1, combined.prefixTrees[0].treeSha)

      runGitFixture(['merge', '--squash', shaB], repoDir)
      runGitFixture(['commit', '-m', 'squash #2'], repoDir)
      const treeAfter2 = runGitFixture(['rev-parse', 'HEAD^{tree}'], repoDir)
      assert.equal(treeAfter2, combined.treeSha)

      // Verify deleteRemoteBranch cleans up train/shared-hist and throws on nonexistent branch
      liveAdapter.deleteRemoteBranch(combined.branchName)
      assert.throws(() => liveAdapter.deleteRemoteBranch('train/does-not-exist'), /failed/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('applies stable priorityNumbers ordering to explicit --batch prNumbers as well as discovered PRs (Major 3)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'merge-train-explicit-prio-'))
    const lockDir = join(tmp, 'merge-train.lock')
    const prs = new Map([
      [70, makePr(70)],
      [71, makePr(71)],
      [72, makePr(72)],
    ])
    const fetchOrder = []
    const adapter = {
      listOpenPrNumbers: () => [70, 71, 72],
      fetch: (n) => fetchOrder.push(n),
      viewPr: (n) => prs.get(n),
      isAncestor: () => true,
      getParents: () => [],
      getRemergeDiff: () => '',
      getBaseSha: () => 'base0000',
      getBaseTreeSha: () => 'tree0000',
      combineAndPush: () => {
        throw new Error('should not combine in dryRun')
      },
      deleteRemoteBranch: () => {},
      getTrainRunStatus: () => ({ state: 'passed', detail: 'ok' }),
      mergePr: () => {},
      notifyLane: () => {},
    }
    try {
      const res = await runBatchMergeTrain({
        prNumbers: [70, 72, 71],
        priorityNumbers: [71],
        dryRun: true,
        lockDir,
        log: () => {},
        adapter,
      })
      assert.equal(res.ok, true)
      assert.deepEqual(fetchOrder, [71, 70, 72])
      assert.deepEqual(res.eligible, [71, 70, 72])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
