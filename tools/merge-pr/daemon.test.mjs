/**
 * Unit tests for the merge-train daemon, persistent queue, priority.txt ordering,
 * lane merge/eviction notifications, OFF flag, and #81 `verify` check support.
 * Zero external dependencies.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { findHostSkippedReason } from './batch.mjs'
import { runTrainDaemonCycle } from './daemon.mjs'
import { evaluateChecks } from './index.mjs'
import { dequeuePr, enqueuePr, listQueuedEntries, orderQueuedEntries, readPriorityConfig, readPriorityList } from './queue.mjs'

function makeVerifyPr(number, overrides = {}) {
  const head = `${String(number).padStart(7, '0')}${'b'.repeat(33)}`
  return {
    number,
    state: 'OPEN',
    baseRefName: 'integration/m2',
    headRefName: `lane/L10-pr-${number}`,
    headRefOid: head,
    mergeable: 'MERGEABLE',
    body: `PR #${number}`,
    files: [`tools/merge-pr/p-${number}.mjs`],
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

describe('tools/merge-pr train daemon & priority queue', () => {
  it('supports #81 consolidated verify check name without hard-coding job names', () => {
    assert.equal(
      evaluateChecks([
        { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' },
        { name: 'host', status: 'COMPLETED', conclusion: 'SKIPPED' },
        { name: 'main-via-pr', status: 'COMPLETED', conclusion: 'SKIPPED' },
      ]).ok,
      true,
    )
    assert.equal(
      evaluateChecks(
        [
          { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' },
          { name: 'host', status: 'COMPLETED', conclusion: 'SUCCESS' },
          { name: 'main-via-pr', status: 'COMPLETED', conclusion: 'SKIPPED' },
        ],
        { allowSkippedHost: false },
      ).ok,
      true,
    )
    assert.equal(
      evaluateChecks(
        [
          { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' },
          { name: 'host', status: 'COMPLETED', conclusion: 'SKIPPED' },
        ],
        { allowSkippedHost: false },
      ).ok,
      false,
    )
    assert.equal(
      evaluateChecks([{ name: 'main-via-pr', status: 'COMPLETED', conclusion: 'SKIPPED' }]).ok,
      false,
    )
  })

  it('orders queued PRs by priority.txt (top first) with unlisted PRs following in enqueue order', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'merge-train-prio-'))
    const priorityFile = join(tmp, 'priority.txt')
    try {
      enqueuePr({ prNumber: 50, trainDir: tmp, now: () => 1000 })
      enqueuePr({ prNumber: 51, trainDir: tmp, now: () => 2000 })
      enqueuePr({ prNumber: 52, trainDir: tmp, now: () => 3000 })
      enqueuePr({ prNumber: 53, trainDir: tmp, now: () => 4000 })

      writeFileSync(priorityFile, '# coordinator priority list\n\n#53  # highest\n51\n999\n51\n')
      const priority = readPriorityList(priorityFile)
      assert.deepEqual(priority, [53, 51, 999])

      const entries = listQueuedEntries(tmp)
      const ordered = orderQueuedEntries(entries, priority)
      // 53 and 51 first per priority.txt (999 not queued -> ignored), then 50 and 52 in enqueue order
      assert.deepEqual(
        ordered.map((e) => e.prNumber),
        [53, 51, 50, 52],
      )

      assert.equal(dequeuePr({ prNumber: 51, trainDir: tmp }), true)
      assert.equal(dequeuePr({ prNumber: 51, trainDir: tmp }), false)
      assert.deepEqual(
        listQueuedEntries(tmp).map((e) => e.prNumber),
        [50, 52, 53],
      )
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('runs daemon cycle in priority order, applies per-PR --coordinator, notifies lanes on merge & eviction, dequeues, and respects OFF flag', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'merge-train-daemon-'))
    const lockDir = join(tmp, 'merge-train.lock')
    const priorityFile = join(tmp, 'priority.txt')
    const offFile = join(tmp, 'OFF')
    const logFile = join(tmp, 'train-daemon.log')

    try {
      // Enqueue: #70 (lane PR), #71 (culprit lane PR), #73 (coordinator gate PR)
      enqueuePr({ prNumber: 70, trainDir: tmp, now: () => 1000 })
      enqueuePr({ prNumber: 71, trainDir: tmp, now: () => 2000 })
      enqueuePr({ prNumber: 73, coordinator: true, trainDir: tmp, now: () => 3000 })
      // Priority puts #73 first!
      writeFileSync(priorityFile, '73\n')

      const prs = new Map([
        [
          73,
          makeVerifyPr(73, {
            headRefName: 'coord/host-scope',
            files: ['.github/workflows/ci.yml'],
            reviews: [
              {
                author: { login: 'dsh-codex-review3' },
                state: 'COMMENTED',
                body: 'VERDICT: APPROVE\nApproved gate change in .github/workflows/ci.yml.',
                commit: { oid: makeVerifyPr(73).headRefOid },
                submittedAt: '2027-01-01T02:00:00Z',
              },
            ],
          }),
        ],
        [70, makeVerifyPr(70, { headRefName: 'lane/L10-ok' })],
        [71, makeVerifyPr(71, { headRefName: 'lane/L8-bad', files: ['tests/e2e/bad.test.ts'] })],
      ])

      const testedBatches = []
      const mergedCalls = []
      const notifications = []
      let baseSha = 'base000000000000000000000000000000000000'
      let seq = 0

      const adapter = {
        fetch() {},
        viewPr: (n) => prs.get(n),
        isAncestor: () => true,
        getParents: () => [],
        getRemergeDiff: () => '',
        getBaseSha: () => baseSha,
        combineAndPush({ batchId, prs: batch }) {
          testedBatches.push(batch.map((p) => p.number))
          return {
            branchName: `train/${batchId}`,
            combinedHead: `comb${batchId.padEnd(36, '0').slice(0, 36)}`,
            treeSha: 'tree',
            prefixTrees: batch.map((p) => ({ number: p.number, treeSha: 'tree' })),
            merged: batch,
            conflicted: [],
          }
        },
        getTrainRunStatus({ branchName }) {
          const idx = Number(branchName.replace('train/d', '')) - 1
          const nums = testedBatches[idx] ?? []
          return nums.includes(71)
            ? { state: 'failed', detail: 'failed=[host:FAILURE]' }
            : { state: 'passed', detail: 'all jobs succeeded' }
        },
        deleteRemoteBranch() {},
        mergePr(n) {
          mergedCalls.push(n)
          baseSha = `merged${n}`.padEnd(40, '0')
        },
        notifyLane(session, msg) {
          notifications.push({ session, msg })
        },
      }

      const res = await runTrainDaemonCycle({
        trainDir: tmp,
        lockDir,
        priorityFile,
        offFile,
        logFile,
        ciPollMs: 10,
        sleep: async () => {},
        log: () => {},
        makeBatchId: () => `d${++seq}`,
        adapter,
      })

      // First batch must be in priority order: [73, 70, 71]
      assert.deepEqual(testedBatches[0], [73, 70, 71])
      // #73 and #70 merged; #71 evicted
      assert.deepEqual(mergedCalls, [73, 70])
      assert.deepEqual(
        res.evicted.map((e) => e.number),
        [71],
      )
      // Lane notifications: dsh-gem-10 notified 'merged #70 ...' and dsh-gem-8 notified eviction of #71
      assert.equal(
        notifications.some((n) => n.session === 'dsh-gem-10' && n.msg.startsWith('merged #70 ')),
        true,
      )
      assert.equal(
        notifications.some((n) => n.session === 'dsh-gem-8' && n.msg.includes('evicted PR #71')),
        true,
      )
      // All 3 dequeued (merged or evicted)
      assert.equal(listQueuedEntries(tmp).length, 0)

      // OFF flag makes cycle a complete no-op
      enqueuePr({ prNumber: 99, trainDir: tmp, now: () => 5000 })
      writeFileSync(offFile, 'paused\n')
      const offRes = await runTrainDaemonCycle({
        trainDir: tmp,
        lockDir,
        priorityFile,
        offFile,
        logFile,
        adapter,
      })
      assert.equal(offRes.off, true)
      assert.equal(listQueuedEntries(tmp).length, 1)

      const logLines = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      assert.equal(logLines.at(-1).status, 'off')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('treats host-skipped warning annotation as NOT_VERIFIED, merges ONLY with allow-host-skip in priority.txt, and comments each merged PR (#81)', async () => {
    assert.equal(
      findHostSkippedReason([
        { annotation_level: 'warning', title: 'host skipped', message: 'DSH vendor pin unreachable' },
      ]),
      'DSH vendor pin unreachable',
    )
    assert.equal(findHostSkippedReason([{ annotation_level: 'notice', title: 'other', message: 'hi' }]), null)

    const tmp = mkdtempSync(join(tmpdir(), 'merge-train-host-skip-'))
    const lockDir = join(tmp, 'merge-train.lock')
    const priorityFile = join(tmp, 'priority.txt')
    const offFile = join(tmp, 'OFF')
    const logFile = join(tmp, 'train-daemon.log')

    try {
      enqueuePr({ prNumber: 80, trainDir: tmp, now: () => 1000 })
      const pr80 = makeVerifyPr(80, { headRefName: 'lane/L10-host-skip' })
      const mergedCalls = []
      const comments = []
      let seq = 0

      const adapter = {
        fetch() {},
        viewPr: () => pr80,
        isAncestor: () => true,
        getParents: () => [],
        getRemergeDiff: () => '',
        getBaseSha: () => 'base000000000000000000000000000000000000',
        combineAndPush({ batchId, prs: batch }) {
          return {
            branchName: `train/${batchId}`,
            combinedHead: `comb${batchId.padEnd(36, '0').slice(0, 36)}`,
            treeSha: 'tree',
            prefixTrees: batch.map((p) => ({ number: p.number, treeSha: 'tree' })),
            merged: batch,
            conflicted: [],
          }
        },
        getTrainRunStatus: () => ({
          state: 'host-skipped',
          detail: 'host skipped (NOT_VERIFIED): DSH vendor pin missing',
          hostSkippedReason: 'DSH vendor pin missing',
        }),
        deleteRemoteBranch() {},
        mergePr: (n) => mergedCalls.push(n),
        commentPr: (n, body) => comments.push({ number: n, body }),
        notifyLane() {},
      }

      // 1. Without allow-host-skip in priority.txt -> holds batch (not merged, still queued)
      writeFileSync(priorityFile, '80\n')
      assert.equal(readPriorityConfig(priorityFile).allowHostSkip, false)
      await runTrainDaemonCycle({
        trainDir: tmp,
        lockDir,
        priorityFile,
        offFile,
        logFile,
        ciPollMs: 10,
        sleep: async () => {},
        log: () => {},
        makeBatchId: () => `hs${++seq}`,
        adapter,
      })
      assert.deepEqual(mergedCalls, [])
      assert.equal(comments.length, 0)
      assert.equal(listQueuedEntries(tmp).length, 1)

      // 2. With allow-host-skip in priority.txt -> merges PR #80 and records "host skipped: <reason>" comment
      writeFileSync(priorityFile, 'allow-host-skip\n80\n')
      assert.equal(readPriorityConfig(priorityFile).allowHostSkip, true)
      await runTrainDaemonCycle({
        trainDir: tmp,
        lockDir,
        priorityFile,
        offFile,
        logFile,
        ciPollMs: 10,
        sleep: async () => {},
        log: () => {},
        makeBatchId: () => `hs${++seq}`,
        adapter,
      })
      assert.deepEqual(mergedCalls, [80])
      assert.deepEqual(comments, [{ number: 80, body: 'host skipped: DSH vendor pin missing' }])
      assert.equal(listQueuedEntries(tmp).length, 0)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
