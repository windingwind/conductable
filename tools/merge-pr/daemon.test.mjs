/**
 * Unit tests for the merge-train daemon, persistent queue, priority.txt ordering,
 * lane merge/eviction notifications, OFF flag, and #81 `verify` check support.
 * Zero external dependencies.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createLiveBatchAdapter, findHostSkippedReason, runBatchMergeTrain } from './batch.mjs'
import { runForwardSyncCycle, runTrainDaemonCycle } from './daemon.mjs'
import { checkLaneOwnership, checkStaticGuards, createLiveAdapter, evaluateChecks, evaluateVerdicts, M2_BASE, W2_BASE } from './index.mjs'
import { evaluatePrLoop } from '../pr-loop/index.mjs'
import {
  applyReviewerOverrides,
  dequeuePr,
  enqueuePr,
  listQueuedEntries,
  orderQueuedEntries,
  readPriorityConfig,
  readPriorityList,
  readReviewerOverrides,
  resolvePriorityFileForBase,
} from './queue.mjs'

function runGit(args, cwd) {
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

  it('live adapter getTrainRunStatus holds as NOT_VERIFIED on missing host job ID or unreadable annotations and paginates annotations (Major 1)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'merge-train-live-ann-'))
    const binDir = join(tmp, 'bin')
    const fakeRepo = join(tmp, 'repo')
    const modeFile = join(tmp, 'mode.txt')
    mkdirSync(binDir, { recursive: true })
    mkdirSync(join(fakeRepo, '.git'), { recursive: true })

    const stubGh = join(binDir, 'gh')
    writeFileSync(
      stubGh,
      `#!/usr/bin/env node
import { readFileSync } from 'node:fs'
const args = process.argv.slice(2)
const mode = readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim()
if (args[0] === 'run' && args[1] === 'list') {
  process.stdout.write(JSON.stringify([{ databaseId: 9001, headSha: 'abc1234', status: 'completed', conclusion: 'success' }]))
  process.exit(0)
}
if (args[0] === 'run' && args[1] === 'view') {
  const hostJob = mode === 'missing-id'
    ? { name: 'host', status: 'completed', conclusion: 'success' }
    : { name: 'host', databaseId: 777, status: 'completed', conclusion: 'success' }
  process.stdout.write(JSON.stringify({
    status: 'completed',
    conclusion: 'success',
    jobs: [
      { name: 'verify', databaseId: 776, status: 'completed', conclusion: 'success' },
      hostJob,
      { name: 'main-via-pr', databaseId: 778, status: 'completed', conclusion: 'skipped' },
    ],
  }))
  process.exit(0)
}
if (args[0] === 'api') {
  if (!args.includes('--paginate') || !args.includes('--slurp')) {
    process.stderr.write('expected --paginate --slurp\\n')
    process.exit(2)
  }
  if (mode === 'api-error') {
    process.stderr.write('HTTP 500\\n')
    process.exit(1)
  }
  if (mode === 'page2-skipped') {
    process.stdout.write(JSON.stringify([
      [{ title: 'notice', message: 'page 1 ok' }],
      [{ title: 'host skipped', message: 'DSH artifact unavailable on page 2' }],
    ]))
    process.exit(0)
  }
  process.stdout.write(JSON.stringify([[{ title: 'info', message: 'all real host tests ran' }], []]))
  process.exit(0)
}
process.exit(1)
`,
    )
    chmodSync(stubGh, 0o755)

    const prevPath = process.env.PATH
    process.env.PATH = `${binDir}:${prevPath ?? ''}`
    try {
      const liveAdapter = createLiveBatchAdapter({
        repo: 'windingwind/conductable',
        baseBranch: 'integration/m2',
        repoRoot: fakeRepo,
        trainDir: tmp,
      })

      writeFileSync(modeFile, 'missing-id')
      const rMissing = liveAdapter.getTrainRunStatus({ branchName: 'train/t1', combinedHead: 'abc1234' })
      assert.equal(rMissing.state, 'not-verified')
      assert.match(rMissing.detail, /databaseId missing/)

      writeFileSync(modeFile, 'api-error')
      const rErr = liveAdapter.getTrainRunStatus({ branchName: 'train/t1', combinedHead: 'abc1234' })
      assert.equal(rErr.state, 'not-verified')
      assert.match(rErr.detail, /failed to read host check-run annotations/)

      writeFileSync(modeFile, 'page2-skipped')
      const rPage2 = liveAdapter.getTrainRunStatus({ branchName: 'train/t1', combinedHead: 'abc1234' })
      assert.equal(rPage2.state, 'host-skipped')
      assert.equal(rPage2.hostSkippedReason, 'DSH artifact unavailable on page 2')

      writeFileSync(modeFile, 'clean')
      const rClean = liveAdapter.getTrainRunStatus({ branchName: 'train/t1', combinedHead: 'abc1234' })
      assert.equal(rClean.state, 'passed')

      // Verify runBatchMergeTrain holds batch without merging or evicting on not-verified
      const pr90 = makeVerifyPr(90)
      const mergedCalls = []
      const evictedCalls = []
      const holdRes = await runBatchMergeTrain({
        prNumbers: [90],
        allowHostSkip: true,
        lockDir: join(tmp, 'lock'),
        ciPollMs: 10,
        sleep: async () => {},
        log: () => {},
        makeBatchId: () => 'nv1',
        adapter: {
          listOpenPrNumbers: () => [90],
          fetch: () => {},
          viewPr: () => pr90,
          isAncestor: () => true,
          getParents: () => [],
          getRemergeDiff: () => '',
          getBaseSha: () => 'base0',
          getBaseTreeSha: () => 'tree0',
          combineAndPush: ({ batchId, prs }) => ({
            branchName: `train/${batchId}`,
            combinedHead: 'abc1234',
            treeSha: 'tree90',
            prefixTrees: [{ number: 90, treeSha: 'tree90' }],
            merged: prs,
            conflicted: [],
          }),
          deleteRemoteBranch: () => {},
          getTrainRunStatus: () => ({ state: 'not-verified', detail: 'annotations unreadable' }),
          mergePr: (n) => mergedCalls.push(n),
          notifyLane: (s, m) => evictedCalls.push({ s, m }),
        },
      })
      assert.deepEqual(mergedCalls, [])
      assert.deepEqual(evictedCalls, [])
      assert.equal(holdRes.merged.length, 0)
      assert.equal(holdRes.evicted.length, 0)
      assert.equal(holdRes.skipped.length, 1)
      assert.match(holdRes.skipped[0].reason, /NOT_VERIFIED/)
    } finally {
      process.env.PATH = prevPath
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('tools/merge-pr two-base (D310: integration/m2 + integration/w2)', () => {
  it('enforces base allowlist (never main), per-base queues and priority-<base>.txt, and always batches integration/m2 before integration/w2', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'merge-train-twobase-'))
    const lockDir = join(tmp, 'lock')
    const offFile = join(tmp, 'OFF')
    const logFile = join(tmp, 'train-daemon.log')
    try {
      // Allowlist refuses main
      assert.throws(() => enqueuePr({ prNumber: 1, baseBranch: 'main', trainDir: tmp }), /Unauthorized base branch/)
      await assert.rejects(
        () => runTrainDaemonCycle({ trainDir: tmp, lockDir, offFile, logFile, baseBranch: 'main' }),
        /Unauthorized base branch/,
      )
      const badBatch = await runBatchMergeTrain({ baseBranch: 'main', prNumbers: [1], lockDir })
      assert.equal(badBatch.ok, false)
      assert.match(badBatch.message, /integration\/m2, integration\/w2/)

      // Enqueue w2 PRs EARLIER than m2 PRs; daemon must still batch integration/m2 FIRST
      let clock = 1_700_000_000_000
      enqueuePr({ prNumber: 201, baseBranch: W2_BASE, trainDir: tmp, now: () => (clock += 100) })
      enqueuePr({ prNumber: 202, baseBranch: W2_BASE, trainDir: tmp, now: () => (clock += 100) })
      enqueuePr({ prNumber: 101, baseBranch: M2_BASE, trainDir: tmp, now: () => (clock += 100) })
      enqueuePr({ prNumber: 102, baseBranch: M2_BASE, trainDir: tmp, now: () => (clock += 100) })

      writeFileSync(join(tmp, 'priority-integration-m2.txt'), '102\n')
      writeFileSync(join(tmp, 'priority-integration-w2.txt'), '202\n')
      assert.equal(resolvePriorityFileForBase(tmp, M2_BASE), join(tmp, 'priority-integration-m2.txt'))
      assert.equal(resolvePriorityFileForBase(tmp, W2_BASE), join(tmp, 'priority-integration-w2.txt'))

      const prsByNum = new Map([
        [101, makeVerifyPr(101, { baseRefName: M2_BASE })],
        [102, makeVerifyPr(102, { baseRefName: M2_BASE })],
        [201, makeVerifyPr(201, { baseRefName: W2_BASE, headRefName: 'lane/L10-ui-201', files: ['packages/ui/src/a.ts'] })],
        [202, makeVerifyPr(202, { baseRefName: W2_BASE, headRefName: 'lane/L10-ui-202', files: ['packages/ui/src/b.ts'] })],
      ])
      // Approve L10 packages/ui PRs with dsh-codex-review3
      for (const n of [201, 202]) {
        const pr = prsByNum.get(n)
        pr.reviews[0].author.login = 'dsh-codex-review3'
      }

      const events = []
      const makeAdapterForBase = (base) => {
        let baseSha = `${base}-sha0`
        let baseTree = `${base}-tree0`
        return {
          listOpenPrNumbers: () => [],
          fetch: () => {},
          viewPr: (n) => prsByNum.get(n),
          isAncestor: () => true,
          getParents: () => [],
          getRemergeDiff: () => '',
          getBaseSha: () => baseSha,
          getBaseTreeSha: () => baseTree,
          combineAndPush: ({ batchId, prs }) => {
            events.push(`combine:${base}:${prs.map((p) => p.number).join(',')}`)
            const prefixTrees = prs.map((p) => ({ number: p.number, treeSha: `${base}-tree-${p.number}` }))
            return {
              branchName: `train/${batchId}`,
              combinedHead: `${base}-head`,
              treeSha: prefixTrees.at(-1).treeSha,
              prefixTrees,
              merged: prs,
              conflicted: [],
            }
          },
          getTrainRunStatus: () => ({ state: 'passed' }),
          deleteRemoteBranch: () => {},
          mergePr: (n) => {
            events.push(`merge:${base}:${n}`)
            baseSha = `${base}-sha-${n}`
            baseTree = `${base}-tree-${n}`
          },
          notifyLane: () => {},
          forwardSyncBranch: () => {
            events.push('forward-sync')
            return { status: 'synced', fromSha: 'm2-sha-101', prevToSha: 'w2-sha0', newToSha: 'w2-sha-sync' }
          },
        }
      }

      const res = await runTrainDaemonCycle({
        trainDir: tmp,
        lockDir,
        offFile,
        logFile,
        ciPollMs: 10,
        sleep: async () => {},
        log: () => {},
        adapterForBase: makeAdapterForBase,
      })

      assert.equal(res.ok, true)
      assert.deepEqual(events, [
        'combine:integration/m2:102,101',
        'merge:integration/m2:102',
        'merge:integration/m2:101',
        'forward-sync',
        'combine:integration/w2:202,201',
        'merge:integration/w2:202',
        'merge:integration/w2:201',
      ])
      assert.equal(listQueuedEntries(tmp, M2_BASE).length, 0)
      assert.equal(listQueuedEntries(tmp, W2_BASE).length, 0)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('forward-syncs integration/m2 into integration/w2 with a merge commit and alarms coordinator without auto-resolving on conflict', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'merge-train-fwdsync-'))
    const bareDir = join(tmp, 'origin.git')
    const seedDir = join(tmp, 'seed')
    const trainDir = join(tmp, 'train')
    const lockDir = join(tmp, 'lock')
    mkdirSync(bareDir, { recursive: true })
    mkdirSync(seedDir, { recursive: true })
    mkdirSync(trainDir, { recursive: true })

    try {
      runGit(['init', '--bare', '-b', 'integration/m2'], bareDir)
      runGit(['clone', bareDir, seedDir], tmp)
      runGit(['checkout', '-b', 'integration/m2'], seedDir)
      writeFileSync(join(seedDir, 'shared.txt'), 'base\n')
      runGit(['add', '.'], seedDir)
      runGit(['commit', '-m', 'chore: base'], seedDir)
      runGit(['push', '-u', 'origin', 'integration/m2'], seedDir)

      // Cut integration/w2 from integration/m2 and add a w2-only commit
      runGit(['checkout', '-b', 'integration/w2'], seedDir)
      writeFileSync(join(seedDir, 'w2-only.txt'), 'w2\n')
      runGit(['add', '.'], seedDir)
      runGit(['commit', '-m', 'feat(w2): initial w2'], seedDir)
      runGit(['push', '-u', 'origin', 'integration/w2'], seedDir)

      // Advance integration/m2 cleanly (non-conflicting file)
      runGit(['checkout', 'integration/m2'], seedDir)
      writeFileSync(join(seedDir, 'm2-fix.txt'), 'm2\n')
      runGit(['add', '.'], seedDir)
      runGit(['commit', '-m', 'fix(m2): non-conflicting fix'], seedDir)
      const m2Sha = runGit(['rev-parse', 'HEAD'], seedDir)
      runGit(['push', 'origin', 'integration/m2'], seedDir)

      const liveAdapter = createLiveBatchAdapter({ repo: 'windingwind/conductable', baseBranch: W2_BASE, repoRoot: seedDir, trainDir })
      const alarms = []
      const adapterWithAlarm = { ...liveAdapter, notifyLane: (target, msg) => alarms.push({ target, msg }) }

      // 1. Clean forward sync produces a 2-parent merge commit on integration/w2
      const sync1 = await runForwardSyncCycle({
        trainDir,
        lockDir,
        coordinatorSession: 'coord-session',
        adapter: adapterWithAlarm,
      })
      assert.equal(sync1.status, 'synced')
      assert.equal(sync1.fromSha, m2Sha)
      assert.equal(alarms.length, 0)
      const w2Tip = runGit(['rev-parse', 'refs/heads/integration/w2'], bareDir)
      const parents = runGit(['rev-list', '--parents', '-n', '1', w2Tip], bareDir).split(/\s+/).slice(1)
      assert.equal(parents.length, 2, 'forward sync must create a merge commit (2 parents)')
      assert.ok(parents.includes(m2Sha))

      // 2. Second run is a no-op (up-to-date)
      const sync2 = await runForwardSyncCycle({
        trainDir,
        lockDir,
        coordinatorSession: 'coord-session',
        adapter: adapterWithAlarm,
      })
      assert.equal(sync2.status, 'up-to-date')

      // 3. Create conflicting edits to shared.txt on both branches
      runGit(['checkout', 'integration/m2'], seedDir)
      writeFileSync(join(seedDir, 'shared.txt'), 'm2 version\n')
      runGit(['add', 'shared.txt'], seedDir)
      runGit(['commit', '-m', 'fix(m2): change shared'], seedDir)
      runGit(['push', 'origin', 'integration/m2'], seedDir)

      runGit(['fetch', 'origin', '+refs/heads/integration/w2:refs/remotes/origin/integration/w2'], seedDir)
      runGit(['checkout', '-B', 'integration/w2', 'refs/remotes/origin/integration/w2'], seedDir)
      writeFileSync(join(seedDir, 'shared.txt'), 'w2 version\n')
      runGit(['add', 'shared.txt'], seedDir)
      runGit(['commit', '-m', 'feat(w2): change shared'], seedDir)
      const w2BeforeConflict = runGit(['rev-parse', 'HEAD'], seedDir)
      runGit(['push', 'origin', 'integration/w2'], seedDir)

      const syncConflict = await runForwardSyncCycle({
        trainDir,
        lockDir,
        coordinatorSession: 'coord-session',
        now: () => 1_700_000_000_000,
        adapter: adapterWithAlarm,
      })
      assert.equal(syncConflict.status, 'conflict')
      assert.equal(syncConflict.alarmed, true)
      assert.deepEqual(syncConflict.conflictFiles, ['shared.txt'])
      assert.equal(alarms.length, 1)
      assert.equal(alarms[0].target, 'coord-session')
      assert.match(alarms[0].msg, /forward-sync merge integration\/m2.*shared\.txt/)
      // integration/w2 MUST NOT have advanced
      assert.equal(runGit(['rev-parse', 'refs/heads/integration/w2'], bareDir), w2BeforeConflict)

      // Dedupe: repeat within 30 min does not re-alarm
      const syncConflictRepeat = await runForwardSyncCycle({
        trainDir,
        lockDir,
        coordinatorSession: 'coord-session',
        now: () => 1_700_000_060_000,
        adapter: adapterWithAlarm,
      })
      assert.equal(syncConflictRepeat.status, 'conflict')
      assert.equal(syncConflictRepeat.alarmed, false)
      assert.equal(alarms.length, 1)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('nothing flows back: refuses any PR into integration/m2 whose head contains integration/w2-only commits (even with --coordinator)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'merge-train-backflow-'))
    const bareDir = join(tmp, 'origin.git')
    const workDir = join(tmp, 'work')
    mkdirSync(bareDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })

    try {
      runGit(['init', '--bare', '-b', 'integration/m2'], bareDir)
      runGit(['clone', bareDir, workDir], tmp)
      runGit(['checkout', '-b', 'integration/m2'], workDir)
      writeFileSync(join(workDir, 'base.txt'), 'm2\n')
      runGit(['add', '.'], workDir)
      runGit(['commit', '-m', 'chore: m2 base'], workDir)
      runGit(['push', '-u', 'origin', 'integration/m2'], workDir)

      // Cut integration/w2 and add a w2-only commit
      runGit(['checkout', '-b', 'integration/w2'], workDir)
      writeFileSync(join(workDir, 'w2.txt'), 'w2 only\n')
      runGit(['add', '.'], workDir)
      runGit(['commit', '-m', 'feat(w2): w2 commit'], workDir)
      const w2OnlySha = runGit(['rev-parse', 'HEAD'], workDir)
      runGit(['push', '-u', 'origin', 'integration/w2'], workDir)

      // PR A: branched from integration/w2 (contains w2OnlySha) but targeting integration/m2 -> MUST REFUSE
      runGit(['checkout', '-b', 'lane/L10-accidental-backflow'], workDir)
      writeFileSync(join(workDir, 'extra.txt'), 'oops\n')
      runGit(['add', '.'], workDir)
      runGit(['commit', '-m', 'fix: accidental backflow'], workDir)
      const backflowHead = runGit(['rev-parse', 'HEAD'], workDir)

      // PR B: clean branch from integration/m2 -> MUST PASS
      runGit(['checkout', '-b', 'lane/L10-clean-m2', 'integration/m2'], workDir)
      writeFileSync(join(workDir, 'clean.txt'), 'ok\n')
      runGit(['add', '.'], workDir)
      runGit(['commit', '-m', 'fix: clean m2'], workDir)
      const cleanHead = runGit(['rev-parse', 'HEAD'], workDir)

      // Publish pull/42/head and pull/43/head on bare origin so both live adapters can fetch them
      runGit(['push', 'origin', `${backflowHead}:refs/pull/42/head`, `${cleanHead}:refs/pull/43/head`], workDir)

      const liveBatch = createLiveBatchAdapter({ repo: 'windingwind/conductable', baseBranch: M2_BASE, repoRoot: workDir })
      const liveSingle = createLiveAdapter({ repo: 'windingwind/conductable', baseBranch: M2_BASE, cwd: workDir })

      // 1. Before any fetch -> both adapters fail closed (null)
      assert.equal(liveBatch.findW2BackflowCommits(backflowHead), null)
      assert.equal(liveSingle.findW2BackflowCommits(backflowHead), null)

      // 2. Normal fetch -> detects W2-only commit on PR #42 and accepts clean PR #43
      liveBatch.fetch(42)
      liveSingle.fetch(42)
      assert.deepEqual(liveBatch.findW2BackflowCommits(backflowHead), [w2OnlySha])
      assert.deepEqual(liveSingle.findW2BackflowCommits(backflowHead), [w2OnlySha])
      assert.deepEqual(liveBatch.findW2BackflowCommits(cleanHead), [])
      assert.deepEqual(liveSingle.findW2BackflowCommits(cleanHead), [])

      // Even with coordinator=true, checkStaticGuards refuses backflow into integration/m2
      const refused = checkStaticGuards({
        pr: makeVerifyPr(301, { baseRefName: M2_BASE, headRefOid: backflowHead }),
        prNumber: 301,
        baseBranch: M2_BASE,
        coordinator: true,
        confirmNeedsResolved: false,
        findW2BackflowCommits: liveBatch.findW2BackflowCommits,
      })
      assert.ok(refused)
      assert.match(refused.message, /backflow refused:.*integration\/w2-only/)

      const allowed = checkStaticGuards({
        pr: makeVerifyPr(302, { baseRefName: M2_BASE, headRefOid: cleanHead }),
        prNumber: 302,
        baseBranch: M2_BASE,
        coordinator: true,
        confirmNeedsResolved: false,
        findW2BackflowCommits: liveBatch.findW2BackflowCommits,
      })
      assert.equal(allowed, null)

      // 3. Stale/hidden W2 ref (uploadpack.hideRefs on origin) -> BOTH live adapters MUST fail closed (null),
      // never returning [] against a stale cached ref (Codex3 Major 1 + Codex4 Major 3)
      runGit(['config', 'uploadpack.hideRefs', 'refs/heads/integration/w2'], bareDir)
      liveBatch.fetch(42)
      liveSingle.fetch(42)
      assert.equal(liveBatch.findW2BackflowCommits(backflowHead), null)
      assert.equal(liveSingle.findW2BackflowCommits(backflowHead), null)
      const refusedStale = checkStaticGuards({
        pr: makeVerifyPr(301, { baseRefName: M2_BASE, headRefOid: backflowHead }),
        prNumber: 301,
        baseBranch: M2_BASE,
        coordinator: true,
        confirmNeedsResolved: false,
        findW2BackflowCommits: liveSingle.findW2BackflowCommits,
      })
      assert.ok(refusedStale)
      assert.match(refusedStale.message, /cannot verify integration\/w2 backflow guard/)

      // Restoring visibility detects the W2-only commit again
      runGit(['config', '--unset', 'uploadpack.hideRefs'], bareDir)
      liveBatch.fetch(42)
      liveSingle.fetch(42)
      assert.deepEqual(liveBatch.findW2BackflowCommits(backflowHead), [w2OnlySha])
      assert.deepEqual(liveSingle.findW2BackflowCommits(backflowHead), [w2OnlySha])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('refuses forwardSyncBranch for any direction other than integration/m2 -> integration/w2 and holds W2 batch on conflict (Codex3 Major 2, Codex4 Major 1)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'merge-train-hold-w2-'))
    const lockDir = join(tmp, 'lock')
    const offFile = join(tmp, 'OFF')
    const logFile = join(tmp, 'train-daemon.log')
    try {
      // 1. forwardSyncBranch direction guard refuses main and W2 -> M2 before any git call
      const repoDir = join(tmp, 'repo')
      mkdirSync(join(repoDir, '.git'), { recursive: true })
      const liveBatch = createLiveBatchAdapter({ repo: 'windingwind/conductable', baseBranch: W2_BASE, repoRoot: repoDir, trainDir: tmp })
      const badMain = liveBatch.forwardSyncBranch({ fromBranch: W2_BASE, toBranch: 'main', dryRun: true })
      assert.equal(badMain.status, 'error')
      assert.match(badMain.reason, /only allows integration\/m2 -> integration\/w2/)
      const badReverse = liveBatch.forwardSyncBranch({ fromBranch: W2_BASE, toBranch: M2_BASE, dryRun: true })
      assert.equal(badReverse.status, 'error')
      assert.match(badReverse.reason, /only allows integration\/m2 -> integration\/w2/)

      // 2. When forward-sync fails (conflict, error, or no-target) in daemon cycle,
      // W2 batch is held (NO combine/merge), queue preserved, res.ok=false (Codex4 Major 1 & Round-2 Major)
      enqueuePr({ prNumber: 201, baseBranch: W2_BASE, trainDir: tmp })
      enqueuePr({ prNumber: 202, baseBranch: W2_BASE, trainDir: tmp })
      for (const failStatus of ['conflict', 'error', 'no-target']) {
        const w2Events = []
        const res = await runTrainDaemonCycle({
          trainDir: tmp,
          lockDir,
          offFile,
          logFile,
          coordinatorSession: 'coord-session',
          ciPollMs: 10,
          sleep: async () => {},
          log: () => {},
          adapterForBase: (base) => ({
            listOpenPrNumbers: () => [],
            fetch: () => {},
            viewPr: (n) => makeVerifyPr(n, { baseRefName: base }),
            isAncestor: () => true,
            getParents: () => [],
            getRemergeDiff: () => '',
            getBaseSha: () => 'sha0',
            getBaseTreeSha: () => 'tree0',
            combineAndPush: () => {
              w2Events.push(`combine:${base}`)
              throw new Error(`W2 combine must not run on forward-sync ${failStatus}`)
            },
            mergePr: (n) => w2Events.push(`merge:${base}:${n}`),
            notifyLane: () => {},
            forwardSyncBranch: () => ({
              status: failStatus,
              fromSha: 'aaaa111',
              toSha: 'bbbb222',
              conflictFiles: failStatus === 'conflict' ? ['shared.txt'] : [],
              reason: `simulated ${failStatus}`,
            }),
          }),
        })
        assert.equal(res.ok, false, `expected ok=false for forward-sync ${failStatus}`)
        assert.equal(res.byBase[W2_BASE].held, true, `expected W2 held for forward-sync ${failStatus}`)
        assert.deepEqual(w2Events, [], `expected no W2 combine/merge for forward-sync ${failStatus}`)
        assert.deepEqual(
          listQueuedEntries(tmp, W2_BASE).map((e) => e.prNumber),
          [201, 202],
        )
      }

      // 3. Even with EMPTY queues, a conflicted/errored forward sync reports ok=false (Codex3/4 Minor)
      const emptyTrainDir = join(tmp, 'empty-train')
      mkdirSync(emptyTrainDir, { recursive: true })
      const emptyConflictRes = await runTrainDaemonCycle({
        trainDir: emptyTrainDir,
        lockDir,
        offFile: join(emptyTrainDir, 'OFF'),
        logFile: join(emptyTrainDir, 'train-daemon.log'),
        coordinatorSession: 'coord-session',
        ciPollMs: 10,
        sleep: async () => {},
        log: () => {},
        adapterForBase: () => ({
          notifyLane: () => {},
          forwardSyncBranch: () => ({ status: 'error', reason: 'git fetch origin integration/w2 failed' }),
        }),
      })
      assert.equal(emptyConflictRes.ok, false)
      assert.equal(emptyConflictRes.byBase[W2_BASE].held, true)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('install.sh forwards CONDUCTABLE_COORDINATOR_SESSION into the launchd plist (Codex3 Major 3)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'merge-train-install-'))
    const fakeHome = join(tmp, 'home')
    const binDir = join(tmp, 'bin')
    mkdirSync(fakeHome, { recursive: true })
    mkdirSync(binDir, { recursive: true })
    const stubLaunchctl = join(binDir, 'launchctl')
    writeFileSync(stubLaunchctl, '#!/usr/bin/env bash\nexit 0\n')
    chmodSync(stubLaunchctl, 0o755)
    // Stub agent-deck/gh if not in PATH
    for (const cmd of ['agent-deck', 'gh']) {
      const p = join(binDir, cmd)
      writeFileSync(p, '#!/usr/bin/env bash\nexit 0\n')
      chmodSync(p, 0o755)
    }
    const installScript = resolve(fileURLToPath(new URL('./install.sh', import.meta.url)))
    try {
      const res = spawnSync('bash', [installScript], {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: fakeHome,
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          CONDUCTABLE_COORDINATOR_SESSION: 'fixture-coordinator',
        },
      })
      assert.equal(res.status, 0, res.stderr)
      const plist = readFileSync(join(fakeHome, 'Library/LaunchAgents/dev.conductable.merge-train.plist'), 'utf8')
      assert.match(plist, /<key>CONDUCTABLE_COORDINATOR_SESSION<\/key>\s*<string>fixture-coordinator<\/string>/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('extends lane ownership map with wave-2 paths from ADR-0008..0014 (incl. L4 #121 install-gate files) while rejecting cross-lane edits', () => {
    assert.equal(checkLaneOwnership('lane/L1-conductor', ['packages/conductor/src/index.ts', 'tests/contracts/conductor.test.ts']).ok, true)
    assert.equal(checkLaneOwnership('lane/L3-coordination', ['packages/coordination/src/task.ts', 'tests/host/coordination/task.test.ts']).ok, true)
    assert.equal(
      checkLaneOwnership('lane/L4-install', [
        'packages/bundle/package.json',
        'scripts/test-install.mjs',
        'scripts/lib/install-gate.mjs',
        'scripts/lib/install-gate.test.ts',
        'tests/install/desktop.test.ts',
      ]).ok,
      true,
    )
    assert.equal(checkLaneOwnership('lane/L7-channels', ['packages/channel-telegram/src/index.ts', 'packages/channel-discord/src/index.ts', 'tests/smoke/channels.mjs']).ok, true)
    assert.equal(checkLaneOwnership('lane/L8-e2e', ['tests/scenarios/e01.test.ts', 'tests/host/e2e/e02.test.ts']).ok, true)
    assert.equal(
      checkLaneOwnership('lane/L10-ui', [
        'packages/ui/src/index.ts',
        'examples/provider/src/index.ts',
        'examples/policy/src/index.ts',
        'examples/custom-client/src/index.ts',
      ]).ok,
      true,
    )
    // Cross-lane edits still rejected
    const cross = checkLaneOwnership('lane/L10-ui', ['packages/conductor/src/index.ts'])
    assert.equal(cross.ok, false)
    assert.deepEqual(cross.outOfScope, ['packages/conductor/src/index.ts'])

    // docs/upstream-matrix.md allowed for provider lanes L2, L3, L4 only
    assert.equal(checkLaneOwnership('lane/L2-codex-pin', ['docs/upstream-matrix.md']).ok, true)
    assert.equal(checkLaneOwnership('lane/L3-claude-pin', ['docs/upstream-matrix.md']).ok, true)
    assert.equal(checkLaneOwnership('lane/L4-dsh-pin', ['docs/upstream-matrix.md']).ok, true)
    assert.equal(checkLaneOwnership('lane/L5-org', ['docs/upstream-matrix.md']).ok, false)
    assert.equal(checkLaneOwnership('lane/L10-ui', ['docs/upstream-matrix.md']).ok, false)
  })

  it('parses coordinator reviewer-overrides.txt (ignoring malformed/unknown with warnings, substitution-only) and logs applied overrides in daemon cycle', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'merge-train-rev-ov-'))
    const lockDir = join(tmp, 'lock')
    const offFile = join(tmp, 'OFF')
    const logFile = join(tmp, 'train-daemon.log')
    const overridesFile = join(tmp, 'reviewer-overrides.txt')
    try {
      writeFileSync(
        overridesFile,
        [
          '# coordinator load-balancing overrides',
          '130 replace=dsh-codex-review3 with=dsh-codex-review4',
          'bad line without syntax',
          '131 replace=dsh-codex-review3 with=unknown-reviewer',
          '132 replace=dsh-codex-review3 with=',
          '133 replace=dsh-codex-review3 with=dsh-codex-review3',
          '134 replace=dsh-codex-review3 with=dsh-claude-review # would collapse [codex3, claude] -> [claude]',
        ].join('\n'),
      )

      const parsed = readReviewerOverrides(overridesFile)
      assert.equal(parsed.overrides.has(130), true)
      assert.equal(parsed.overrides.has(131), false)
      assert.equal(parsed.overrides.has(132), false)
      assert.equal(parsed.overrides.has(133), false)
      assert.equal(parsed.warnings.length, 4)
      assert.match(parsed.warnings[0], /malformed/)
      assert.match(parsed.warnings[1], /unknown reviewer handle/)
      assert.match(parsed.warnings[2], /malformed/)
      assert.match(parsed.warnings[3], /no-op/)

      // Substitution-only: cannot collapse [dsh-codex-review3, dsh-claude-review] by replacing codex3 with already-required claude
      const collapseAttempt = applyReviewerOverrides(
        134,
        ['dsh-codex-review3', 'dsh-claude-review'],
        parsed.overrides,
      )
      assert.deepEqual(collapseAttempt.reviewers, ['dsh-claude-review', 'dsh-codex-review3'])
      assert.equal(collapseAttempt.applied.length, 0)
      assert.equal(collapseAttempt.warnings.length, 1)
      assert.match(collapseAttempt.warnings[0], /would drop a required reviewer/)

      // End-to-end daemon cycle: PR #130 touches examples/ (normally requires codex3),
      // override substitutes codex4, PR approved by codex4 merges and logs appliedReviewerOverrides
      enqueuePr({ prNumber: 130, baseBranch: W2_BASE, trainDir: tmp })
      const pr130 = makeVerifyPr(130, {
        baseRefName: W2_BASE,
        headRefName: 'lane/L10-w2-examples',
        files: ['examples/provider/src/index.ts'],
      })
      let baseTree = 'tree0'
      const mergedCalls = []
      const res = await runTrainDaemonCycle({
        trainDir: tmp,
        lockDir,
        offFile,
        logFile,
        baseBranch: W2_BASE,
        skipForwardSync: true,
        ciPollMs: 10,
        sleep: async () => {},
        log: () => {},
        adapterForBase: () => ({
          listOpenPrNumbers: () => [],
          fetch: () => {},
          viewPr: () => pr130,
          isAncestor: () => true,
          getParents: () => [],
          getRemergeDiff: () => '',
          getBaseSha: () => 'sha0',
          getBaseTreeSha: () => baseTree,
          combineAndPush: ({ batchId, prs }) => ({
            branchName: `train/${batchId}`,
            combinedHead: 'head130',
            treeSha: 'tree130',
            prefixTrees: [{ number: 130, treeSha: 'tree130' }],
            merged: prs,
            conflicted: [],
          }),
          getTrainRunStatus: () => ({ state: 'passed' }),
          deleteRemoteBranch: () => {},
          mergePr: (n) => {
            mergedCalls.push(n)
            baseTree = 'tree130'
          },
          notifyLane: () => {},
        }),
      })
      assert.equal(res.ok, true)
      assert.deepEqual(mergedCalls, [130])
      const logLines = readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
      const batchLog = logLines.find((l) => l.action === 'batch')
      assert.ok(batchLog)
      assert.deepEqual(batchLog.appliedReviewerOverrides, [
        { prNumber: 130, replace: 'dsh-codex-review3', with: 'dsh-codex-review4' },
      ])

      // Paired loop/train regression (Codex4 Major): reassignment after prior participation.
      // PR #130 has a stale dsh-codex-review3 APPROVE on an older head and a current-head
      // dsh-codex-review4 APPROVE -> both evaluatePrLoop and evaluateVerdicts MUST accept it,
      // while an unresolved current-head REQUEST-CHANGES from dsh-codex-review3 still blocks.
      const oldHead = '1111111000000000000000000000000000000000'
      const curHead = '2222222000000000000000000000000000000000'
      const reassignedPr = {
        number: 130,
        headRefName: 'lane/L10-w2-examples',
        headRefOid: curHead,
        mergeable: 'MERGEABLE',
        files: ['examples/provider/src/index.ts'],
        commits: [{ oid: curHead, committedDate: '2027-01-01T19:00:00Z' }],
        checks: [
          { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2027-01-01T19:01:00Z' },
          { name: 'host', status: 'COMPLETED', conclusion: 'SKIPPED', completedAt: '2027-01-01T19:01:00Z' },
        ],
        comments: [],
        reviews: [
          {
            author: { login: 'windingwind' },
            state: 'COMMENTED',
            body: `VERDICT: APPROVE\nReviewer: dsh-codex-review3 at ${oldHead.slice(0, 7)}`,
            commit: { oid: oldHead },
            submittedAt: '2027-01-01T18:30:00Z',
          },
          {
            author: { login: 'windingwind' },
            state: 'COMMENTED',
            body: `VERDICT: APPROVE\nReviewer: dsh-codex-review4 at ${curHead.slice(0, 7)}`,
            commit: { oid: curHead },
            submittedAt: '2027-01-01T19:02:00Z',
          },
        ],
      }
      const loopEval = evaluatePrLoop(
        { prs: [reassignedPr], sessions: [], coordinatorSession: 'coord-session', ciHeld: false, basePushCi: null },
        { lastSentAt: {} },
        Date.parse('2027-01-01T19:05:00Z'),
        30 * 60_000,
        W2_BASE,
        { reviewerOverrides: parsed.overrides },
      )
      assert.equal(loopEval.decisions.some((d) => d.action === 'enqueue-pr' && d.prNumber === 130), true)

      const trainVerdict = evaluateVerdicts(reassignedPr, new Set([curHead]), {
        reviewerOverrides: parsed.overrides,
      })
      assert.equal(trainVerdict.ok, true, trainVerdict.reason)
      assert.deepEqual(trainVerdict.approvedReviewers, ['dsh-codex-review4'])

      // Unresolved current-head REQUEST-CHANGES from replaced reviewer still blocks BOTH train and loop,
      // even when review4 approved later (18:54 review3 REQ -> 18:55 review4 APPROVE) OR when a late
      // review3 APPROVE arrives on an older non-carried head B (Codex4 Round-2 Majors 1 & 2)
      const evalBoth = (reviews) => {
        const candidate = { ...reassignedPr, reviews }
        const loop = evaluatePrLoop(
          { prs: [candidate], sessions: [], coordinatorSession: 'coord-session', ciHeld: false, basePushCi: null },
          { lastSentAt: {} },
          Date.parse('2027-01-01T19:05:00Z'),
          30 * 60_000,
          W2_BASE,
          { reviewerOverrides: parsed.overrides },
        )
        const train = evaluateVerdicts(candidate, new Set([curHead]), { reviewerOverrides: parsed.overrides })
        return {
          loopEnqueues: loop.decisions.some((d) => d.action === 'enqueue-pr' && d.prNumber === 130),
          train,
        }
      }

      // Seq 1: review3 REQ on curHead at 18:54, review4 APPROVE on curHead at 18:55 -> BOTH block
      const seq1 = evalBoth([
        {
          author: { login: 'windingwind' },
          state: 'COMMENTED',
          body: `VERDICT: REQUEST-CHANGES\nReviewer: dsh-codex-review3 at ${curHead.slice(0, 7)}`,
          commit: { oid: curHead },
          submittedAt: '2027-01-01T18:54:00Z',
        },
        {
          author: { login: 'windingwind' },
          state: 'COMMENTED',
          body: `VERDICT: APPROVE\nReviewer: dsh-codex-review4 at ${curHead.slice(0, 7)}`,
          commit: { oid: curHead },
          submittedAt: '2027-01-01T18:55:00Z',
        },
      ])
      assert.equal(seq1.loopEnqueues, false)
      assert.equal(seq1.train.ok, false)
      assert.match(seq1.train.reason ?? '', /dsh-codex-review3:REQUEST-CHANGES/)

      // Seq 2: review4 APPROVE on curHead at 18:55, review3 REQ on curHead at 18:56,
      // late review3 APPROVE on older non-carried oldHead at 18:57 -> BOTH STILL BLOCK
      const seq2 = evalBoth([
        {
          author: { login: 'windingwind' },
          state: 'COMMENTED',
          body: `VERDICT: APPROVE\nReviewer: dsh-codex-review4 at ${curHead.slice(0, 7)}`,
          commit: { oid: curHead },
          submittedAt: '2027-01-01T18:55:00Z',
        },
        {
          author: { login: 'windingwind' },
          state: 'COMMENTED',
          body: `VERDICT: REQUEST-CHANGES\nReviewer: dsh-codex-review3 at ${curHead.slice(0, 7)}`,
          commit: { oid: curHead },
          submittedAt: '2027-01-01T18:56:00Z',
        },
        {
          author: { login: 'windingwind' },
          state: 'COMMENTED',
          body: `VERDICT: APPROVE\nReviewer: dsh-codex-review3 at ${oldHead.slice(0, 7)}`,
          commit: { oid: oldHead },
          submittedAt: '2027-01-01T18:57:00Z',
        },
      ])
      assert.equal(seq2.loopEnqueues, false)
      assert.equal(seq2.train.ok, false)
      assert.match(seq2.train.reason ?? '', /dsh-codex-review3:REQUEST-CHANGES/)

      // Seq 3: review4 APPROVE on curHead at 18:55, review3 REQ on curHead at 18:56,
      // review3 clears with APPROVE on curHead at 18:57 -> BOTH ACCEPT
      const seq3 = evalBoth([
        {
          author: { login: 'windingwind' },
          state: 'COMMENTED',
          body: `VERDICT: APPROVE\nReviewer: dsh-codex-review4 at ${curHead.slice(0, 7)}`,
          commit: { oid: curHead },
          submittedAt: '2027-01-01T18:55:00Z',
        },
        {
          author: { login: 'windingwind' },
          state: 'COMMENTED',
          body: `VERDICT: REQUEST-CHANGES\nReviewer: dsh-codex-review3 at ${curHead.slice(0, 7)}`,
          commit: { oid: curHead },
          submittedAt: '2027-01-01T18:56:00Z',
        },
        {
          author: { login: 'windingwind' },
          state: 'COMMENTED',
          body: `VERDICT: APPROVE\nReviewer: dsh-codex-review3 at ${curHead.slice(0, 7)}`,
          commit: { oid: curHead },
          submittedAt: '2027-01-01T18:57:00Z',
        },
      ])
      assert.equal(seq3.loopEnqueues, true)
      assert.equal(seq3.train.ok, true, seq3.train.reason)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
