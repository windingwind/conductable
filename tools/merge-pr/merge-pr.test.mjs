/**
 * Unit tests for `tools/merge-pr` with stubbed git/gh adapters (zero external deps).
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'
import { createLiveBatchAdapter } from './batch.mjs'
import {
  acquireTrainLock,
  checkLaneOwnership,
  checkStaticGuards,
  createLiveAdapter,
  evaluateChecks,
  runMergePr,
} from './index.mjs'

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
      { name: 'verify', conclusion: 'SUCCESS' },
      { name: 'host', conclusion: 'SUCCESS', databaseId: 1001 },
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
    getCheckRunAnnotations() {
      return { ok: true, annotations: [] }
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
  it('merges cleanly when all 4 guards pass and supports --dry-run without merging', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'merge-pr-basic-'))
    const lockDir = join(tmp, 'merge-train.lock')
    try {
      const dryStub = makeStubAdapter()
      const dry = await runMergePr({ prNumber: 57, dryRun: true, lockDir, adapter: dryStub.adapter })
      assert.equal(dry.ok, true)
      assert.equal(dry.action, 'dry-run-merge')
      assert.equal(dryStub.calls.some((c) => c[0] === 'mergePr'), false)

      const liveStub = makeStubAdapter()
      const live = await runMergePr({
        prNumber: 57,
        dryRun: false,
        lockDir,
        log: () => {},
        adapter: liveStub.adapter,
      })
      assert.equal(live.ok, true)
      assert.equal(live.action, 'merged')
      assert.deepEqual(
        liveStub.calls.find((c) => c[0] === 'mergePr'),
        ['mergePr', 57, HEAD_A],
      )
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('merge train: acquires lock, updates branch if behind, polls CI until green, re-checks, merges, and releases lock', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'merge-pr-train-'))
    const lockDir = join(tmp, 'merge-train.lock')
    let nowMs = 1_000_000
    let updated = false
    let pollCount = 0
    const logs = []

    try {
      const stub = makeStubAdapter({
        methods: {
          isAncestor: (anc, desc) => desc === MERGE_B || anc === BASE_TIP,
          getParents: (sha) => (sha === MERGE_B ? [HEAD_A, BASE_TIP] : []),
          getRemergeDiff: () => '',
          updateBranch: (n) => {
            stub.calls.push(['updateBranch', n])
            updated = true
          },
          viewPr: () => {
            if (!updated) {
              return {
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
                    author: { login: 'dsh-codex-review4' },
                    state: 'COMMENTED',
                    body: 'VERDICT: APPROVE',
                    commit: { oid: HEAD_A },
                    submittedAt: '2027-01-01T02:00:00Z',
                  },
                ],
                comments: [],
                checks: [{ name: 'verify', conclusion: 'SUCCESS' }, { name: 'host', conclusion: 'SUCCESS' }],
              }
            }
            pollCount += 1
            // Poll 1: no checks yet; Poll 2: host queued; Poll 3+: all green
            const checks =
              pollCount === 1
                ? []
                : pollCount === 2
                  ? [
                      { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' },
                      { name: 'host', status: 'QUEUED', conclusion: '' },
                    ]
                  : [
                      { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' },
                      { name: 'host', status: 'COMPLETED', conclusion: 'SUCCESS', databaseId: 1002 },
                      { name: 'main-via-pr', status: 'COMPLETED', conclusion: 'SKIPPED' },
                    ]
            return {
              number: 57,
              state: 'OPEN',
              baseRefName: 'integration/m2',
              headRefName: 'lane/L10-pr-loop',
              headRefOid: MERGE_B,
              mergeable: 'MERGEABLE',
              body: 'Clean PR body.',
              files: ['tools/pr-loop/index.mjs'],
              reviews: [
                {
                  author: { login: 'dsh-codex-review4' },
                  state: 'COMMENTED',
                  body: 'VERDICT: APPROVE',
                  commit: { oid: HEAD_A },
                  submittedAt: '2027-01-01T02:00:00Z',
                },
              ],
              comments: [],
              checks,
            }
          },
        },
      })

      const res = await runMergePr({
        prNumber: 57,
        dryRun: false,
        lockDir,
        ciPollMs: 100,
        ciTimeoutMs: 60_000,
        now: () => nowMs,
        sleep: async (ms) => {
          nowMs += ms
        },
        log: (m) => logs.push(m),
        adapter: stub.adapter,
      })

      assert.equal(res.ok, true)
      assert.equal(res.action, 'merged')
      assert.equal(res.headRefOid, MERGE_B)
      assert.equal(stub.calls.some((c) => c[0] === 'updateBranch'), true)
      assert.deepEqual(
        stub.calls.find((c) => c[0] === 'mergePr'),
        ['mergePr', 57, MERGE_B],
      )

      // Verify lock was released by immediately acquiring it again
      const nextLock = await acquireTrainLock({ label: 'after-merge', lockDir, log: () => {} })
      nextLock.release()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('aborts immediately and releases lock on red CI or CI timeout (rule 2)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'merge-pr-ci-fail-'))
    const lockDir = join(tmp, 'merge-train.lock')
    try {
      // 1. Red CI (host:FAILURE)
      const failStub = makeStubAdapter({
        pr: {
          checks: [
            { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' },
            { name: 'host', status: 'COMPLETED', conclusion: 'FAILURE' },
          ],
        },
      })
      const failRes = await runMergePr({
        prNumber: 57,
        dryRun: false,
        lockDir,
        log: () => {},
        adapter: failStub.adapter,
      })
      assert.equal(failRes.ok, false)
      assert.equal(failRes.action, 'refused')
      assert.match(failRes.message, /host:FAILURE/)
      assert.equal(failStub.calls.some((c) => c[0] === 'mergePr'), false)

      // Verify lock was released after failure
      const afterFail = await acquireTrainLock({ label: 'after-fail', lockDir, log: () => {} })
      afterFail.release()

      // 2. CI timeout (host stays QUEUED past ciTimeoutMs)
      let nowMs = 5_000_000
      const timeoutStub = makeStubAdapter({
        pr: {
          checks: [
            { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' },
            { name: 'host', status: 'QUEUED', conclusion: '' },
          ],
        },
      })
      const timeoutRes = await runMergePr({
        prNumber: 57,
        dryRun: false,
        lockDir,
        ciTimeoutMs: 500,
        ciPollMs: 200,
        now: () => nowMs,
        sleep: async (ms) => {
          nowMs += ms
        },
        log: () => {},
        adapter: timeoutStub.adapter,
      })
      assert.equal(timeoutRes.ok, false)
      assert.equal(timeoutRes.action, 'refused')
      assert.match(timeoutRes.message, /timed out/)

      // 3. Behind PR with terminal host:FAILURE on original head must abort BEFORE updateBranch/mergePr and release lock
      const behindRedStub = makeStubAdapter({
        pr: {
          checks: [
            { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' },
            { name: 'host', status: 'COMPLETED', conclusion: 'FAILURE' },
          ],
        },
        methods: {
          isAncestor: () => false,
        },
      })
      const behindRedRes = await runMergePr({
        prNumber: 57,
        dryRun: false,
        lockDir,
        log: () => {},
        adapter: behindRedStub.adapter,
      })
      assert.equal(behindRedRes.ok, false)
      assert.equal(behindRedRes.action, 'refused')
      assert.match(behindRedRes.message, /host:FAILURE/)
      assert.equal(behindRedStub.calls.some((c) => c[0] === 'updateBranch'), false)
      assert.equal(behindRedStub.calls.some((c) => c[0] === 'mergePr'), false)

      const afterBehindRed = await acquireTrainLock({ label: 'after-behind-red', lockDir, log: () => {} })
      afterBehindRed.release()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('enforces FIFO merge-train lock order (incl. 8 simultaneous same-ms arrivals), stale-PID takeover, and refuses foreign lock entries', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'merge-pr-lock-'))
    const lockDir = join(tmp, 'merge-train.lock')
    try {
      // 1. Multi-process simultaneous same-ms FIFO ordering: 8 separate Node processes enqueued
      //    at the exact same millisecond (1700000000000) behind a held lock must acquire in exact order 0..7
      const holder = await acquireTrainLock({
        label: 'PR #0',
        lockDir,
        now: () => 1_700_000_000_000 - 1000,
        log: () => {},
      })
      const trainLockUrl = pathToFileURL(resolve('tools/merge-pr/train-lock.mjs')).href
      const childScript = `
        import { acquireTrainLock } from ${JSON.stringify(trainLockUrl)};
        const idx = Number(process.env.WAITER_IDX);
        const lock = await acquireTrainLock({
          label: 'PR #' + idx,
          lockDir: process.env.LOCK_DIR,
          now: () => 1700000000000,
          pollMs: 15,
          log: (m) => { if (m.includes('waiting for')) process.stdout.write('QUEUED\\n'); },
        });
        process.stdout.write('ACQUIRED:' + idx + '\\n');
        lock.release();
      `
      const acquiredOrder = []
      const children = []
      for (let i = 0; i < 8; i += 1) {
        const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
          env: { ...process.env, LOCK_DIR: lockDir, WAITER_IDX: String(i) },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let queuedResolve
        const queuedPromise = new Promise((r) => {
          queuedResolve = r
        })
        let buf = ''
        child.stdout.on('data', (chunk) => {
          buf += chunk.toString('utf8')
          for (const line of buf.split('\n')) {
            if (line === 'QUEUED') queuedResolve()
            if (line.startsWith('ACQUIRED:')) acquiredOrder.push(Number(line.slice('ACQUIRED:'.length)))
          }
          buf = buf.slice(buf.lastIndexOf('\n') + 1)
        })
        const exitPromise = new Promise((res, rej) => {
          let stderr = ''
          child.stderr.on('data', (d) => {
            stderr += d.toString('utf8')
          })
          child.on('exit', (code) => (code === 0 ? res() : rej(new Error(`child ${i} exited ${code}: ${stderr}`))))
        })
        await queuedPromise
        children.push(exitPromise)
      }
      holder.release()
      await Promise.all(children)
      assert.deepEqual(acquiredOrder, [0, 1, 2, 3, 4, 5, 6, 7])

      // 2. Stale-PID takeover
      const staleLock = await acquireTrainLock({
        label: 'PR #99-stale',
        lockDir,
        pid: 99999,
        now: () => 3000,
        isAlive: (pid) => pid !== 99999,
        log: () => {},
      })
      // Simulate crash: do NOT call staleLock.release(); next waiter takes over
      void staleLock
      const takeoverLogs = []
      const lockAfterStale = await acquireTrainLock({
        label: 'PR #100',
        lockDir,
        pid: 1004,
        now: () => 4000,
        isAlive: (pid) => pid !== 99999,
        log: (m) => takeoverLogs.push(m),
      })
      assert.equal(takeoverLogs.some((l) => l.includes('took over stale lock of pid 99999')), true)
      lockAfterStale.release()

      // 3. Foreign entry in lockDir is refused and never deleted
      mkdirSync(lockDir, { recursive: true })
      writeFileSync(join(lockDir, 'stranger.txt'), 'do not touch')
      await assert.rejects(
        () => acquireTrainLock({ label: 'PR #101', lockDir, log: () => {} }),
        /not a merge-train lock, refusing to touch it/,
      )
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('supports --coordinator to skip ONLY ownership/coordinator-file checks while keeping base=integration/m2, gate-approval naming, and other gates', async () => {
    const gatePrBare = {
      baseRefName: 'integration/m2',
      headRefName: 'coord/update-gates',
      files: ['.github/workflows/ci.yml', 'tests/suites.json', 'packages/api-v1/src/index.ts'],
      reviews: [
        {
          author: { login: 'dsh-codex-review3' },
          state: 'COMMENTED',
          body: 'VERDICT: APPROVE',
          commit: { oid: HEAD_A },
          submittedAt: '2027-01-01T02:00:00Z',
        },
      ],
    }

    const gatePrNamed = {
      ...gatePrBare,
      reviews: [
        {
          author: { login: 'dsh-codex-review3' },
          state: 'COMMENTED',
          body: 'VERDICT: APPROVE\nApproved gate updates in .github/workflows/ci.yml and tests/suites.json.',
          commit: { oid: HEAD_A },
          submittedAt: '2027-01-01T02:00:00Z',
        },
      ],
    }

    // Without --coordinator -> refused
    const normalStub = makeStubAdapter({ pr: gatePrNamed })
    const normalRes = await runMergePr({ prNumber: 70, dryRun: true, adapter: normalStub.adapter })
    assert.equal(normalRes.ok, false)
    assert.match(normalRes.message, /coordinator merge/)

    // With --coordinator, bare "VERDICT: APPROVE" without naming gate files -> refused (owner decision D300b/D303)
    const bareStub = makeStubAdapter({ pr: gatePrBare })
    const bareRes = await runMergePr({ prNumber: 70, dryRun: true, coordinator: true, adapter: bareStub.adapter })
    assert.equal(bareRes.ok, false)
    assert.match(bareRes.message, /gate change approval must explicitly name/)

    // With --coordinator, approval naming a DIFFERENT file (docs/pending-gates.json.example) -> refused
    const wrongFileStub = makeStubAdapter({
      pr: {
        baseRefName: 'integration/m2',
        headRefName: 'coord/update-pending-gates',
        files: ['tests/pending-gates.json'],
        reviews: [
          {
            author: { login: 'dsh-codex-review4' },
            state: 'COMMENTED',
            body: 'VERDICT: APPROVE\ndocs/pending-gates.json.example formatting',
            commit: { oid: HEAD_A },
            submittedAt: '2027-01-01T02:00:00Z',
          },
        ],
      },
    })
    const wrongFileRes = await runMergePr({ prNumber: 70, dryRun: true, coordinator: true, adapter: wrongFileStub.adapter })
    assert.equal(wrongFileRes.ok, false)
    assert.match(wrongFileRes.message, /gate change approval must explicitly name/)

    // With --coordinator, descriptive approval naming exact gate files -> allowed
    const coordStub = makeStubAdapter({ pr: gatePrNamed })
    const coordRes = await runMergePr({ prNumber: 70, dryRun: true, coordinator: true, adapter: coordStub.adapter })
    assert.equal(coordRes.ok, true)
    assert.equal(coordRes.action, 'dry-run-merge')

    // With --coordinator --base main -> STILL refused (base=integration/m2 is unconditional)
    const coordMain = makeStubAdapter({ pr: { ...gatePrNamed, baseRefName: 'main' } })
    const rMain = await runMergePr({
      prNumber: 70,
      dryRun: true,
      coordinator: true,
      baseBranch: 'main',
      adapter: coordMain.adapter,
    })
    assert.equal(rMain.ok, false)
    assert.match(rMain.message, /integration\/m2/)

    // With --coordinator, still refuses missing reviewer verdict!
    const coordNoReview = makeStubAdapter({ pr: { ...gatePrNamed, reviews: [] } })
    const rNoRev = await runMergePr({ prNumber: 70, dryRun: true, coordinator: true, adapter: coordNoReview.adapter })
    assert.equal(rNoRev.ok, false)
    assert.match(rNoRev.message, /no-verdict/)

    // With --coordinator, still refuses unresolved NEED:!
    const coordNeed = makeStubAdapter({ pr: { ...gatePrNamed, body: 'NEED: owner signoff' } })
    const rNeed = await runMergePr({ prNumber: 70, dryRun: true, coordinator: true, adapter: coordNeed.adapter })
    assert.equal(rNeed.ok, false)
    assert.match(rNeed.message, /unresolved NEED:/)
  })

  it('honors conflict-free sync-merge exception (empty --remerge-diff) and rejects conflicted sync merges (rule 3)', async () => {
    const cleanMerge = makeStubAdapter({
      pr: { headRefOid: MERGE_B },
      methods: {
        getParents: (sha) => (sha === MERGE_B ? [HEAD_A, BASE_TIP] : []),
        getRemergeDiff: () => '',
        isAncestor: () => true,
      },
    })
    const okRes = await runMergePr({ prNumber: 57, dryRun: true, adapter: cleanMerge.adapter })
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
    const badRes = await runMergePr({ prNumber: 57, dryRun: true, adapter: conflictedMerge.adapter })
    assert.equal(badRes.ok, false)
    assert.equal(badRes.action, 'refused')
    assert.match(badRes.message, /stale-verdict/)
  })

  it('keeps asked reviewers across history and requires Codex + Claude with explicit attribution and exact SHA (Majors 2 & 3)', async () => {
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
    const r1 = await runMergePr({ prNumber: 57, dryRun: true, adapter: droppedReviewer.adapter })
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
    const r2 = await runMergePr({ prNumber: 57, dryRun: true, adapter: missingCodex.adapter })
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
    const r3 = await runMergePr({ prNumber: 57, dryRun: true, adapter: wrongShaComment.adapter })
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
    assert.equal((await runMergePr({ prNumber: 57, dryRun: true, adapter: bothApproved.adapter })).ok, true)
  })

  it('refuses coordinator-only files (incl. scripts/architecture/) and non-integration/m2 base (Major 1 & rule 4)', async () => {
    for (const protectedFile of [
      'tests/suites.json',
      'tests/pending-gates.json',
      '.github/workflows/ci.yml',
      'tests/architecture/boundaries.test.ts',
      'scripts/architecture/import-scanner.ts',
      'packages/api-v1/src/index.ts',
    ]) {
      const stub = makeStubAdapter({ pr: { files: [protectedFile] } })
      const res = await runMergePr({ prNumber: 57, dryRun: true, adapter: stub.adapter })
      assert.equal(res.ok, false, protectedFile)
      assert.match(res.message, /coordinator merge/, protectedFile)
    }

    const mainBase = makeStubAdapter({ pr: { baseRefName: 'main' } })
    const resMain = await runMergePr({ prNumber: 57, dryRun: true, baseBranch: 'main', adapter: mainBase.adapter })
    assert.equal(resMain.ok, false)
    assert.match(resMain.message, /integration\/m2/)
  })

  it('enforces lane ownership and blocks unresolved NEED: lines unless explicitly confirmed (Major 4)', async () => {
    // Out-of-ownership file on lane/L10-merge-pr
    const outOfScope = makeStubAdapter({
      pr: {
        headRefName: 'lane/L10-merge-pr',
        files: ['packages/session/src/index.ts'],
      },
    })
    const rScope = await runMergePr({ prNumber: 57, dryRun: true, adapter: outOfScope.adapter })
    assert.equal(rScope.ok, false)
    assert.match(rScope.message, /lane ownership violation/)

    // Unresolved NEED: in body
    const withNeed = makeStubAdapter({
      pr: { body: 'Summary\nNEED: coordinator decision pending' },
    })
    const rNeed = await runMergePr({ prNumber: 57, dryRun: true, adapter: withNeed.adapter })
    assert.equal(rNeed.ok, false)
    assert.match(rNeed.message, /unresolved NEED:/)

    // Confirmed resolved NEED: passes
    const rConfirmed = await runMergePr({
      prNumber: 57,
      dryRun: true,
      confirmNeedsResolved: true,
      adapter: withNeed.adapter,
    })
    assert.equal(rConfirmed.ok, true)
  })

  it('rejects untrusted commenter verdicts, keeps ambiguous REQUEST-CHANGES blocking, refuses unknown lanes, and allows L4 provider-dsh contract test (Round-2 Majors 1-2 + Minor)', async () => {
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
      const rUntrusted = await runMergePr({ prNumber: 57, dryRun: true, adapter: untrustedStub.adapter })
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
    const rExact = await runMergePr({ prNumber: 57, dryRun: true, adapter: exactLoginStub.adapter })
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
      const rSingleCopy = await runMergePr({ prNumber: 57, dryRun: true, adapter: singleCopyStub.adapter })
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
    const rSingleExact = await runMergePr({ prNumber: 57, dryRun: true, adapter: singleExactStub.adapter })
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
    const rAmbig = await runMergePr({ prNumber: 57, dryRun: true, adapter: ambiguousClear.adapter })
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
    const rPartial = await runMergePr({ prNumber: 57, dryRun: true, adapter: partialHandleReapproved.adapter })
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
    const rReapproved = await runMergePr({ prNumber: 57, dryRun: true, adapter: explicitReapproved.adapter })
    assert.equal(rReapproved.ok, true)
    assert.equal(rReapproved.action, 'dry-run-merge')

    // 3. Unknown lane number (lane/L99-other) and unrecognized branch format must be refused
    for (const badBranch of ['lane/L99-other', 'feat/random-branch']) {
      const unknownLane = makeStubAdapter({ pr: { headRefName: badBranch } })
      const rBad = await runMergePr({ prNumber: 57, dryRun: true, adapter: unknownLane.adapter })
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
    assert.equal((await runMergePr({ prNumber: 57, dryRun: true, adapter: l4Contract.adapter })).ok, true)
  })

  it('honors authoritative line-2 Reviewer signature over URL hex tokens and rejects wrong signed SHA', async () => {
    const signedWithUrl = makeStubAdapter({
      pr: {
        reviews: [],
        comments: [
          {
            author: { login: 'windingwind' },
            body: `VERDICT: APPROVE\nReviewer: dsh-codex-review4 at ${HEAD_A.slice(0, 7)}\nSupersedes [existing approval](https://github.com/windingwind/conductable/pull/75#pullrequestreview-6583142797).`,
            createdAt: '2027-01-01T02:00:00Z',
          },
        ],
      },
    })
    assert.equal((await runMergePr({ prNumber: 57, dryRun: true, adapter: signedWithUrl.adapter })).ok, true)

    const signedWrongSha = makeStubAdapter({
      pr: {
        reviews: [],
        comments: [
          {
            author: { login: 'windingwind' },
            body: `VERDICT: APPROVE\nReviewer: dsh-codex-review4 at 1234567\nMentions ${HEAD_A.slice(0, 7)} in body.`,
            createdAt: '2027-01-01T02:00:00Z',
          },
        ],
      },
    })
    const rWrong = await runMergePr({ prNumber: 57, dryRun: true, adapter: signedWrongSha.adapter })
    assert.equal(rWrong.ok, false)
    assert.match(rWrong.message, /stale-verdict/)
  })

  it('allows wave host-test prefixes per lane and each lane own docs/assumptions/L<n>.md while rejecting cross-lane edits', () => {
    const allowedCases = [
      ['lane/L1-host-restart', 'tests/host/session-restart/restart.test.ts'],
      ['lane/L2-codex-host', 'tests/host/codex/codex-host.test.ts'],
      ['lane/L3-claude-host', 'tests/host/claude/claude-host.test.ts'],
      ['lane/L4-host-plugins', 'tests/host/plugins/lifecycle.test.ts'],
      ['lane/L4-host-support', 'tests/host/support/helpers.ts'],
      ['lane/L5-host-tools', 'tests/host/agent-tools/attach.test.ts'],
      ['lane/L7-host-creds', 'tests/host/credentials/canary.test.ts'],
      ['lane/L8-host-e2e', 'tests/host/e2e/matrix.test.ts'],
    ]
    for (const [branch, file] of allowedCases) {
      const res = checkLaneOwnership(branch, [file])
      assert.equal(res.ok, true, `${branch} should own ${file}`)
      assert.deepEqual(res.outOfScope, [])
    }

    // Every lane 1..10 owns its own docs/assumptions/L<n>.md, never another lane's
    for (let n = 1; n <= 10; n += 1) {
      const own = checkLaneOwnership(`lane/L${n}-hygiene`, [`docs/assumptions/L${n}.md`])
      assert.equal(own.ok, true, `L${n} should own docs/assumptions/L${n}.md`)
      const otherNum = n === 10 ? 1 : n + 1
      const cross = checkLaneOwnership(`lane/L${n}-hygiene`, [`docs/assumptions/L${otherNum}.md`])
      assert.equal(cross.ok, false, `L${n} must not own docs/assumptions/L${otherNum}.md`)
    }

    // Cross-lane host-test edits must still be rejected
    assert.equal(checkLaneOwnership('lane/L2-codex-host', ['tests/host/claude/claude-host.test.ts']).ok, false)
    assert.equal(checkLaneOwnership('lane/L5-host-tools', ['tests/host/support/helpers.ts']).ok, false)
    assert.equal(checkLaneOwnership('lane/L7-host-creds', ['tests/host/e2e/matrix.test.ts']).ok, false)

    // L6 compat fixture/script/test paths and L10 docs/adr/
    for (const file of [
      'tests/compat/api-v1-consumer.test.ts',
      'scripts/compat/build-rc-fixture.mjs',
      'fixtures/legacy-plugins/api-v1-rc-fixture.json',
    ]) {
      assert.equal(checkLaneOwnership('lane/L6-compat-rc-fixture-v2', [file]).ok, true, `L6 should own ${file}`)
      assert.equal(checkLaneOwnership('lane/L5-other', [file]).ok, false, `L5 must not own ${file}`)
    }
    assert.equal(
      checkLaneOwnership('lane/L10-adr', ['docs/adr/0009-ui-and-examples.md', 'docs/adr/README.md'], {
        fileExistsOnBase: () => false,
      }).ok,
      true,
    )
    assert.equal(
      checkLaneOwnership('lane/L2-adr', ['docs/adr/0009-ui-and-examples.md', 'docs/adr/README.md'], {
        fileExistsOnBase: () => false,
      }).ok,
      true,
    )
    // Editing an existing unowned ADR stays out of scope for every lane (only explicitly owned ADRs allow M/MODIFIED)
    assert.equal(
      checkLaneOwnership('lane/L10-adr', ['docs/adr/0001-repo-and-toolchain.md'], {
        fileExistsOnBase: () => true,
      }).ok,
      false,
    )
    assert.equal(
      checkLaneOwnership('lane/L2-adr', ['docs/adr/0001-repo-and-toolchain.md'], {
        fileExistsOnBase: () => true,
      }).ok,
      false,
    )
    // Fails closed if fileExistsOnBase is omitted or returns non-false (e.g. undefined)
    assert.equal(checkLaneOwnership('lane/L2-adr', ['docs/adr/0009-ui-and-examples.md']).ok, false)
    assert.equal(
      checkLaneOwnership('lane/L2-adr', ['docs/adr/0009-ui-and-examples.md'], {
        fileExistsOnBase: () => /** @type {any} */ (undefined),
      }).ok,
      false,
    )

    // Major 2: Renaming an existing ADR (changeType RENAMED or --no-renames D+A) MUST be refused for both L2 and L10
    for (const branch of ['lane/L2-adr-rename', 'lane/L10-adr-rename']) {
      const renamedOnlyDest = checkStaticGuards({
        pr: {
          state: 'OPEN',
          baseRefName: 'integration/m2',
          headRefName: branch,
          headRefOid: HEAD_A,
          mergeable: 'MERGEABLE',
          files: ['docs/adr/0020-new.md'],
          fileChangeTypes: { 'docs/adr/0020-new.md': 'RENAMED' },
          body: '',
          comments: [],
        },
        prNumber: 111,
        baseBranch: 'integration/m2',
        coordinator: false,
        confirmNeedsResolved: false,
        fileExistsOnBase: (p) => p !== 'docs/adr/0020-new.md',
      })
      assert.ok(renamedOnlyDest, `${branch} should refuse RENAMED ADR`)
      assert.match(renamedOnlyDest.message, /lane ownership violation/)

      const renamedWithNoRenamesDiff = checkStaticGuards({
        pr: {
          state: 'OPEN',
          baseRefName: 'integration/m2',
          headRefName: branch,
          headRefOid: HEAD_A,
          mergeable: 'MERGEABLE',
          files: ['docs/adr/0020-new.md'],
          body: '',
          comments: [],
        },
        prNumber: 111,
        baseBranch: 'integration/m2',
        coordinator: false,
        confirmNeedsResolved: false,
        fileExistsOnBase: (p) => p === 'docs/adr/0005-storage.md',
        listChangedFilesNoRenames: () => ({
          ok: true,
          entries: [
            { status: 'D', path: 'docs/adr/0005-storage.md' },
            { status: 'A', path: 'docs/adr/0020-new.md' },
          ],
        }),
      })
      assert.ok(renamedWithNoRenamesDiff, `${branch} should refuse rename source D docs/adr/0005-storage.md`)
      assert.match(renamedWithNoRenamesDiff.message, /docs\/adr\/0005-storage\.md/)
    }

    // Cross-directory rename out of docs/adr/ into owned docs/delivery/ MUST ALSO be refused via listChangedFilesNoRenames
    const crossDirRename = checkStaticGuards({
      pr: {
        state: 'OPEN',
        baseRefName: 'integration/m2',
        headRefName: 'lane/L10-docs',
        headRefOid: HEAD_A,
        mergeable: 'MERGEABLE',
        files: ['docs/delivery/storage.md'],
        fileChangeTypes: { 'docs/delivery/storage.md': 'RENAMED' },
        body: '',
        comments: [],
      },
      prNumber: 111,
      baseBranch: 'integration/m2',
      coordinator: false,
      confirmNeedsResolved: false,
      fileExistsOnBase: (p) => p === 'docs/adr/0005-storage.md',
      listChangedFilesNoRenames: () => ({
        ok: true,
        entries: [
          { status: 'D', path: 'docs/adr/0005-storage.md' },
          { status: 'A', path: 'docs/delivery/storage.md' },
        ],
      }),
    })
    assert.ok(crossDirRename, 'L10 must refuse cross-directory rename out of docs/adr/')
    assert.match(crossDirRename.message, /docs\/adr\/0005-storage\.md/)

    // Major 1: Both live adapters MUST fail closed (fileExistsOnBase -> true) when git ls-tree exits 128
    const tmp = mkdtempSync(join(tmpdir(), 'merge-pr-lstree-fail-'))
    const binDir = join(tmp, 'bin')
    const fakeRepo = join(tmp, 'repo')
    mkdirSync(binDir, { recursive: true })
    mkdirSync(join(fakeRepo, '.git'), { recursive: true })
    const stubGit = join(binDir, 'git')
    writeFileSync(
      stubGit,
      `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args.includes('ls-tree')) {
  process.stderr.write('fatal: bad object\\n')
  process.exit(128)
}
process.exit(0)
`,
    )
    chmodSync(stubGit, 0o755)
    const prevPath = process.env.PATH
    process.env.PATH = `${binDir}:${prevPath ?? ''}`
    try {
      const liveAdapter = createLiveAdapter({ repo: 'windingwind/conductable', baseBranch: 'integration/m2' })
      const liveBatchAdapter = createLiveBatchAdapter({
        repo: 'windingwind/conductable',
        baseBranch: 'integration/m2',
        repoRoot: fakeRepo,
        trainDir: tmp,
      })
      assert.equal(liveAdapter.fileExistsOnBase('docs/adr/0005-storage.md'), true)
      assert.equal(liveBatchAdapter.fileExistsOnBase('docs/adr/0005-storage.md'), true)
      assert.equal(
        checkLaneOwnership('lane/L2-test', ['docs/adr/0005-storage.md'], {
          fileExistsOnBase: liveAdapter.fileExistsOnBase,
        }).ok,
        false,
      )
      assert.equal(
        checkLaneOwnership('lane/L2-test', ['docs/adr/0005-storage.md'], {
          fileExistsOnBase: liveBatchAdapter.fileExistsOnBase,
        }).ok,
        false,
      )
    } finally {
      process.env.PATH = prevPath
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('deduplicates statusCheckRollup by check name using the latest run so earlier draft verify:SKIPPED does not poison newer verify:SUCCESS', () => {
    // Repro of PR #92: draft-PR verify:SKIPPED followed by ready-for-review verify:SUCCESS
    const draftThenReady = [
      { name: 'verify', status: 'COMPLETED', conclusion: 'SKIPPED', startedAt: '2027-01-01T16:00:00Z', completedAt: '2027-01-01T16:00:05Z' },
      { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2027-01-01T16:10:00Z', completedAt: '2027-01-01T16:11:30Z' },
      { name: 'host', status: 'COMPLETED', conclusion: 'SKIPPED', startedAt: '2027-01-01T16:00:00Z' },
      { name: 'host', status: 'COMPLETED', conclusion: 'SKIPPED', startedAt: '2027-01-01T16:11:31Z' },
    ]
    assert.equal(evaluateChecks(draftThenReady, { allowSkippedHost: true }).ok, true)

    // Reverse order in array (newer timestamp appears earlier) must still pick the newer SUCCESS
    const outOfOrder = [draftThenReady[1], draftThenReady[0], draftThenReady[3], draftThenReady[2]]
    assert.equal(evaluateChecks(outOfOrder, { allowSkippedHost: true }).ok, true)

    // Newer FAILURE must override older SUCCESS
    const successThenFail = [
      { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2027-01-01T16:00:00Z' },
      { name: 'verify', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2027-01-01T16:10:00Z' },
      { name: 'host', status: 'COMPLETED', conclusion: 'SKIPPED', startedAt: '2027-01-01T16:10:01Z' },
    ]
    const rFail = evaluateChecks(successThenFail, { allowSkippedHost: true })
    assert.equal(rFail.ok, false)
    assert.match(rFail.failed.join(','), /verify:FAILURE/)

    // Newer IN_PROGRESS (completedAt sentinel 0001-01-01) must override older SUCCESS
    const successThenPending = [
      { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2027-01-01T16:00:00Z', completedAt: '2027-01-01T16:01:00Z' },
      { name: 'verify', status: 'IN_PROGRESS', conclusion: '', startedAt: '2027-01-01T16:10:00Z', completedAt: '0001-01-01T00:00:00Z' },
      { name: 'host', status: 'COMPLETED', conclusion: 'SKIPPED', startedAt: '2027-01-01T16:01:01Z' },
    ]
    const rPend = evaluateChecks(successThenPending, { allowSkippedHost: true })
    assert.equal(rPend.ok, false)
    assert.match(rPend.pending.join(','), /verify:IN_PROGRESS/)

    // Tied startedAt: later completedAt FAILURE must beat earlier completedAt SUCCESS in BOTH input orders
    const tiedStartFail = {
      name: 'verify',
      status: 'COMPLETED',
      conclusion: 'FAILURE',
      startedAt: '2027-01-01T10:00:00Z',
      completedAt: '2027-01-01T10:02:00Z',
    }
    const tiedStartOk = {
      name: 'verify',
      status: 'COMPLETED',
      conclusion: 'SUCCESS',
      startedAt: '2027-01-01T10:00:00Z',
      completedAt: '2027-01-01T10:01:00Z',
    }
    const hostSkip = { name: 'host', status: 'COMPLETED', conclusion: 'SKIPPED', startedAt: '2027-01-01T10:02:01Z' }
    for (const pair of [
      [tiedStartFail, tiedStartOk, hostSkip],
      [tiedStartOk, tiedStartFail, hostSkip],
    ]) {
      const rTied = evaluateChecks(pair, { allowSkippedHost: true })
      assert.equal(rTied.ok, false)
      assert.match(rTied.failed.join(','), /verify:FAILURE/)
    }

    // Untimestamped QUEUED check (zero timestamps) must NOT be discarded in ANY permutation
    // (including all 6 permutations of [QUEUED, older FAILURE, newer SUCCESS])
    const queuedZero = {
      name: 'verify',
      status: 'QUEUED',
      conclusion: '',
      startedAt: '0001-01-01T00:00:00Z',
      completedAt: '0001-01-01T00:00:00Z',
    }
    const olderFail = {
      name: 'verify',
      status: 'COMPLETED',
      conclusion: 'FAILURE',
      startedAt: '2027-01-01T10:00:00Z',
      completedAt: '2027-01-01T10:01:00Z',
    }
    const newerOk = {
      name: 'verify',
      status: 'COMPLETED',
      conclusion: 'SUCCESS',
      startedAt: '2027-01-01T10:02:00Z',
      completedAt: '2027-01-01T10:03:00Z',
    }
    const permutations = [
      [queuedZero, olderFail, newerOk],
      [queuedZero, newerOk, olderFail],
      [olderFail, queuedZero, newerOk],
      [olderFail, newerOk, queuedZero],
      [newerOk, queuedZero, olderFail],
      [newerOk, olderFail, queuedZero],
    ]
    for (const triple of permutations) {
      const rQueued = evaluateChecks([...triple, hostSkip], { allowSkippedHost: true })
      assert.equal(rQueued.ok, false)
      assert.match(rQueued.pending.join(','), /verify:QUEUED/)
    }

    // Identical start and completion timestamps: SUCCESS deterministically beats SKIPPED in BOTH orders
    const sameTsOk = {
      name: 'verify',
      status: 'COMPLETED',
      conclusion: 'SUCCESS',
      startedAt: '2027-01-01T10:00:00Z',
      completedAt: '2027-01-01T10:01:00Z',
    }
    const sameTsSkip = {
      name: 'verify',
      status: 'COMPLETED',
      conclusion: 'SKIPPED',
      startedAt: '2027-01-01T10:00:00Z',
      completedAt: '2027-01-01T10:01:00Z',
    }
    for (const pair of [
      [sameTsOk, sameTsSkip, hostSkip],
      [sameTsSkip, sameTsOk, hostSkip],
    ]) {
      assert.equal(evaluateChecks(pair, { allowSkippedHost: true }).ok, true)
    }
  })

  it('enforces wave-2 LANE_OWNERSHIP split (L1..L9) and allows editing a lane-owned ADR while rejecting others', () => {
    const existingAdrOpts = {
      fileExistsOnBase: () => true,
      fileChangeTypes: {
        'docs/adr/0013-channel-adapters.md': 'M',
        'docs/adr/0014-install-upgrade-matrix.md': 'M',
        'docs/adr/0015-organization-templates.md': 'M',
      },
    }

    // L1: owns tests/host/conductor-decisions/ (ADR-0011); packages/coordination decision files stay out of scope (coordinator per PR)
    assert.equal(
      checkLaneOwnership('lane/L1-w2-decisions', [
        'packages/session/src/index.ts',
        'tests/host/conductor-decisions/dec-host.test.ts',
      ]).ok,
      true,
    )
    assert.equal(checkLaneOwnership('lane/L1-w2-decisions', ['packages/coordination/src/decisions.ts']).ok, false)

    // L2: tests/host/recovery/rec-02* only (not rec-01*)
    assert.equal(checkLaneOwnership('lane/L2-w2-rec02', ['tests/host/recovery/rec-02-crash-in-doubt.test.ts']).ok, true)
    assert.equal(checkLaneOwnership('lane/L2-w2-rec02', ['tests/host/recovery/rec-01-restart-order.test.ts']).ok, false)

    // L3: tests/e2e/scenarios/e03* only (not e04*)
    assert.equal(checkLaneOwnership('lane/L3-w2-e03', ['tests/e2e/scenarios/e03-hierarchy.test.ts']).ok, true)
    assert.equal(checkLaneOwnership('lane/L3-w2-e03', ['tests/e2e/scenarios/e04-escalation.test.ts']).ok, false)

    // L4: scripts/lib/install-*, docs/install/, and own docs/adr/0014-*; scripts/compat/ and others' ADRs rejected
    assert.equal(
      checkLaneOwnership(
        'lane/L4-w2-install',
        ['scripts/lib/install-matrix.mjs', 'docs/install/release-matrix.md', 'docs/adr/0014-install-upgrade-matrix.md'],
        existingAdrOpts,
      ).ok,
      true,
    )
    assert.equal(checkLaneOwnership('lane/L4-w2-install', ['scripts/compat/freeze-rc.mjs']).ok, false)
    assert.equal(checkLaneOwnership('lane/L4-w2-install', ['docs/adr/0015-organization-templates.md'], existingAdrOpts).ok, false)

    // L5: own docs/adr/0015-* allowed; others' ADRs rejected
    assert.equal(
      checkLaneOwnership('lane/L5-w2-templates', ['docs/adr/0015-organization-templates.md'], existingAdrOpts).ok,
      true,
    )
    assert.equal(
      checkLaneOwnership('lane/L5-w2-templates', ['docs/adr/0013-channel-adapters.md'], existingAdrOpts).ok,
      false,
    )

    // L7: packages/channel-feishu/ and own docs/adr/0013-* allowed; others' ADRs rejected
    assert.equal(
      checkLaneOwnership('lane/L7-w2-channels', ['packages/channel-feishu/src/index.ts', 'docs/adr/0013-channel-adapters.md'], existingAdrOpts).ok,
      true,
    )
    assert.equal(
      checkLaneOwnership('lane/L7-w2-channels', ['docs/adr/0014-install-upgrade-matrix.md'], existingAdrOpts).ok,
      false,
    )

    // L8: tests/compat/comp01*, scripts/compat/, fixtures/legacy-plugins/comp01*, docs/install/ allowed; comp02* rejected
    assert.equal(
      checkLaneOwnership('lane/L8-w2-comp01', [
        'tests/compat/comp01-frozen.test.ts',
        'scripts/compat/freeze-rc.mjs',
        'fixtures/legacy-plugins/comp01-rc0/package.json',
        'docs/install/manual-upgrade-check.md',
      ]).ok,
      true,
    )
    assert.equal(checkLaneOwnership('lane/L5-w2-templates', ['docs/install/manual-upgrade-check.md']).ok, false)
    assert.equal(checkLaneOwnership('lane/L8-w2-comp01', ['tests/compat/comp02-tarball-surface.test.ts']).ok, false)
    assert.equal(checkLaneOwnership('lane/L8-w2-comp01', ['fixtures/legacy-plugins/comp02-rc0/package.json']).ok, false)

    // L9: packages/session/src/**/recovery* and packages/messaging/src/**/recovery* stay out of scope (cross-lane; coordinator per PR)
    assert.equal(checkLaneOwnership('lane/L9-w2-recovery', ['tests/host/recovery/rec-01-restart-order.test.ts']).ok, true)
    assert.equal(checkLaneOwnership('lane/L9-w2-recovery', ['packages/session/src/domain/recovery.ts']).ok, false)
    assert.equal(checkLaneOwnership('lane/L9-w2-recovery', ['packages/messaging/src/infra/recovery.ts']).ok, false)

    // Owned-ADR deletion (D/DELETED) and rename (D+A) MUST be refused; only M/MODIFIED is allowed
    for (const [branch, adrPath] of [
      ['lane/L7-w2-channels', 'docs/adr/0013-channel-adapters.md'],
      ['lane/L4-w2-install', 'docs/adr/0014-install-upgrade-matrix.md'],
      ['lane/L5-w2-templates', 'docs/adr/0015-organization-templates.md'],
    ]) {
      assert.equal(
        checkLaneOwnership(branch, [adrPath], {
          fileExistsOnBase: () => true,
          fileChangeTypes: { [adrPath]: 'MODIFIED' },
        }).ok,
        true,
        `${branch} MODIFIED on owned ${adrPath} must be allowed`,
      )
      for (const badType of ['D', 'DELETED']) {
        assert.equal(
          checkLaneOwnership(branch, [adrPath], {
            fileExistsOnBase: () => true,
            fileChangeTypes: { [adrPath]: badType },
          }).ok,
          false,
          `${branch} ${badType} on owned ${adrPath} must be refused`,
        )
      }
      // Rename (D on existing owned ADR + A on replacement path) must be refused
      const renamedTarget = `${adrPath.replace(/\.md$/, '-renamed.md')}`
      assert.equal(
        checkLaneOwnership(branch, [adrPath, renamedTarget], {
          fileExistsOnBase: (p) => p === adrPath,
          fileChangeTypes: { [adrPath]: 'D', [renamedTarget]: 'A' },
        }).ok,
        false,
        `${branch} D+A rename of owned ${adrPath} must be refused`,
      )
      // Missing fileChangeTypes / missing fileExistsOnBase fails closed on existing owned ADR
      assert.equal(
        checkLaneOwnership(branch, [adrPath], { fileExistsOnBase: () => true }).ok,
        false,
      )
      assert.equal(checkLaneOwnership(branch, [adrPath]).ok, false)
    }
  })

  it('single-PR path reads host skipped annotations (fails closed on skipped/missing-id/API error) and allow-host-skip never applies to main', async () => {
    const { isAllowHostSkipPermitted, runBatchMergeTrain } = await import('./batch.mjs')
    const { checkSinglePrHostAnnotations, extractCheckRunId } = await import('./index.mjs')

    // allow-host-skip can NEVER apply to main
    assert.equal(isAllowHostSkipPermitted('main'), false)
    assert.equal(isAllowHostSkipPermitted('release/1.0'), false)
    assert.equal(isAllowHostSkipPermitted('integration/m2'), true)
    assert.equal(isAllowHostSkipPermitted('integration/w2'), true)

    const mainBatchRes = await runBatchMergeTrain({
      baseBranch: 'main',
      allowHostSkip: true,
      prNumbers: [57],
      adapter: makeStubAdapter().adapter,
    })
    assert.equal(mainBatchRes.ok, false)
    assert.match(mainBatchRes.message, /only targets integration\/m2, integration\/w2/)

    // extractCheckRunId parses databaseId and /job/<id> URLs
    assert.equal(extractCheckRunId({ databaseId: 4242 }), 4242)
    assert.equal(
      extractCheckRunId({ detailsUrl: 'https://github.com/windingwind/conductable/actions/runs/100/job/987654' }),
      987654,
    )
    assert.equal(extractCheckRunId({ detailsUrl: 'https://github.com/windingwind/conductable/actions/runs/100' }), null)

    // 1. Single-PR dry-run refuses when host=SUCCESS carries a "host skipped" warning annotation
    const hostSkippedPr = makeStubAdapter({
      pr: {
        checks: [
          { name: 'verify', conclusion: 'SUCCESS' },
          {
            name: 'host',
            conclusion: 'SUCCESS',
            detailsUrl: 'https://github.com/windingwind/conductable/actions/runs/100/job/555',
          },
        ],
      },
    })
    hostSkippedPr.adapter.getCheckRunAnnotations = (id) => {
      assert.equal(id, 555)
      return { ok: true, annotations: [{ title: 'host skipped', message: 'DSH mirror unreachable' }] }
    }
    const rDrySkipped = await runMergePr({ prNumber: 57, dryRun: true, adapter: hostSkippedPr.adapter })
    assert.equal(rDrySkipped.ok, false)
    assert.match(rDrySkipped.message, /NOT_VERIFIED: host job was SKIPPED \(DSH mirror unreachable\)/)

    // 2. Single-PR live run refuses before merge when host=SUCCESS carries "host skipped"
    const lockDir = mkdtempSync(join(tmpdir(), 'merge-pr-host-skip-lock-'))
    try {
      const rLiveSkipped = await runMergePr({
        prNumber: 57,
        dryRun: false,
        lockDir,
        adapter: hostSkippedPr.adapter,
        sleep: async () => {},
      })
      assert.equal(rLiveSkipped.ok, false)
      assert.equal(rLiveSkipped.action, 'refused')
      assert.match(rLiveSkipped.message, /NOT_VERIFIED: host job was SKIPPED/)

      // 3. Fails closed on missing host check-run ID and unreadable annotations
      const missingIdRes = checkSinglePrHostAnnotations(
        [
          { name: 'verify', conclusion: 'SUCCESS' },
          { name: 'host', conclusion: 'SUCCESS' },
        ],
        { getCheckRunAnnotations: () => ({ ok: true, annotations: [] }) },
      )
      assert.equal(missingIdRes.ok, false)
      assert.match(missingIdRes.reason, /check-run ID missing/)

      const apiErrRes = checkSinglePrHostAnnotations(
        [
          { name: 'verify', conclusion: 'SUCCESS' },
          { name: 'host', conclusion: 'SUCCESS', databaseId: 777 },
        ],
        { getCheckRunAnnotations: () => ({ ok: false, error: 'HTTP 502' }) },
      )
      assert.equal(apiErrRes.ok, false)
      assert.match(apiErrRes.reason, /unable to read host check-run annotations.*HTTP 502/)

      // 3b. Missing lookup method fails closed on host=SUCCESS, but intentional host=SKIPPED is allowed
      const missingMethodRes = checkSinglePrHostAnnotations(
        [
          { name: 'verify', conclusion: 'SUCCESS' },
          { name: 'host', conclusion: 'SUCCESS', databaseId: 777 },
        ],
        {},
      )
      assert.equal(missingMethodRes.ok, false)
      assert.match(missingMethodRes.reason, /host annotation lookup unavailable/)

      const skippedHostNoMethod = checkSinglePrHostAnnotations(
        [
          { name: 'verify', conclusion: 'SUCCESS' },
          { name: 'host', conclusion: 'SKIPPED' },
        ],
        {},
      )
      assert.equal(skippedHostNoMethod.ok, true)

      // 3c. Live adapter getCheckRunAnnotations rejects null and non-page objects, accepts [[]] and catches page-2 skip
      const ghTmp = mkdtempSync(join(tmpdir(), 'merge-pr-gh-ann-'))
      const binDir = join(ghTmp, 'bin')
      const modeFile = join(ghTmp, 'mode.txt')
      mkdirSync(binDir, { recursive: true })
      const stubGh = join(binDir, 'gh')
      writeFileSync(
        stubGh,
        `#!/usr/bin/env node
import { readFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args[0] !== 'api' || !args.includes('--paginate') || !args.includes('--slurp')) process.exit(2)
const mode = readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim()
if (mode === 'null') process.stdout.write('null')
else if (mode === 'non-page') process.stdout.write(JSON.stringify([{ message: 'unavailable' }]))
else if (mode === 'empty-page') process.stdout.write('[[]]')
else if (mode === 'page2-skip') process.stdout.write(JSON.stringify([[{ title: 'info', message: 'p1' }], [{ title: 'host skipped', message: 'mirror unreachable' }]]))
else process.exit(1)
`,
      )
      chmodSync(stubGh, 0o755)
      const prevPath = process.env.PATH
      process.env.PATH = `${binDir}:${prevPath ?? ''}`
      try {
        const liveAdapter = createLiveAdapter({ repo: 'windingwind/conductable', baseBranch: 'integration/m2' })
        const hostOkChecks = [
          { name: 'verify', conclusion: 'SUCCESS' },
          { name: 'host', conclusion: 'SUCCESS', databaseId: 888 },
        ]

        writeFileSync(modeFile, 'null')
        const rNull = checkSinglePrHostAnnotations(hostOkChecks, liveAdapter)
        assert.equal(rNull.ok, false)
        assert.match(rNull.reason, /NOT_VERIFIED.*malformed paginated annotations/)

        writeFileSync(modeFile, 'non-page')
        const rNonPage = checkSinglePrHostAnnotations(hostOkChecks, liveAdapter)
        assert.equal(rNonPage.ok, false)
        assert.match(rNonPage.reason, /NOT_VERIFIED.*malformed paginated annotations/)

        writeFileSync(modeFile, 'empty-page')
        const rEmpty = checkSinglePrHostAnnotations(hostOkChecks, liveAdapter)
        assert.equal(rEmpty.ok, true)

        writeFileSync(modeFile, 'page2-skip')
        const rPage2 = checkSinglePrHostAnnotations(hostOkChecks, liveAdapter)
        assert.equal(rPage2.ok, false)
        assert.match(rPage2.reason, /NOT_VERIFIED: host job was SKIPPED \(mirror unreachable\)/)
      } finally {
        process.env.PATH = prevPath
        rmSync(ghTmp, { recursive: true, force: true })
      }

      // 4. Clean annotations allow single-PR dry-run and live merge
      hostSkippedPr.adapter.getCheckRunAnnotations = () => ({
        ok: true,
        annotations: [{ title: 'info', message: 'real host suite passed' }],
      })
      const rClean = await runMergePr({
        prNumber: 57,
        dryRun: false,
        lockDir,
        adapter: hostSkippedPr.adapter,
        sleep: async () => {},
      })
      assert.equal(rClean.ok, true)
      assert.equal(rClean.action, 'merged')
    } finally {
      rmSync(lockDir, { recursive: true, force: true })
    }
  })
})
