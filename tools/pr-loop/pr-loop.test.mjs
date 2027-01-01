/**
 * Unit tests for `tools/pr-loop` using Node's built-in test runner (zero external deps).
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  resolveCoordinatorSession,
  DEFAULT_DEDUPE_MS,
  evaluatePrLoop,
  mapBranchToLaneSession,
  runPrLoop,
  selectApplicableReviewers,
} from './index.mjs'

const T0 = Date.parse('2027-01-01T01:00:00Z')

const DEDUPE_PRS = () => [
  {
    number: 41,
    title: 'tools(audit-matrix)',
    headRefName: 'lane/L10-audit-matrix',
    headRefOid: '35e0b95000000000000000000000000000000000',
    mergeable: 'MERGEABLE',
    lastCommitAt: '2027-01-01T00:50:00Z',
    files: ['tools/audit-matrix/index.mjs'],
    reviews: [],
    checks: [{ name: 'checks', conclusion: 'SUCCESS' }],
  },
]
const NO_SESSIONS = () => []

describe('tools/pr-loop', () => {
  it('maps lane/L<n>-* branches to dsh-gem-<n> and routes reviewers by touched paths', () => {
    assert.equal(mapBranchToLaneSession('lane/L10-delivery'), 'dsh-gem-10')
    assert.equal(mapBranchToLaneSession('lane/L2-codex-l3'), 'dsh-gem-2')
    assert.equal(mapBranchToLaneSession('chore/docs-drift'), null)

    assert.deepEqual(selectApplicableReviewers(['docs/delivery/evidence-index.md']), ['dsh-codex-review4'])
    assert.deepEqual(selectApplicableReviewers(['packages/provider-codex/src/index.ts']), ['dsh-codex-review3'])
    assert.deepEqual(
      selectApplicableReviewers(['packages/organization/src/public/service.ts', 'tests/security/audit/b1.test.ts']),
      ['dsh-claude-review', 'dsh-codex-review3', 'dsh-codex-review4'],
    )
    assert.deepEqual(
      selectApplicableReviewers(['packages/session/src/access/owner-secret.ts']),
      ['dsh-claude-review', 'dsh-codex-review3'],
    )
  })

  it('implements rules (a) reviewer ping, (b) findings ping, (c) merge ping, and (d) idle coordinator ping', () => {
    const snapshot = {
      prs: [
        // (a) New commits after last review -> ping dsh-codex-review4
        {
          number: 38,
          title: 'tools(evidence-index)',
          headRefName: 'lane/L10-evidence-index',
          headRefOid: '65c8647000000000000000000000000000000000',
          mergeable: 'MERGEABLE',
          lastCommitAt: '2027-01-01T00:55:00Z',
          files: ['tools/evidence-index/index.mjs'],
          reviews: [],
          checks: [{ name: 'checks', conclusion: 'SUCCESS' }, { name: 'host', conclusion: 'SUCCESS' }],
        },
        // (b) REQUEST-CHANGES newer than last commit while lane is idle -> ping dsh-gem-2
        {
          number: 31,
          title: 'provider-codex L3',
          headRefName: 'lane/L2-codex-l3',
          headRefOid: '1e904c2000000000000000000000000000000000',
          mergeable: 'MERGEABLE',
          lastCommitAt: '2027-01-01T00:30:00Z',
          files: ['tests/probes/codex/l3.test.ts'],
          reviews: [
            {
              author: { login: 'windingwind' },
              state: 'COMMENTED',
              body: 'VERDICT: REQUEST-CHANGES\nMajor 1...',
              commit: { oid: '1e904c2000000000000000000000000000000000' },
              submittedAt: '2027-01-01T00:45:00Z',
            },
          ],
          checks: [{ name: 'checks', conclusion: 'SUCCESS' }, { name: 'host', conclusion: 'SUCCESS' }],
        },
        // (c) Green + approved + clean + lane idle -> ping dsh-gem-4 to merge
        {
          number: 32,
          title: 'probes(dsh) L3',
          headRefName: 'lane/L4-dsh-l3',
          headRefOid: '13f473e000000000000000000000000000000000',
          mergeable: 'MERGEABLE',
          lastCommitAt: '2027-01-01T00:20:00Z',
          files: ['tests/probes/dsh/l3.test.ts'],
          reviews: [
            {
              author: { login: 'windingwind' },
              state: 'COMMENTED',
              body: 'VERDICT: APPROVE',
              commit: { oid: '13f473e000000000000000000000000000000000' },
              submittedAt: '2027-01-01T00:40:00Z',
            },
          ],
          checks: [
            { name: 'checks', conclusion: 'SUCCESS' },
            { name: 'host', conclusion: 'SUCCESS' },
            { name: 'main-via-pr', conclusion: 'SKIPPED' },
          ],
        },
      ],
      sessions: [
        { id: 's10', title: 'dsh-gem-10', status: 'running', lastOutput: '' },
        { id: 's2', title: 'dsh-gem-2', status: 'waiting', lastOutput: 'done' },
        { id: 's4', title: 'dsh-gem-4', status: 'waiting', lastOutput: 'done' },
        // (d1) Idle lane with no open PR -> ping coordinator
        { id: 's8', title: 'dsh-gem-8', status: 'waiting', lastOutput: 'idle' },
        // (d2) Idle lane whose last output ends with NEED: next brief -> ping coordinator
        { id: 's9', title: 'dsh-gem-9', status: 'waiting', lastOutput: 'All set.\nNEED: next brief\n===AGENTDECK_DONE=== status=ok' },
      ],
      coordinatorSession: 'coord-session',
    }

    const { decisions } = evaluatePrLoop(snapshot, { lastSentAt: {} }, T0)
    const byAction = new Map(decisions.map((d) => [`${d.action}:${d.target}`, d]))

    assert.equal(byAction.get('ping-reviewer:dsh-codex-review4')?.key, 'review:pr#38:dsh-codex-review4:65c8647')
    assert.match(byAction.get('ping-reviewer:dsh-codex-review4')?.message ?? '', /^New task, ignore earlier task context\./)
    assert.equal(byAction.get('ping-lane-findings:dsh-gem-2')?.key, 'findings:pr#31:dsh-gem-2:2027-01-01T00:45:00.000Z')
    assert.equal(byAction.get('ping-lane-merge:dsh-gem-4')?.key, 'merge:pr#32:dsh-gem-4:13f473e')

    const coordPings = decisions.filter((d) => d.action === 'ping-coordinator' && d.target === 'coord-session')
    assert.deepEqual(
      coordPings.map((d) => d.key),
      ['idle:dsh-gem-8:no-open-pr', 'idle:dsh-gem-9:need-next-brief'],
    )
  })

  it('skips coordinator pings when no coordinator session is configured', () => {
    assert.equal(resolveCoordinatorSession({}), null)
    assert.equal(resolveCoordinatorSession({ CONDUCTABLE_COORDINATOR_SESSION: '  ' }), null)
    assert.equal(resolveCoordinatorSession({ CONDUCTABLE_COORDINATOR_SESSION: ' coord ' }), 'coord')
    const snapshot = { prs: [], sessions: [{ id: 's8', title: 'dsh-gem-8', status: 'waiting', lastOutput: 'idle' }] }
    const { decisions } = evaluatePrLoop(snapshot, { lastSentAt: {} }, T0)
    assert.equal(decisions.some((d) => d.action === 'ping-coordinator'), false)
  })

  it('withholds merge and requests review when approval is on an older commit.oid (Major 1)', () => {
    const snapshot = {
      prs: [
        {
          number: 50,
          title: 'tools update',
          headRefName: 'lane/L10-tools',
          headRefOid: 'bbbbbbb000000000000000000000000000000000',
          mergeable: 'MERGEABLE',
          lastCommitAt: '2027-01-01T00:50:00Z',
          files: ['tools/evidence-index/index.mjs'],
          reviews: [
            {
              author: { login: 'windingwind' },
              state: 'COMMENTED',
              body: 'VERDICT: APPROVE',
              commit: { oid: 'aaaaaaa000000000000000000000000000000000' },
              submittedAt: '2027-01-01T01:00:00Z',
            },
          ],
          checks: [{ name: 'checks', conclusion: 'SUCCESS' }, { name: 'host', conclusion: 'SUCCESS' }],
        },
      ],
      sessions: [{ id: 's10', title: 'dsh-gem-10', status: 'waiting', lastOutput: 'done' }],
    }
    const { decisions } = evaluatePrLoop(snapshot, { lastSentAt: {} }, T0)
    assert.equal(decisions.some((d) => d.action === 'ping-lane-merge'), false)
    assert.equal(decisions.some((d) => d.action === 'ping-reviewer' && d.target === 'dsh-codex-review4'), true)
  })

  it('does not let a single unnamed verdict satisfy multiple reviewers, while keeping ambiguous findings visible (Major 2)', () => {
    const basePr = {
      number: 51,
      title: 'codex + tests',
      headRefName: 'lane/L2-codex-fix',
      headRefOid: 'ccccccc000000000000000000000000000000000',
      mergeable: 'MERGEABLE',
      lastCommitAt: '2027-01-01T00:30:00Z',
      files: ['packages/provider-codex/src/index.ts', 'tests/test.ts'],
      checks: [{ name: 'checks', conclusion: 'SUCCESS' }, { name: 'host', conclusion: 'SUCCESS' }],
    }
    const sessions = [{ id: 's2', title: 'dsh-gem-2', status: 'waiting', lastOutput: 'done' }]

    // Single unnamed APPROVE must not trigger merge for a 2-reviewer PR
    const approvedOne = evaluatePrLoop(
      {
        prs: [
          {
            ...basePr,
            reviews: [
              {
                author: { login: 'windingwind' },
                state: 'COMMENTED',
                body: 'VERDICT: APPROVE',
                commit: { oid: basePr.headRefOid },
                submittedAt: '2027-01-01T00:40:00Z',
              },
            ],
          },
        ],
        sessions,
      },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(approvedOne.decisions.some((d) => d.action === 'ping-lane-merge'), false)

    // Ambiguous REQUEST-CHANGES still notifies the waiting lane
    const findingsOne = evaluatePrLoop(
      {
        prs: [
          {
            ...basePr,
            reviews: [
              {
                author: { login: 'windingwind' },
                state: 'COMMENTED',
                body: 'VERDICT: REQUEST-CHANGES',
                commit: { oid: basePr.headRefOid },
                submittedAt: '2027-01-01T00:45:00Z',
              },
            ],
          },
        ],
        sessions,
      },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(findingsOne.decisions.some((d) => d.action === 'ping-lane-findings' && d.target === 'dsh-gem-2'), true)

    // Non-verdict comment after an unnamed REQUEST-CHANGES must NOT clear findings or emit ping-lane-merge
    const commentAfterFindings = evaluatePrLoop(
      {
        prs: [
          {
            ...basePr,
            reviews: [
              {
                author: { login: 'windingwind' },
                state: 'COMMENTED',
                body: 'dsh-codex-review3\nVERDICT: APPROVE',
                commit: { oid: basePr.headRefOid },
                submittedAt: '2027-01-01T00:40:00Z',
              },
              {
                author: { login: 'windingwind' },
                state: 'COMMENTED',
                body: 'dsh-codex-review4\nVERDICT: APPROVE',
                commit: { oid: basePr.headRefOid },
                submittedAt: '2027-01-01T00:41:00Z',
              },
              {
                author: { login: 'windingwind' },
                state: 'COMMENTED',
                body: 'VERDICT: REQUEST-CHANGES',
                commit: { oid: basePr.headRefOid },
                submittedAt: '2027-01-01T00:45:00Z',
              },
              {
                author: { login: 'windingwind' },
                state: 'COMMENTED',
                body: 'Thanks for the context.',
                commit: { oid: basePr.headRefOid },
                submittedAt: '2027-01-01T00:46:00Z',
              },
            ],
          },
        ],
        sessions,
      },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(commentAfterFindings.decisions.some((d) => d.action === 'ping-lane-findings' && d.target === 'dsh-gem-2'), true)
    assert.equal(commentAfterFindings.decisions.some((d) => d.action === 'ping-lane-merge'), false)
  })

  it('blocks self-merge reminders for coordinator-only files, mergeable=UNKNOWN, missing required checks, and non-integration/m2 base (Major 3 + Minor)', () => {
    const cleanPr = {
      number: 52,
      title: 'clean',
      headRefName: 'lane/L10-clean',
      headRefOid: 'ddddddd000000000000000000000000000000000',
      mergeable: 'MERGEABLE',
      lastCommitAt: '2027-01-01T00:20:00Z',
      files: ['tools/pr-loop/index.mjs'],
      reviews: [
        {
          author: { login: 'windingwind' },
          state: 'COMMENTED',
          body: 'VERDICT: APPROVE',
          commit: { oid: 'ddddddd000000000000000000000000000000000' },
          submittedAt: '2027-01-01T00:30:00Z',
        },
      ],
      checks: [{ name: 'checks', conclusion: 'SUCCESS' }, { name: 'host', conclusion: 'SUCCESS' }],
    }
    const sessions = [{ id: 's10', title: 'dsh-gem-10', status: 'waiting', lastOutput: 'done' }]

    // 1. Coordinator-only file tests/suites.json
    const coordOnly = evaluatePrLoop({ prs: [{ ...cleanPr, files: ['tests/suites.json'] }], sessions }, { lastSentAt: {} }, T0)
    assert.equal(coordOnly.decisions.some((d) => d.action === 'ping-lane-merge'), false)

    // 2. mergeable === 'UNKNOWN'
    const unknownMerge = evaluatePrLoop({ prs: [{ ...cleanPr, mergeable: 'UNKNOWN' }], sessions }, { lastSentAt: {} }, T0)
    assert.equal(unknownMerge.decisions.some((d) => d.action === 'ping-lane-merge'), false)

    // 3. Only main-via-pr SKIPPED (missing required checks + host)
    const onlySkipped = evaluatePrLoop(
      { prs: [{ ...cleanPr, checks: [{ name: 'main-via-pr', conclusion: 'SKIPPED' }] }], sessions },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(onlySkipped.decisions.some((d) => d.action === 'ping-lane-merge'), false)

    // 4. Non-integration/m2 base (e.g. main) never emits self-merge reminder and renders queried base in reviewer ping
    const mainBase = evaluatePrLoop(
      { prs: [{ ...cleanPr, reviews: [] }], sessions },
      { lastSentAt: {} },
      T0,
      DEFAULT_DEDUPE_MS,
      'main',
    )
    assert.equal(mainBase.decisions.some((d) => d.action === 'ping-lane-merge'), false)
    assert.match(mainBase.decisions[0]?.message ?? '', /-> main\)/)
  })

  it('uses each reviewer latest current-head verdict for both orders and rejects commit:null approvals (Round-2 Majors 1 & 2)', () => {
    const sha = 'eeeeeee000000000000000000000000000000000'
    const basePr = {
      number: 53,
      title: 'tools fix',
      headRefName: 'lane/L10-tools',
      headRefOid: sha,
      mergeable: 'MERGEABLE',
      lastCommitAt: '2027-01-01T00:50:00Z',
      files: ['tools/pr-loop/index.mjs'],
      checks: [{ name: 'checks', conclusion: 'SUCCESS' }, { name: 'host', conclusion: 'SUCCESS' }],
    }
    const sessions = [{ id: 's10', title: 'dsh-gem-10', status: 'waiting', lastOutput: 'done' }]

    // Order A: REQUEST-CHANGES at 01:00Z superseded by APPROVE at 01:04Z -> ping-lane-merge (no findings)
    const superseded = evaluatePrLoop(
      {
        prs: [
          {
            ...basePr,
            reviews: [
              {
                author: { login: 'windingwind' },
                state: 'COMMENTED',
                body: 'dsh-codex-review4\nVERDICT: REQUEST-CHANGES',
                commit: { oid: sha },
                submittedAt: '2027-01-01T01:00:00Z',
              },
              {
                author: { login: 'windingwind' },
                state: 'COMMENTED',
                body: 'dsh-codex-review4\nVERDICT: APPROVE',
                commit: { oid: sha },
                submittedAt: '2027-01-01T01:04:00Z',
              },
            ],
          },
        ],
        sessions,
      },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(superseded.decisions.some((d) => d.action === 'ping-lane-merge'), true)
    assert.equal(superseded.decisions.some((d) => d.action === 'ping-lane-findings'), false)

    // Order B: APPROVE at 01:00Z followed by REQUEST-CHANGES at 01:04Z -> ping-lane-findings (no merge)
    const regressed = evaluatePrLoop(
      {
        prs: [
          {
            ...basePr,
            reviews: [
              {
                author: { login: 'windingwind' },
                state: 'COMMENTED',
                body: 'dsh-codex-review4\nVERDICT: APPROVE',
                commit: { oid: sha },
                submittedAt: '2027-01-01T01:00:00Z',
              },
              {
                author: { login: 'windingwind' },
                state: 'COMMENTED',
                body: 'dsh-codex-review4\nVERDICT: REQUEST-CHANGES',
                commit: { oid: sha },
                submittedAt: '2027-01-01T01:04:00Z',
              },
            ],
          },
        ],
        sessions,
      },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(regressed.decisions.some((d) => d.action === 'ping-lane-findings'), true)
    assert.equal(regressed.decisions.some((d) => d.action === 'ping-lane-merge'), false)

    // commit: null after lastCommitAt must NOT credit approval -> ping-reviewer, no merge
    const nullCommit = evaluatePrLoop(
      {
        prs: [
          {
            ...basePr,
            reviews: [
              {
                author: { login: 'windingwind' },
                state: 'COMMENTED',
                body: 'VERDICT: APPROVE',
                commit: null,
                submittedAt: '2027-01-01T01:00:00Z',
              },
            ],
          },
        ],
        sessions,
      },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(nullCommit.decisions.some((d) => d.action === 'ping-lane-merge'), false)
    assert.equal(nullCommit.decisions.some((d) => d.action === 'ping-reviewer' && d.target === 'dsh-codex-review4'), true)
  })

  it('dedupes identical conditions for 30 minutes and respects --dry-run without mutating state', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pr-loop-test-'))
    const stateFile = join(tmp, 'state.json')
    const logFile = join(tmp, 'pr-loop.log')
    const sent = []

    try {
      // Dry run does not send or write state/log
      const dry = runPrLoop({
        dryRun: true,
        stateFile,
        logFile,
        nowMs: T0,
        fetchPrs: DEDUPE_PRS,
        fetchSessions: NO_SESSIONS,
        sendPing: (t, m) => sent.push([t, m]),
      })
      assert.equal(sent.length, 0)
      assert.equal(dry.records[0]?.status, 'dry-run')

      // Live run sends once and logs JSON line
      const first = runPrLoop({
        dryRun: false,
        stateFile,
        logFile,
        nowMs: T0,
        fetchPrs: DEDUPE_PRS,
        fetchSessions: NO_SESSIONS,
        sendPing: (t, m) => sent.push([t, m]),
      })
      assert.equal(sent.length, 1)
      assert.equal(first.records[0]?.status, 'sent')

      // Second run 10 min later is deduped
      const second = runPrLoop({
        dryRun: false,
        stateFile,
        logFile,
        nowMs: T0 + 10 * 60 * 1000,
        fetchPrs: DEDUPE_PRS,
        fetchSessions: NO_SESSIONS,
        sendPing: (t, m) => sent.push([t, m]),
      })
      assert.equal(sent.length, 1)
      assert.equal(second.records[0]?.status, 'deduped')

      // Third run after 30 min sends again
      const third = runPrLoop({
        dryRun: false,
        stateFile,
        logFile,
        nowMs: T0 + DEFAULT_DEDUPE_MS,
        fetchPrs: DEDUPE_PRS,
        fetchSessions: NO_SESSIONS,
        sendPing: (t, m) => sent.push([t, m]),
      })
      assert.equal(sent.length, 2)
      assert.equal(third.records[0]?.status, 'sent')

      const logLines = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      assert.equal(logLines.length, 3)
      assert.equal(logLines[0].status, 'sent')
      assert.equal(logLines[1].status, 'deduped')
      assert.equal(logLines[2].status, 'sent')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
