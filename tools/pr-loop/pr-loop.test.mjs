/**
 * Unit tests for `tools/pr-loop` using Node's built-in test runner (zero external deps).
 */
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  CONTINUE_MESSAGE,
  DEFAULT_COOLDOWN_MS,
  applyReviewerOverrides,
  collectAcceptedHeads,
  enqueuePrForTrain,
  readReviewerOverrides,
  resolveCiHeld,
  evaluatePrLoop,
  mapBranchToLaneSession,
  runPrLoop,
  selectApplicableReviewers,
} from './index.mjs'

const T0 = Date.parse('2027-01-01T01:00:00Z')
const CLOUD_GREEN_CHECKS = [
  { name: 'checks', conclusion: 'SUCCESS' },
  { name: 'gates (test:integration)', conclusion: 'SUCCESS' },
  { name: 'gates (test:contract)', conclusion: 'SUCCESS' },
  { name: 'gates (test:security)', conclusion: 'SUCCESS' },
  { name: 'gates (test:e2e:fake)', conclusion: 'SUCCESS' },
  { name: 'gates (test:compat)', conclusion: 'SUCCESS' },
  { name: 'api-diff', conclusion: 'SUCCESS' },
  { name: 'secret-scan', conclusion: 'SUCCESS' },
]
const ALL_GREEN_CHECKS = [...CLOUD_GREEN_CHECKS, { name: 'host', conclusion: 'SUCCESS' }]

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
    comments: [],
    checks: CLOUD_GREEN_CHECKS,
  },
]
const NO_SESSIONS = () => []
const WAITING_LANE_10 = () => [{ id: 's10', title: 'dsh-gem-10', status: 'waiting', lastOutput: 'done' }]

describe('tools/pr-loop', () => {
  it('maps lane/L<n>-* branches and selects only one Codex split per PR plus Claude when applicable (v2 #4)', () => {
    assert.equal(mapBranchToLaneSession('lane/L10-delivery'), 'dsh-gem-10')
    assert.equal(mapBranchToLaneSession('lane/L2-codex-l3'), 'dsh-gem-2')
    assert.equal(mapBranchToLaneSession('chore/docs-drift'), null)

    // Docs/tools/tests only -> review4 only
    assert.deepEqual(selectApplicableReviewers(['docs/delivery/M2-audit-response.md']), ['dsh-codex-review4'])
    // Provider code + tests -> review3 only (never both review3 and review4)
    assert.deepEqual(
      selectApplicableReviewers(['packages/provider-codex/src/index.ts', 'tests/contracts/provider-codex.test.ts']),
      ['dsh-codex-review3'],
    )
    // Organization + security tests -> claude + review3 only (not review4)
    assert.deepEqual(
      selectApplicableReviewers(['packages/organization/src/public/service.ts', 'tests/security/audit/b1.test.ts']),
      ['dsh-claude-review', 'dsh-codex-review3'],
    )
    // Access/credentials -> claude + review3
    assert.deepEqual(
      selectApplicableReviewers(['packages/session/src/access/owner-secret.ts']),
      ['dsh-claude-review', 'dsh-codex-review3'],
    )
    // Explicit requested Codex reviewer override
    assert.deepEqual(
      selectApplicableReviewers(['packages/provider-codex/src/index.ts'], 'dsh-codex-review4'),
      ['dsh-codex-review4'],
    )
  })

  it('implements rules (a) reviewer ping, (b) findings ping, (c) merge ping, (d) coordinator ping, and (3) idle continue', () => {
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
          comments: [],
          checks: ALL_GREEN_CHECKS,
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
          comments: [],
          checks: ALL_GREEN_CHECKS,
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
          comments: [],
          checks: [...ALL_GREEN_CHECKS, { name: 'main-via-pr', conclusion: 'SKIPPED' }],
        },
        // (3a) Idle lane with open PR having red non-host checks -> ping lane to continue
        {
          number: 60,
          title: 'red checks PR',
          headRefName: 'lane/L6-red-checks',
          headRefOid: '9999999000000000000000000000000000000000',
          mergeable: 'MERGEABLE',
          lastCommitAt: '2027-01-01T00:30:00Z',
          files: ['tests/architecture/sample.test.ts'],
          reviews: [],
          comments: [],
          checks: [
            { name: 'checks', conclusion: 'FAILURE' },
            { name: 'host', conclusion: 'SUCCESS' },
          ],
        },
      ],
      sessions: [
        { id: 's10', title: 'dsh-gem-10', status: 'running', lastOutput: '' },
        { id: 's2', title: 'dsh-gem-2', status: 'waiting', lastOutput: 'done' },
        { id: 's4', title: 'dsh-gem-4', status: 'waiting', lastOutput: 'done' },
        { id: 's6', title: 'dsh-gem-6', status: 'waiting', lastOutput: 'pushed' },
        // (d1 + 3b) Idle lane with no open PR -> ping lane continue + coordinator
        { id: 's8', title: 'dsh-gem-8', status: 'waiting', lastOutput: 'idle' },
        // (d2) Idle lane whose last output ends with NEED: next brief -> ping coordinator only
        { id: 's9', title: 'dsh-gem-9', status: 'waiting', lastOutput: 'All set.\nNEED: next brief\n===AGENTDECK_DONE=== status=ok' },
      ],
      coordinatorSession: 'coord-session',
    }

    const { decisions } = evaluatePrLoop(snapshot, { lastSentAt: {} }, T0)
    const byKey = new Map(decisions.map((d) => [d.key, d]))

    assert.equal(byKey.get('review:pr#38:dsh-codex-review4:65c8647')?.target, 'dsh-codex-review4')
    assert.match(byKey.get('review:pr#38:dsh-codex-review4:65c8647')?.message ?? '', /^New task, ignore earlier task context\./)
    assert.equal(byKey.get('findings:pr#31:dsh-gem-2:2027-01-01T00:45:00.000Z')?.target, 'dsh-gem-2')
    assert.equal(byKey.get('merge:integration/m2:pr#32:dsh-gem-4:13f473e')?.target, 'dsh-gem-4')

    // (3a) Red non-host check on idle lane -> continue prompt
    assert.equal(byKey.get('continue:pr#60:dsh-gem-6:9999999')?.target, 'dsh-gem-6')
    assert.equal(byKey.get('continue:pr#60:dsh-gem-6:9999999')?.message, CONTINUE_MESSAGE)

    // (3b) Idle lane with no open PR -> continue prompt (but not dsh-gem-9 which already said NEED: next brief)
    assert.equal(byKey.get('continue:dsh-gem-8:no-open-pr')?.target, 'dsh-gem-8')
    assert.equal(decisions.some((d) => d.action === 'ping-lane-continue' && d.target === 'dsh-gem-9'), false)

    const coordPings = decisions.filter(
      (d) => d.action === 'ping-coordinator' && d.target === 'coord-session' && d.key.startsWith('idle:'),
    )
    assert.deepEqual(
      coordPings.map((d) => d.key),
      ['idle:dsh-gem-8:no-open-pr', 'idle:dsh-gem-9:need-next-brief'],
    )
  })

  it('counts first-line VERDICT comments as verdicts so dsh-claude-review is not spammed (v2 #2)', () => {
    const sha = 'a1b2c3d000000000000000000000000000000000'
    const basePr = {
      number: 55,
      title: 'org authz',
      headRefName: 'lane/L5-authz',
      headRefOid: sha,
      mergeable: 'MERGEABLE',
      lastCommitAt: '2027-01-01T00:30:00Z',
      files: ['packages/organization/src/domain/authority.ts'],
      reviews: [
        {
          author: { login: 'windingwind' },
          state: 'COMMENTED',
          body: 'dsh-codex-review3\nVERDICT: APPROVE',
          commit: { oid: sha },
          submittedAt: '2027-01-01T00:40:00Z',
        },
      ],
      checks: ALL_GREEN_CHECKS,
    }
    const sessions = [{ id: 's5', title: 'dsh-gem-5', status: 'waiting', lastOutput: 'done' }]

    // First-line VERDICT: APPROVE comment from dsh-claude-review stops pinging claude and allows merge
    const approved = evaluatePrLoop(
      {
        prs: [
          {
            ...basePr,
            comments: [
              {
                author: { login: 'windingwind' },
                body: `VERDICT: APPROVE\n\ndsh-claude-review reviewed head ${sha.slice(0, 7)} for identity/authz.`,
                createdAt: '2027-01-01T00:42:00Z',
              },
            ],
          },
        ],
        sessions,
      },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(approved.decisions.some((d) => d.target === 'dsh-claude-review'), false)
    assert.equal(approved.decisions.some((d) => d.action === 'ping-lane-merge' && d.target === 'dsh-gem-5'), true)

    // First-line VERDICT: REQUEST-CHANGES comment triggers ping-lane-findings and blocks merge
    const requested = evaluatePrLoop(
      {
        prs: [
          {
            ...basePr,
            comments: [
              {
                author: { login: 'windingwind' },
                body: `VERDICT: REQUEST-CHANGES\n\nBlocker on head ${sha.slice(0, 7)}.`,
                createdAt: '2027-01-01T00:43:00Z',
              },
            ],
          },
        ],
        sessions,
      },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(requested.decisions.some((d) => d.action === 'ping-lane-findings' && d.target === 'dsh-gem-5'), true)
    assert.equal(requested.decisions.some((d) => d.action === 'ping-lane-merge'), false)

    // Comment whose first line is NOT VERDICT: does not count as a verdict
    const nonVerdictComment = evaluatePrLoop(
      {
        prs: [
          {
            ...basePr,
            comments: [
              {
                author: { login: 'windingwind' },
                body: 'Some note mentioning VERDICT: APPROVE on line 2.',
                createdAt: '2027-01-01T00:44:00Z',
              },
            ],
          },
        ],
        sessions,
      },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(nonVerdictComment.decisions.some((d) => d.action === 'ping-reviewer' && d.target === 'dsh-claude-review'), true)
    assert.equal(nonVerdictComment.decisions.some((d) => d.action === 'ping-lane-merge'), false)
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
          comments: [],
          checks: ALL_GREEN_CHECKS,
        },
      ],
      sessions: [{ id: 's10', title: 'dsh-gem-10', status: 'waiting', lastOutput: 'done' }],
    }
    const { decisions } = evaluatePrLoop(snapshot, { lastSentAt: {} }, T0)
    assert.equal(decisions.some((d) => d.action === 'ping-lane-merge'), false)
    assert.equal(decisions.some((d) => d.action === 'ping-reviewer' && d.target === 'dsh-codex-review4'), true)
  })

  it('does not let a single unnamed verdict satisfy multiple reviewers, while keeping ambiguous findings visible', () => {
    const basePr = {
      number: 51,
      title: 'org + authz',
      headRefName: 'lane/L5-org-fix',
      headRefOid: 'ccccccc000000000000000000000000000000000',
      mergeable: 'MERGEABLE',
      lastCommitAt: '2027-01-01T00:30:00Z',
      files: ['packages/organization/src/index.ts'],
      comments: [],
      checks: ALL_GREEN_CHECKS,
    }
    const sessions = [{ id: 's5', title: 'dsh-gem-5', status: 'waiting', lastOutput: 'done' }]

    // Single unnamed APPROVE must not trigger merge for a 2-reviewer PR (claude + review3)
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
                body: 'dsh-claude-review\nVERDICT: APPROVE',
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
    assert.equal(commentAfterFindings.decisions.some((d) => d.action === 'ping-lane-findings' && d.target === 'dsh-gem-5'), true)
    assert.equal(commentAfterFindings.decisions.some((d) => d.action === 'ping-lane-merge'), false)
  })

  it('blocks self-merge reminders for coordinator-only files (incl. scripts/architecture/), mergeable=UNKNOWN, missing required checks, and non-integration/m2 base', () => {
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
      comments: [],
      checks: ALL_GREEN_CHECKS,
    }
    const sessions = [{ id: 's10', title: 'dsh-gem-10', status: 'waiting', lastOutput: 'done' }]

    assert.equal(
      evaluatePrLoop({ prs: [{ ...cleanPr, files: ['tests/suites.json'] }], sessions }, { lastSentAt: {} }, T0).decisions.some(
        (d) => d.action === 'ping-lane-merge',
      ),
      false,
    )
    assert.equal(
      evaluatePrLoop(
        {
          prs: [
            {
              ...cleanPr,
              files: ['scripts/architecture/import-scanner.ts'],
              reviews: [
                {
                  author: { login: 'windingwind' },
                  state: 'COMMENTED',
                  body: 'dsh-codex-review3\nVERDICT: APPROVE',
                  commit: { oid: cleanPr.headRefOid },
                  submittedAt: '2027-01-01T00:30:00Z',
                },
              ],
            },
          ],
          sessions,
        },
        { lastSentAt: {} },
        T0,
      ).decisions.some((d) => d.action === 'ping-lane-merge'),
      false,
    )
    assert.equal(
      evaluatePrLoop({ prs: [{ ...cleanPr, mergeable: 'UNKNOWN' }], sessions }, { lastSentAt: {} }, T0).decisions.some(
        (d) => d.action === 'ping-lane-merge',
      ),
      false,
    )
    assert.equal(
      evaluatePrLoop(
        { prs: [{ ...cleanPr, checks: [{ name: 'main-via-pr', conclusion: 'SKIPPED' }] }], sessions },
        { lastSentAt: {} },
        T0,
      ).decisions.some((d) => d.action === 'ping-lane-merge'),
      false,
    )
    const mainBase = evaluatePrLoop(
      { prs: [{ ...cleanPr, reviews: [] }], sessions },
      { lastSentAt: {} },
      T0,
      DEFAULT_COOLDOWN_MS,
      'main',
    )
    assert.equal(mainBase.decisions.some((d) => d.action === 'ping-lane-merge'), false)
    assert.match(mainBase.decisions[0]?.message ?? '', /-> main\)/)
  })

  it('uses each reviewer latest current-head verdict for both orders and rejects commit:null approvals', () => {
    const sha = 'eeeeeee000000000000000000000000000000000'
    const basePr = {
      number: 53,
      title: 'tools fix',
      headRefName: 'lane/L10-tools',
      headRefOid: sha,
      mergeable: 'MERGEABLE',
      lastCommitAt: '2027-01-01T00:50:00Z',
      files: ['tools/pr-loop/index.mjs'],
      comments: [],
      checks: ALL_GREEN_CHECKS,
    }
    const sessions = [{ id: 's10', title: 'dsh-gem-10', status: 'waiting', lastOutput: 'done' }]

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

  it('assigns each verdict to at most one explicit reviewer and rejects conflicting/unbound comment SHAs (PR #57 Major 2)', () => {
    const sha = 'abcdef1000000000000000000000000000000000'
    const sessions = [{ id: 's7', title: 'dsh-gem-7', status: 'waiting', lastOutput: 'done' }]

    // 1. Single Codex review mentioning topic word "Tested Claude" must NOT satisfy dsh-claude-review
    const topicWordRes = evaluatePrLoop(
      {
        prs: [
          {
            number: 62,
            title: 'auth tests',
            headRefName: 'lane/L7-auth',
            headRefOid: sha,
            mergeable: 'MERGEABLE',
            lastCommitAt: '2027-01-01T00:20:00Z',
            files: ['tests/auth.test.ts'],
            reviews: [
              {
                author: { login: 'dsh-codex-review4' },
                state: 'COMMENTED',
                body: 'VERDICT: APPROVE\nTested Claude path.',
                commit: { oid: sha },
                submittedAt: '2027-01-01T00:30:00Z',
              },
            ],
            comments: [],
            checks: ALL_GREEN_CHECKS,
          },
        ],
        sessions,
      },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(topicWordRes.decisions.some((d) => d.action === 'ping-lane-merge'), false)
    assert.equal(topicWordRes.decisions.some((d) => d.action === 'ping-reviewer' && d.target === 'dsh-claude-review'), true)

    // 2. Verdict comment mentioning wrong SHA 1234567 must NOT approve head abcdef1 (never time alone)
    const wrongShaCommentRes = evaluatePrLoop(
      {
        prs: [
          {
            number: 63,
            title: 'tools fix',
            headRefName: 'lane/L10-tools',
            headRefOid: sha,
            mergeable: 'MERGEABLE',
            lastCommitAt: '2027-01-01T00:20:00Z',
            files: ['tools/pr-loop/index.mjs'],
            reviews: [],
            comments: [
              {
                author: { login: 'windingwind' },
                body: 'VERDICT: APPROVE\nReviewed 1234567.',
                createdAt: '2027-01-01T00:30:00Z',
              },
            ],
            checks: ALL_GREEN_CHECKS,
          },
        ],
        sessions: [{ id: 's10', title: 'dsh-gem-10', status: 'waiting', lastOutput: 'done' }],
      },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(wrongShaCommentRes.decisions.some((d) => d.action === 'ping-lane-merge'), false)
    assert.equal(wrongShaCommentRes.decisions.some((d) => d.action === 'ping-reviewer' && d.target === 'dsh-codex-review4'), true)

    // 3. Unrelated user and similar-login (dsh-claude-review-copy) VERDICT: APPROVE comments
    //    must NOT credit dsh-claude-review or trigger merge; exact login dsh-claude-review DOES.
    for (const untrustedLogin of ['unrelated-user', 'dsh-claude-review-copy']) {
      const unrelatedUserRes = evaluatePrLoop(
        {
          prs: [
            {
              number: 64,
              title: 'auth tests',
              headRefName: 'lane/L7-auth',
              headRefOid: sha,
              mergeable: 'MERGEABLE',
              lastCommitAt: '2027-01-01T00:20:00Z',
              files: ['tests/auth.test.ts'],
              reviews: [
                {
                  author: { login: 'dsh-codex-review4' },
                  state: 'COMMENTED',
                  body: 'VERDICT: APPROVE',
                  commit: { oid: sha },
                  submittedAt: '2027-01-01T00:30:00Z',
                },
              ],
              comments: [
                {
                  author: { login: untrustedLogin },
                  body: `VERDICT: APPROVE\nhead ${sha.slice(0, 7)}`,
                  createdAt: '2027-01-01T00:31:00Z',
                },
              ],
              checks: ALL_GREEN_CHECKS,
            },
          ],
          sessions,
        },
        { lastSentAt: {} },
        T0,
      )
      assert.equal(unrelatedUserRes.decisions.some((d) => d.action === 'ping-lane-merge'), false, untrustedLogin)
      assert.equal(
        unrelatedUserRes.decisions.some((d) => d.action === 'ping-reviewer' && d.target === 'dsh-claude-review'),
        true,
        untrustedLogin,
      )
    }

    const exactLoginRes = evaluatePrLoop(
      {
        prs: [
          {
            number: 64,
            title: 'auth tests',
            headRefName: 'lane/L7-auth',
            headRefOid: sha,
            mergeable: 'MERGEABLE',
            lastCommitAt: '2027-01-01T00:20:00Z',
            files: ['tests/auth.test.ts'],
            reviews: [
              {
                author: { login: 'dsh-codex-review4' },
                state: 'COMMENTED',
                body: 'VERDICT: APPROVE',
                commit: { oid: sha },
                submittedAt: '2027-01-01T00:30:00Z',
              },
            ],
            comments: [
              {
                author: { login: 'dsh-claude-review' },
                body: `VERDICT: APPROVE\nhead ${sha.slice(0, 7)}`,
                createdAt: '2027-01-01T00:31:00Z',
              },
            ],
            checks: ALL_GREEN_CHECKS,
          },
        ],
        sessions,
      },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(exactLoginRes.decisions.some((d) => d.action === 'ping-lane-merge'), true)

    // 3b. Single-reviewer PR with REQUEST-CHANGES from dsh-codex-review4 followed by a windingwind
    //     comment naming unrecognized reviewer tokens (suffix or prefix) must NOT fall back to
    //     the single-reviewer default; exact handle dsh-codex-review4 DOES clear it.
    const sessionsL10 = [{ id: 's10', title: 'dsh-gem-10', status: 'waiting', lastOutput: 'done' }]
    for (const fakeHandle of ['dsh-codex-review4-copy', 'copy-dsh-codex-review4']) {
      const singleCopyRes = evaluatePrLoop(
        {
          prs: [
            {
              number: 66,
              title: 'tools fix',
              headRefName: 'lane/L10-tool',
              headRefOid: sha,
              mergeable: 'MERGEABLE',
              lastCommitAt: '2027-01-01T00:20:00Z',
              files: ['tools/foo.ts'],
              reviews: [
                {
                  author: { login: 'dsh-codex-review4' },
                  state: 'COMMENTED',
                  body: 'VERDICT: REQUEST-CHANGES',
                  commit: { oid: sha },
                  submittedAt: '2027-01-01T00:30:00Z',
                },
              ],
              comments: [
                {
                  author: { login: 'windingwind' },
                  body: `VERDICT: APPROVE\n${fakeHandle} head ${sha.slice(0, 7)}`,
                  createdAt: '2027-01-01T00:31:00Z',
                },
              ],
              checks: ALL_GREEN_CHECKS,
            },
          ],
          sessions: sessionsL10,
        },
        { lastSentAt: {} },
        T0,
      )
      assert.equal(singleCopyRes.decisions.some((d) => d.action === 'ping-lane-merge'), false, fakeHandle)
      assert.equal(
        singleCopyRes.decisions.some((d) => d.action === 'ping-lane-findings' && d.target === 'dsh-gem-10'),
        true,
        fakeHandle,
      )
    }

    const singleExactRes = evaluatePrLoop(
      {
        prs: [
          {
            number: 66,
            title: 'tools fix',
            headRefName: 'lane/L10-tool',
            headRefOid: sha,
            mergeable: 'MERGEABLE',
            lastCommitAt: '2027-01-01T00:20:00Z',
            files: ['tools/foo.ts'],
            reviews: [
              {
                author: { login: 'dsh-codex-review4' },
                state: 'COMMENTED',
                body: 'VERDICT: REQUEST-CHANGES',
                commit: { oid: sha },
                submittedAt: '2027-01-01T00:30:00Z',
              },
            ],
            comments: [
              {
                author: { login: 'windingwind' },
                body: `VERDICT: APPROVE\ndsh-codex-review4 head ${sha.slice(0, 7)}`,
                createdAt: '2027-01-01T00:31:00Z',
              },
            ],
            checks: ALL_GREEN_CHECKS,
          },
        ],
        sessions: sessionsL10,
      },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(singleExactRes.decisions.some((d) => d.action === 'ping-lane-findings'), false)
    assert.equal(singleExactRes.decisions.some((d) => d.action === 'ping-lane-merge' && d.target === 'dsh-gem-10'), true)

    // 4. Unnamed windingwind APPROVE must NOT clear a prior unnamed windingwind REQUEST-CHANGES,
    //    while explicit newer APPROVEs from ALL required reviewers DO clear it.
    const ambiguousReviews = [
      {
        author: { login: 'windingwind' },
        state: 'COMMENTED',
        body: 'dsh-codex-review4\nVERDICT: APPROVE',
        commit: { oid: sha },
        submittedAt: '2027-01-01T00:30:00Z',
      },
      {
        author: { login: 'windingwind' },
        state: 'COMMENTED',
        body: 'dsh-claude-review\nVERDICT: APPROVE',
        commit: { oid: sha },
        submittedAt: '2027-01-01T00:31:00Z',
      },
      {
        author: { login: 'windingwind' },
        state: 'COMMENTED',
        body: 'VERDICT: REQUEST-CHANGES',
        commit: { oid: sha },
        submittedAt: '2027-01-01T00:35:00Z',
      },
      {
        author: { login: 'windingwind' },
        state: 'COMMENTED',
        body: 'VERDICT: APPROVE',
        commit: { oid: sha },
        submittedAt: '2027-01-01T00:36:00Z',
      },
    ]
    const ambiguousClearRes = evaluatePrLoop(
      {
        prs: [
          {
            number: 65,
            title: 'auth tests',
            headRefName: 'lane/L7-auth',
            headRefOid: sha,
            mergeable: 'MERGEABLE',
            lastCommitAt: '2027-01-01T00:20:00Z',
            files: ['tests/auth.test.ts'],
            reviews: ambiguousReviews,
            comments: [],
            checks: ALL_GREEN_CHECKS,
          },
        ],
        sessions,
      },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(ambiguousClearRes.decisions.some((d) => d.action === 'ping-lane-merge'), false)
    assert.equal(ambiguousClearRes.decisions.some((d) => d.action === 'ping-lane-findings' && d.target === 'dsh-gem-7'), true)

    const partialHandleReapprovedRes = evaluatePrLoop(
      {
        prs: [
          {
            number: 65,
            title: 'auth tests',
            headRefName: 'lane/L7-auth',
            headRefOid: sha,
            mergeable: 'MERGEABLE',
            lastCommitAt: '2027-01-01T00:20:00Z',
            files: ['tests/auth.test.ts'],
            reviews: [
              ...ambiguousReviews,
              {
                author: { login: 'windingwind' },
                state: 'COMMENTED',
                body: 'dsh-codex-review4-copy\nVERDICT: APPROVE',
                commit: { oid: sha },
                submittedAt: '2027-01-01T00:37:00Z',
              },
              {
                author: { login: 'windingwind' },
                state: 'COMMENTED',
                body: 'dsh-claude-review-copy\nVERDICT: APPROVE',
                commit: { oid: sha },
                submittedAt: '2027-01-01T00:38:00Z',
              },
            ],
            comments: [],
            checks: ALL_GREEN_CHECKS,
          },
        ],
        sessions,
      },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(partialHandleReapprovedRes.decisions.some((d) => d.action === 'ping-lane-merge'), false)
    assert.equal(partialHandleReapprovedRes.decisions.some((d) => d.action === 'ping-lane-findings' && d.target === 'dsh-gem-7'), true)

    const explicitReapprovedRes = evaluatePrLoop(
      {
        prs: [
          {
            number: 65,
            title: 'auth tests',
            headRefName: 'lane/L7-auth',
            headRefOid: sha,
            mergeable: 'MERGEABLE',
            lastCommitAt: '2027-01-01T00:20:00Z',
            files: ['tests/auth.test.ts'],
            reviews: [
              ...ambiguousReviews,
              {
                author: { login: 'windingwind' },
                state: 'COMMENTED',
                body: 'dsh-codex-review4\nVERDICT: APPROVE',
                commit: { oid: sha },
                submittedAt: '2027-01-01T00:37:00Z',
              },
              {
                author: { login: 'windingwind' },
                state: 'COMMENTED',
                body: 'dsh-claude-review\nVERDICT: APPROVE',
                commit: { oid: sha },
                submittedAt: '2027-01-01T00:38:00Z',
              },
            ],
            comments: [],
            checks: ALL_GREEN_CHECKS,
          },
        ],
        sessions,
      },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(explicitReapprovedRes.decisions.some((d) => d.action === 'ping-lane-findings'), false)
    assert.equal(explicitReapprovedRes.decisions.some((d) => d.action === 'ping-lane-merge' && d.target === 'dsh-gem-7'), true)
  })

  it('persists base push CI hold across pending/unavailable until explicit SUCCESS and alerts once per full SHA forever (PR #57 Major 1)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pr-loop-base-hold-'))
    const stateFile = join(tmp, 'state.json')
    const logFile = join(tmp, 'pr-loop.log')
    const offFile = join(tmp, 'OFF')
    const sha = 'f1e2d3c000000000000000000000000000000000'
    const failBaseSha = 'deadbee000000000000000000000000000000000'
    const readyPr = () => [
      {
        number: 61,
        title: 'ready PR',
        headRefName: 'lane/L10-ready',
        headRefOid: sha,
        mergeable: 'MERGEABLE',
        lastCommitAt: '2027-01-01T00:20:00Z',
        files: ['tools/pr-loop/index.mjs'],
        reviews: [
          {
            author: { login: 'windingwind' },
            state: 'COMMENTED',
            body: 'VERDICT: APPROVE',
            commit: { oid: sha },
            submittedAt: '2027-01-01T00:30:00Z',
          },
        ],
        comments: [],
        checks: ALL_GREEN_CHECKS,
      },
    ]
    const sent = []

    try {
      // 1. Failure -> alerts coordinator once and holds self-merge
      const r1 = runPrLoop({
        stateFile,
        logFile,
        offFile,
        coordinatorSession: 'coord-session',
        ciHeld: false,
        nowMs: T0,
        fetchPrs: readyPr,
        fetchSessions: WAITING_LANE_10,
        fetchBasePushCi: () => ({ headSha: failBaseSha, status: 'completed', conclusion: 'FAILURE' }),
        sendPing: (t, m) => sent.push([t, m]),
      })
      assert.equal(r1.records.some((r) => r.key === `base-ci-failed:integration/m2:${failBaseSha}` && r.status === 'sent'), true)
      assert.equal(r1.records.some((r) => r.action === 'ping-lane-merge'), false)

      // 2. Same failure 60 min later (beyond 30-min cooldown) -> coordinator alert is STILL deduped
      const r2 = runPrLoop({
        stateFile,
        logFile,
        offFile,
        coordinatorSession: 'coord-session',
        ciHeld: false,
        nowMs: T0 + 60 * 60 * 1000,
        fetchPrs: readyPr,
        fetchSessions: WAITING_LANE_10,
        fetchBasePushCi: () => ({ headSha: failBaseSha, status: 'completed', conclusion: 'FAILURE' }),
        sendPing: (t, m) => sent.push([t, m]),
      })
      assert.equal(r2.records.some((r) => r.key === `base-ci-failed:integration/m2:${failBaseSha}` && r.status === 'deduped'), true)
      assert.equal(r2.records.some((r) => r.action === 'ping-lane-merge'), false)

      // 3. Subsequent run in_progress (null conclusion) or unavailable (null) -> hold PERSISTS, no ping-lane-merge
      const r3 = runPrLoop({
        stateFile,
        logFile,
        offFile,
        coordinatorSession: 'coord-session',
        ciHeld: false,
        nowMs: T0 + 65 * 60 * 1000,
        fetchPrs: readyPr,
        fetchSessions: WAITING_LANE_10,
        fetchBasePushCi: () => ({ headSha: '1111111000000000000000000000000000000000', status: 'in_progress', conclusion: null }),
        sendPing: (t, m) => sent.push([t, m]),
      })
      assert.equal(r3.records.some((r) => r.action === 'ping-lane-merge'), false)

      const r4 = runPrLoop({
        stateFile,
        logFile,
        offFile,
        coordinatorSession: 'coord-session',
        ciHeld: false,
        nowMs: T0 + 70 * 60 * 1000,
        fetchPrs: readyPr,
        fetchSessions: WAITING_LANE_10,
        fetchBasePushCi: () => null,
        sendPing: (t, m) => sent.push([t, m]),
      })
      assert.equal(r4.records.some((r) => r.action === 'ping-lane-merge'), false)

      // 4. Explicit SUCCESS clears hold -> ping-lane-merge resumes
      const r5 = runPrLoop({
        stateFile,
        logFile,
        offFile,
        coordinatorSession: 'coord-session',
        ciHeld: false,
        nowMs: T0 + 75 * 60 * 1000,
        fetchPrs: readyPr,
        fetchSessions: WAITING_LANE_10,
        fetchBasePushCi: () => ({ headSha: '2222222000000000000000000000000000000000', status: 'completed', conclusion: 'SUCCESS' }),
        sendPing: (t, m) => sent.push([t, m]),
      })
      assert.equal(r5.records.some((r) => r.action === 'ping-lane-merge' && r.status === 'sent'), true)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('re-sends unchanged-state pings after configurable cooldown and respects --dry-run (v2 #1)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pr-loop-cooldown-'))
    const stateFile = join(tmp, 'state.json')
    const logFile = join(tmp, 'pr-loop.log')
    const offFile = join(tmp, 'OFF')
    const sent = []
    const customCooldownMs = 5 * 60 * 1000

    try {
      const dry = runPrLoop({
        dryRun: true,
        stateFile,
        logFile,
        offFile,
        nowMs: T0,
        cooldownMs: customCooldownMs,
        fetchPrs: DEDUPE_PRS,
        fetchSessions: NO_SESSIONS,
        fetchBasePushCi: () => null,
        sendPing: (t, m) => sent.push([t, m]),
      })
      assert.equal(sent.length, 0)
      assert.equal(dry.records[0]?.status, 'dry-run')

      // First live run sends
      const first = runPrLoop({
        dryRun: false,
        stateFile,
        logFile,
        offFile,
        nowMs: T0,
        cooldownMs: customCooldownMs,
        fetchPrs: DEDUPE_PRS,
        fetchSessions: NO_SESSIONS,
        fetchBasePushCi: () => null,
        sendPing: (t, m) => sent.push([t, m]),
      })
      assert.equal(sent.length, 1)
      assert.equal(first.records[0]?.status, 'sent')

      // Inside 5-min cooldown -> deduped
      const second = runPrLoop({
        dryRun: false,
        stateFile,
        logFile,
        offFile,
        nowMs: T0 + 4 * 60 * 1000,
        cooldownMs: customCooldownMs,
        fetchPrs: DEDUPE_PRS,
        fetchSessions: NO_SESSIONS,
        fetchBasePushCi: () => null,
        sendPing: (t, m) => sent.push([t, m]),
      })
      assert.equal(sent.length, 1)
      assert.equal(second.records[0]?.status, 'deduped')

      // After 5-min cooldown -> re-sent for unchanged state
      const third = runPrLoop({
        dryRun: false,
        stateFile,
        logFile,
        offFile,
        nowMs: T0 + customCooldownMs,
        cooldownMs: customCooldownMs,
        fetchPrs: DEDUPE_PRS,
        fetchSessions: NO_SESSIONS,
        fetchBasePushCi: () => null,
        sendPing: (t, m) => sent.push([t, m]),
      })
      assert.equal(sent.length, 2)
      assert.equal(third.records[0]?.status, 'sent')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('makes a cycle a complete no-op when the OFF flag file exists (v2 #5)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pr-loop-off-'))
    const stateFile = join(tmp, 'state.json')
    const logFile = join(tmp, 'pr-loop.log')
    const offFile = join(tmp, 'OFF')
    writeFileSync(offFile, 'paused\n', 'utf8')
    let fetched = false

    try {
      const res = runPrLoop({
        dryRun: false,
        stateFile,
        logFile,
        offFile,
        nowMs: T0,
        fetchPrs: () => {
          fetched = true
          return DEDUPE_PRS()
        },
        fetchSessions: () => {
          fetched = true
          return []
        },
      })
      assert.equal(res.off, true)
      assert.equal(fetched, false)
      assert.equal(res.records.length, 0)
      const logEntry = JSON.parse(readFileSync(logFile, 'utf8').trim())
      assert.equal(logEntry.status, 'off')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('retries once with backoff on ETIMEDOUT and logs final status (v2 #6)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pr-loop-retry-'))
    const stateFile = join(tmp, 'state.json')
    const logFile = join(tmp, 'pr-loop.log')
    const offFile = join(tmp, 'OFF')
    const slept = []

    try {
      // 1. ETIMEDOUT on first attempt, succeeds on retry -> logged once with status=sent, retried=true
      let attempts = 0
      const okRes = runPrLoop({
        dryRun: false,
        stateFile,
        logFile,
        offFile,
        nowMs: T0,
        retryBackoffMs: 250,
        sleep: (ms) => slept.push(ms),
        fetchPrs: DEDUPE_PRS,
        fetchSessions: NO_SESSIONS,
        fetchBasePushCi: () => null,
        sendPing: () => {
          attempts += 1
          if (attempts === 1) {
            throw Object.assign(new Error('spawnSync agent-deck ETIMEDOUT'), { code: 'ETIMEDOUT' })
          }
        },
      })
      assert.equal(attempts, 2)
      assert.deepEqual(slept, [250])
      assert.equal(okRes.records[0]?.status, 'sent')
      assert.equal(okRes.records[0]?.retried, true)

      // 2. ETIMEDOUT on both attempts -> logged once with status=error, retried=true
      let failAttempts = 0
      const failRes = runPrLoop({
        dryRun: false,
        stateFile,
        logFile,
        offFile,
        nowMs: T0 + DEFAULT_COOLDOWN_MS,
        retryBackoffMs: 250,
        sleep: (ms) => slept.push(ms),
        fetchPrs: DEDUPE_PRS,
        fetchSessions: NO_SESSIONS,
        fetchBasePushCi: () => null,
        sendPing: () => {
          failAttempts += 1
          throw Object.assign(new Error('spawnSync agent-deck ETIMEDOUT'), { code: 'ETIMEDOUT' })
        },
      })
      assert.equal(failAttempts, 2)
      assert.equal(failRes.records[0]?.status, 'error')
      assert.equal(failRes.records[0]?.retried, true)

      const logLines = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      assert.equal(logLines.length, 2)
      assert.equal(logLines[0].status, 'sent')
      assert.equal(logLines[0].retried, true)
      assert.equal(logLines[1].status, 'error')
      assert.equal(logLines[1].retried, true)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('carries over reviewer verdicts across conflict-free integration/m2 merges and blocks conflicted merges (PROCESS §4)', () => {
    const ORIG_HEAD = '1111111111111111111111111111111111111111'
    const SYNC_HEAD = '2222222222222222222222222222222222222222'
    const BASE_TIP = '9999999999999999999999999999999999999999'

    // 1. collectAcceptedHeads carries over parent when remerge-diff is empty and 2nd parent is ancestor of base
    const cleanAccepted = collectAcceptedHeads(SYNC_HEAD, 'refs/remotes/origin/integration/m2', {
      getParents: (sha) => (sha === SYNC_HEAD ? [ORIG_HEAD, BASE_TIP] : ['0000000000000000000000000000000000000000']),
      isAncestor: (anc) => anc === BASE_TIP,
      getRemergeDiff: () => '',
    })
    assert.deepEqual(cleanAccepted, [SYNC_HEAD, ORIG_HEAD])

    // 2. Non-empty remerge-diff (conflicted merge) does NOT carry over
    const conflictedAccepted = collectAcceptedHeads(SYNC_HEAD, 'refs/remotes/origin/integration/m2', {
      getParents: (sha) => (sha === SYNC_HEAD ? [ORIG_HEAD, BASE_TIP] : ['0000000000000000000000000000000000000000']),
      isAncestor: (anc) => anc === BASE_TIP,
      getRemergeDiff: () => 'diff --git a/foo.ts b/foo.ts\n+resolved conflict\n',
    })
    assert.deepEqual(conflictedAccepted, [SYNC_HEAD])

    // 3. Merge from non-base branch does NOT carry over
    const nonBaseAccepted = collectAcceptedHeads(SYNC_HEAD, 'refs/remotes/origin/integration/m2', {
      getParents: (sha) => (sha === SYNC_HEAD ? [ORIG_HEAD, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'] : []),
      isAncestor: () => false,
      getRemergeDiff: () => '',
    })
    assert.deepEqual(nonBaseAccepted, [SYNC_HEAD])

    // 4. evaluatePrLoop: conflict-free sync merge carries over both review + VERDICT comment -> no reviewer ping, emits merge
    const sessions = [{ id: 's7', title: 'dsh-gem-7', status: 'waiting', lastOutput: 'done' }]
    const cleanPr = {
      number: 70,
      title: 'auth tests',
      headRefName: 'lane/L7-auth',
      headRefOid: SYNC_HEAD,
      acceptedHeads: cleanAccepted,
      mergeable: 'MERGEABLE',
      lastCommitAt: '2027-01-01T00:40:00Z',
      files: ['tests/auth.test.ts'],
      reviews: [
        {
          author: { login: 'dsh-codex-review4' },
          state: 'COMMENTED',
          body: 'VERDICT: APPROVE',
          commit: { oid: ORIG_HEAD },
          submittedAt: '2027-01-01T00:30:00Z',
        },
      ],
      comments: [
        {
          author: { login: 'dsh-claude-review' },
          body: `VERDICT: APPROVE\nChecked ${ORIG_HEAD.slice(0, 7)}.`,
          createdAt: '2027-01-01T00:31:00Z',
        },
      ],
      checks: ALL_GREEN_CHECKS,
    }
    const cleanRes = evaluatePrLoop({ prs: [cleanPr], sessions }, { lastSentAt: {} }, T0)
    assert.equal(cleanRes.decisions.some((d) => d.action === 'ping-reviewer'), false)
    assert.equal(cleanRes.decisions.some((d) => d.action === 'ping-lane-merge' && d.target === 'dsh-gem-7'), true)

    // 5. evaluatePrLoop: conflicted sync merge does NOT carry over -> pings both reviewers and withholds merge
    const conflictedRes = evaluatePrLoop(
      { prs: [{ ...cleanPr, acceptedHeads: conflictedAccepted }], sessions },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(conflictedRes.decisions.some((d) => d.action === 'ping-lane-merge'), false)
    assert.equal(conflictedRes.decisions.some((d) => d.action === 'ping-reviewer' && d.target === 'dsh-codex-review4'), true)
    assert.equal(conflictedRes.decisions.some((d) => d.action === 'ping-reviewer' && d.target === 'dsh-claude-review'), true)
  })

  it('gates reviewer pings on cloud checks only (not host), treats skipped PR host as satisfied, and reminds L10 to refresh audit-matrix on base SHA advance (#73)', () => {
    const sha = '3333333333333333333333333333333333333333'
    const sessions = [{ id: 's10', title: 'dsh-gem-10', status: 'waiting', lastOutput: 'done' }]

    // 1. Cloud checks incomplete (missing 4 of 5 matrix jobs) or IN_PROGRESS -> do NOT ping reviewer
    const partialCloud = evaluatePrLoop(
      {
        prs: [
          {
            number: 80,
            title: 'tools change',
            headRefName: 'lane/L10-tools',
            headRefOid: sha,
            mergeable: 'MERGEABLE',
            lastCommitAt: '2027-01-01T00:20:00Z',
            files: ['tools/pr-loop/index.mjs'],
            reviews: [],
            comments: [],
            checks: [
              { name: 'checks', conclusion: 'SUCCESS' },
              { name: 'gates (test:compat)', conclusion: 'SUCCESS' },
              { name: 'api-diff', conclusion: 'SUCCESS' },
              { name: 'secret-scan', conclusion: 'SUCCESS' },
            ],
          },
        ],
        sessions,
      },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(partialCloud.decisions.some((d) => d.action === 'ping-reviewer'), false)

    const cloudPending = evaluatePrLoop(
      {
        prs: [
          {
            number: 80,
            title: 'tools change',
            headRefName: 'lane/L10-tools',
            headRefOid: sha,
            mergeable: 'MERGEABLE',
            lastCommitAt: '2027-01-01T00:20:00Z',
            files: ['tools/pr-loop/index.mjs'],
            reviews: [],
            comments: [],
            checks: [
              ...CLOUD_GREEN_CHECKS.slice(1),
              { name: 'checks', status: 'IN_PROGRESS', conclusion: '' },
              { name: 'host', status: 'QUEUED', conclusion: '' },
            ],
          },
        ],
        sessions,
      },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(cloudPending.decisions.some((d) => d.action === 'ping-reviewer'), false)

    // 2. Complete cloud checks all SUCCESS while host is QUEUED -> DO ping reviewer (host does not gate review)
    const cloudReady = evaluatePrLoop(
      {
        prs: [
          {
            number: 80,
            title: 'tools change',
            headRefName: 'lane/L10-tools',
            headRefOid: sha,
            mergeable: 'MERGEABLE',
            lastCommitAt: '2027-01-01T00:20:00Z',
            files: ['tools/pr-loop/index.mjs'],
            reviews: [],
            comments: [],
            checks: [...CLOUD_GREEN_CHECKS, { name: 'host', status: 'QUEUED', conclusion: '' }],
          },
        ],
        sessions,
      },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(cloudReady.decisions.some((d) => d.action === 'ping-reviewer' && d.target === 'dsh-codex-review4'), true)

    // 3. Approved PR: checks + host:SKIPPED WITHOUT all 5 matrix jobs -> NO ping-lane-merge;
    //    complete cloud checks + host:SKIPPED -> emits ping-lane-merge; host:FAILURE -> NO ping-lane-merge
    const approvedBase = {
      number: 81,
      title: 'docs update',
      headRefName: 'lane/L10-docs',
      headRefOid: sha,
      mergeable: 'MERGEABLE',
      lastCommitAt: '2027-01-01T00:20:00Z',
      files: ['docs/delivery/M2-audit-response.md'],
      reviews: [
        {
          author: { login: 'dsh-codex-review4' },
          state: 'COMMENTED',
          body: 'VERDICT: APPROVE',
          commit: { oid: sha },
          submittedAt: '2027-01-01T00:30:00Z',
        },
      ],
      comments: [],
    }
    const partialMergeRes = evaluatePrLoop(
      {
        prs: [
          {
            ...approvedBase,
            checks: [
              { name: 'checks', conclusion: 'SUCCESS' },
              { name: 'host', conclusion: 'SKIPPED' },
            ],
          },
        ],
        sessions,
      },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(partialMergeRes.decisions.some((d) => d.action === 'ping-lane-merge'), false)

    const skippedHostRes = evaluatePrLoop(
      { prs: [{ ...approvedBase, checks: [...CLOUD_GREEN_CHECKS, { name: 'host', conclusion: 'SKIPPED' }] }], sessions },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(skippedHostRes.decisions.some((d) => d.action === 'ping-lane-merge' && d.target === 'dsh-gem-10'), true)

    const failedHostRes = evaluatePrLoop(
      { prs: [{ ...approvedBase, checks: [...CLOUD_GREEN_CHECKS, { name: 'host', conclusion: 'FAILURE' }] }], sessions },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(failedHostRes.decisions.some((d) => d.action === 'ping-lane-merge'), false)

    // 4. After-merge audit-matrix reminder: failed send on B retries on next cycle, then stays silent after success
    const tmp = mkdtempSync(join(tmpdir(), 'pr-loop-audit-refresh-'))
    const stateFile = join(tmp, 'state.json')
    const logFile = join(tmp, 'pr-loop.log')
    const offFile = join(tmp, 'OFF')
    const baseOld = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const baseNew = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    let sendCalls = 0
    try {
      // Cycle 1 (A): seeds baseline, no reminder
      const c1 = runPrLoop({
        dryRun: false,
        stateFile,
        logFile,
        offFile,
        nowMs: T0,
        fetchPrs: () => [],
        fetchSessions: () => [],
        fetchBasePushCi: () => ({ headSha: baseOld, status: 'completed', conclusion: 'SUCCESS' }),
        sendPing: () => {
          sendCalls += 1
        },
      })
      assert.equal(c1.records.length, 0)

      // Cycle 2 (B, sender throws): logged as error, does NOT advance lastSeenBaseShaByBranch
      const c2 = runPrLoop({
        dryRun: false,
        stateFile,
        logFile,
        offFile,
        nowMs: T0 + 60_000,
        fetchPrs: () => [],
        fetchSessions: () => [],
        fetchBasePushCi: () => ({ headSha: baseNew, status: 'in_progress', conclusion: null }),
        sendPing: () => {
          sendCalls += 1
          throw new Error('temporary send failure')
        },
      })
      assert.equal(c2.records.some((r) => r.action === 'ping-lane-audit-refresh' && r.status === 'error'), true)

      // Cycle 3 (B, sender recovers): retries and succeeds, advancing lastSeenBaseShaByBranch to B
      const c3 = runPrLoop({
        dryRun: false,
        stateFile,
        logFile,
        offFile,
        nowMs: T0 + 120_000,
        fetchPrs: () => [],
        fetchSessions: () => [],
        fetchBasePushCi: () => ({ headSha: baseNew, status: 'in_progress', conclusion: null }),
        sendPing: () => {
          sendCalls += 1
        },
      })
      assert.equal(c3.records.some((r) => r.action === 'ping-lane-audit-refresh' && r.status === 'sent'), true)

      // Cycle 4 (B, after success): silent
      const c4 = runPrLoop({
        dryRun: false,
        stateFile,
        logFile,
        offFile,
        nowMs: T0 + 180_000,
        fetchPrs: () => [],
        fetchSessions: () => [],
        fetchBasePushCi: () => ({ headSha: baseNew, status: 'completed', conclusion: 'SUCCESS' }),
        sendPing: () => {
          sendCalls += 1
        },
      })
      assert.equal(c4.records.length, 0)
      assert.equal(sendCalls, 2)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})

const decisionKeys = (r) => r.decisions.map((d) => d.key)

describe('tools/pr-loop CI-held mode and stall alarm', () => {
  const head = 'c0ffee0000000000000000000000000000000000'
  const coord = 'coord-session'
  const pr = (over = {}) => ({
    number: 90,
    title: 'docs',
    headRefName: 'lane/L10-docs',
    headRefOid: head,
    mergeable: 'MERGEABLE',
    lastCommitAt: '2027-01-01T00:30:00Z',
    files: ['docs/architecture.md'],
    reviews: [],
    comments: [],
    checks: [],
    ...over,
  })
  const approved = {
    author: { login: 'windingwind' },
    state: 'COMMENTED',
    body: 'dsh-codex-review4\nVERDICT: APPROVE',
    commit: { oid: head },
    submittedAt: '2027-01-01T00:35:00Z',
  }
  const keys = decisionKeys

  it('reads CONDUCTABLE_PRLOOP_CI_HELD strictly as "1"', () => {
    assert.equal(resolveCiHeld({ CONDUCTABLE_PRLOOP_CI_HELD: '1' }), true)
    assert.equal(resolveCiHeld({ CONDUCTABLE_PRLOOP_CI_HELD: 'true' }), false)
    assert.equal(resolveCiHeld({}), false)
  })

  it('pings the reviewer on a new head without CI only while CI is held', () => {
    const snap = (ciHeld) => ({ prs: [pr()], sessions: [], coordinatorSession: coord, ciHeld })
    assert.equal(keys(evaluatePrLoop(snap(false), { lastSentAt: {} }, T0)).includes('review:pr#90:dsh-codex-review4:c0ffee0'), false)
    const held = evaluatePrLoop(snap(true), { lastSentAt: {} }, T0)
    const ping = held.decisions.find((d) => d.key === 'review:pr#90:dsh-codex-review4:c0ffee0')
    assert.match(ping?.message ?? '', /Cloud CI is held/)
  })

  it('alarms the coordinator when a reviewable head waits >= 15 min without a verdict', () => {
    const snap = { prs: [pr()], sessions: [], coordinatorSession: coord, ciHeld: true }
    const early = evaluatePrLoop(snap, { lastSentAt: {} }, Date.parse('2027-01-01T00:44:00Z'))
    assert.equal(keys(early).some((k) => k.startsWith('stall-review:')), false)
    const late = evaluatePrLoop(snap, { lastSentAt: {} }, Date.parse('2027-01-01T00:45:00Z'))
    const alarm = late.decisions.find((d) => d.key === 'stall-review:pr#90:c0ffee0')
    assert.equal(alarm?.target, coord)
    // No coordinator configured -> no alarm
    const none = evaluatePrLoop({ ...snap, coordinatorSession: null }, { lastSentAt: {} }, T0)
    assert.equal(keys(none).some((k) => k.startsWith('stall-')), false)
  })

  it('alarms on green+approved left unmerged >= 20 min, and on a base idle >= 45 min; both off while CI is held', () => {
    const green = pr({ reviews: [approved], checks: ALL_GREEN_CHECKS })
    const base = { headSha: 'b'.repeat(40), status: 'completed', conclusion: 'SUCCESS' }
    const state = { lastSentAt: {}, baseAdvancedAtByBranch: { 'integration/m2': { sha: base.headSha, at: Date.parse('2027-01-01T00:00:00Z') } } }
    const at = Date.parse('2027-01-01T00:56:00Z')
    const r = evaluatePrLoop({ prs: [green], sessions: [], coordinatorSession: coord, basePushCi: base }, state, at)
    assert.equal(keys(r).includes('stall-merge:pr#90:c0ffee0'), true)
    assert.equal(keys(r).includes(`stall-base:integration/m2:${base.headSha}`), true)
    const held = evaluatePrLoop({ prs: [green], sessions: [], coordinatorSession: coord, basePushCi: base, ciHeld: true }, state, at)
    assert.equal(keys(held).some((k) => k.startsWith('stall-merge:') || k.startsWith('stall-base:')), false)
    // A base advance resets the idle clock
    const moved = evaluatePrLoop(
      { prs: [green], sessions: [], coordinatorSession: coord, basePushCi: { ...base, headSha: 'c'.repeat(40) } },
      state,
      at,
    )
    assert.equal(keys(moved).some((k) => k.startsWith('stall-base:')), false)
    assert.equal(moved.nextBaseAdvancedAtByBranch['integration/m2'].at, at)
  })

  it('measures 20-min merge stall from later of approval, carried sync commit, and final check completion, and ignores CONFLICTING/UNKNOWN PRs (Majors 1 & 2)', () => {
    const base = { headSha: 'b'.repeat(40), status: 'completed', conclusion: 'SUCCESS' }
    const baseState = {
      lastSentAt: {},
      baseAdvancedAtByBranch: { 'integration/m2': { sha: base.headSha, at: Date.parse('2027-01-01T00:00:00Z') } },
    }

    // 1. Approved at 00:10Z, verify completed at 00:59Z -> at 01:00Z only 1 green minute: NO stall-merge
    const slowCiPr = pr({
      lastCommitAt: '2027-01-01T00:05:00Z',
      reviews: [{ ...approved, submittedAt: '2027-01-01T00:10:00Z' }],
      checks: [
        { name: 'verify', conclusion: 'SUCCESS', completedAt: '2027-01-01T00:59:00Z' },
        { name: 'host', conclusion: 'SKIPPED', completedAt: '2027-01-01T00:59:00Z' },
      ],
    })
    const at1m = evaluatePrLoop(
      { prs: [slowCiPr], sessions: [], coordinatorSession: coord, basePushCi: base },
      baseState,
      Date.parse('2027-01-01T01:00:00Z'),
    )
    assert.equal(keys(at1m).includes('stall-merge:pr#90:c0ffee0'), false)

    // Just below 20 min (01:18:59Z) -> NO alarm; at 20 min (01:19:00Z) -> alarm fires!
    const at19m59s = evaluatePrLoop(
      { prs: [slowCiPr], sessions: [], coordinatorSession: coord, basePushCi: base },
      { ...baseState, mergeReadySinceByPr: at1m.nextMergeReadySinceByPr },
      Date.parse('2027-01-01T01:18:59Z'),
    )
    assert.equal(keys(at19m59s).includes('stall-merge:pr#90:c0ffee0'), false)

    const at20m = evaluatePrLoop(
      { prs: [slowCiPr], sessions: [], coordinatorSession: coord, basePushCi: base },
      { ...baseState, mergeReadySinceByPr: at19m59s.nextMergeReadySinceByPr },
      Date.parse('2027-01-01T01:19:00Z'),
    )
    assert.equal(keys(at20m).includes('stall-merge:pr#90:c0ffee0'), true)

    // 2. Carried-over approval at 00:10Z on parent commit, conflict-free sync commit at 00:50Z ->
    //    at 01:09:59Z (19m59s after sync commit) NO alarm; at 01:10:00Z (20m) alarm fires!
    const parentSha = '1111111000000000000000000000000000000000'
    const carriedPr = pr({
      lastCommitAt: '2027-01-01T00:50:00Z',
      acceptedHeads: [head, parentSha],
      reviews: [{ ...approved, commit: { oid: parentSha }, submittedAt: '2027-01-01T00:10:00Z' }],
      checks: [
        { name: 'verify', conclusion: 'SUCCESS', completedAt: '2027-01-01T00:50:00Z' },
        { name: 'host', conclusion: 'SKIPPED', completedAt: '2027-01-01T00:50:00Z' },
      ],
    })
    assert.equal(
      keys(
        evaluatePrLoop(
          { prs: [carriedPr], sessions: [], coordinatorSession: coord, basePushCi: base },
          baseState,
          Date.parse('2027-01-01T01:09:59Z'),
        ),
      ).includes('stall-merge:pr#90:c0ffee0'),
      false,
    )
    assert.equal(
      keys(
        evaluatePrLoop(
          { prs: [carriedPr], sessions: [], coordinatorSession: coord, basePushCi: base },
          baseState,
          Date.parse('2027-01-01T01:10:00Z'),
        ),
      ).includes('stall-merge:pr#90:c0ffee0'),
      true,
    )

    // 3. CONFLICTING or UNKNOWN mergeable PR must NOT set anyMergeReady or trigger stall-base / stall-merge
    for (const badMergeable of ['CONFLICTING', 'UNKNOWN']) {
      const blockedPr = pr({
        mergeable: badMergeable,
        reviews: [{ ...approved, submittedAt: '2027-01-01T00:10:00Z' }],
        checks: [
          { name: 'verify', conclusion: 'SUCCESS', completedAt: '2027-01-01T00:15:00Z' },
          { name: 'host', conclusion: 'SKIPPED', completedAt: '2027-01-01T00:15:00Z' },
        ],
      })
      const rBlocked = evaluatePrLoop(
        { prs: [blockedPr], sessions: [], coordinatorSession: coord, basePushCi: base },
        baseState,
        Date.parse('2027-01-01T01:00:00Z'),
      )
      assert.equal(keys(rBlocked).some((k) => k.startsWith('stall-merge:') || k.startsWith('stall-base:')), false, badMergeable)
    }

    // 4. Eligibility loss & re-entry on same head: MERGEABLE (00:41Z) -> CONFLICTING (00:42Z) ->
    //    MERGEABLE (01:00Z) must reset start time to 01:00Z (no alarm until 01:20Z)
    const transChecks = [
      { name: 'verify', conclusion: 'SUCCESS', completedAt: '2027-01-01T00:40:00Z' },
      { name: 'host', conclusion: 'SKIPPED', completedAt: '2027-01-01T00:40:00Z' },
    ]
    const s1 = evaluatePrLoop(
      { prs: [pr({ reviews: [approved], checks: transChecks, mergeable: 'MERGEABLE' })], sessions: [], coordinatorSession: coord, basePushCi: base },
      baseState,
      Date.parse('2027-01-01T00:41:00Z'),
    )
    assert.equal(s1.nextMergeReadySinceByPr[`integration/m2:90:${head}`], Date.parse('2027-01-01T00:40:00Z'))

    const s2 = evaluatePrLoop(
      { prs: [pr({ reviews: [approved], checks: transChecks, mergeable: 'CONFLICTING' })], sessions: [], coordinatorSession: coord, basePushCi: base },
      { ...baseState, mergeReadySinceByPr: s1.nextMergeReadySinceByPr },
      Date.parse('2027-01-01T00:42:00Z'),
    )
    assert.equal(s2.nextMergeReadySinceByPr[`integration/m2:90:${head}`], null)

    // Re-entry at 01:00Z -> starts fresh at 01:00Z, NO alarm!
    const s3 = evaluatePrLoop(
      { prs: [pr({ reviews: [approved], checks: transChecks, mergeable: 'MERGEABLE' })], sessions: [], coordinatorSession: coord, basePushCi: base },
      { ...baseState, mergeReadySinceByPr: s2.nextMergeReadySinceByPr },
      Date.parse('2027-01-01T01:00:00Z'),
    )
    assert.equal(keys(s3).includes('stall-merge:pr#90:c0ffee0'), false)
    assert.equal(s3.nextMergeReadySinceByPr[`integration/m2:90:${head}`], Date.parse('2027-01-01T01:00:00Z'))

    // At 01:19:59Z -> still NO alarm; at 01:20:00Z -> alarm fires!
    const s4 = evaluatePrLoop(
      { prs: [pr({ reviews: [approved], checks: transChecks, mergeable: 'MERGEABLE' })], sessions: [], coordinatorSession: coord, basePushCi: base },
      { ...baseState, mergeReadySinceByPr: s3.nextMergeReadySinceByPr },
      Date.parse('2027-01-01T01:19:59Z'),
    )
    assert.equal(keys(s4).includes('stall-merge:pr#90:c0ffee0'), false)

    const s5 = evaluatePrLoop(
      { prs: [pr({ reviews: [approved], checks: transChecks, mergeable: 'MERGEABLE' })], sessions: [], coordinatorSession: coord, basePushCi: base },
      { ...baseState, mergeReadySinceByPr: s4.nextMergeReadySinceByPr },
      Date.parse('2027-01-01T01:20:00Z'),
    )
    assert.equal(keys(s5).includes('stall-merge:pr#90:c0ffee0'), true)
  })
})

describe('tools/pr-loop check sets', () => {
  it('accepts the single verify job (ci.yml since #81) as the cloud check set', async () => {
    const { areCloudChecksGreen, areChecksGreen } = await import('./index.mjs')
    const v = [{ name: 'verify', conclusion: 'SUCCESS' }]
    assert.equal(areCloudChecksGreen(v), true)
    assert.equal(areChecksGreen([...v, { name: 'host', conclusion: 'SKIPPED' }]), true)
    assert.equal(areChecksGreen(v), false)
    assert.equal(areCloudChecksGreen([{ name: 'verify', conclusion: 'FAILURE' }]), false)
  })

  it('ignores a SKIPPED install job (scheduled only for integration/main) but not a red or pending one', async () => {
    const { areCloudChecksGreen, areChecksGreen } = await import('./index.mjs')
    const prChecks = [
      { name: 'verify', conclusion: 'SUCCESS' },
      { name: 'host', conclusion: 'SUCCESS' },
      { name: 'install', conclusion: 'SKIPPED' },
      { name: 'main-via-pr', conclusion: 'SKIPPED' },
    ]
    assert.equal(areCloudChecksGreen(prChecks), true)
    assert.equal(areChecksGreen(prChecks), true)
    const withInstall = (conclusion) => prChecks.map((c) => (c.name === 'install' ? { name: 'install', conclusion } : c))
    assert.equal(areCloudChecksGreen(withInstall('FAILURE')), false)
    assert.equal(areChecksGreen(withInstall('FAILURE')), false)
    assert.equal(areCloudChecksGreen(withInstall('IN_PROGRESS')), false)
    assert.equal(areChecksGreen(withInstall('IN_PROGRESS')), false)
    // A skipped required job never counts as green.
    assert.equal(areCloudChecksGreen([{ name: 'verify', conclusion: 'SKIPPED' }]), false)
  })
})

describe('tools/pr-loop review assignment on integration/w2 (2027-01-02 stall)', () => {
  const coord = 'coord-session'
  // Real W2 PR check shape: install (main-only) and retarget-to-main `ci` are SKIPPED.
  const W2_CHECKS = [
    { name: 'verify', conclusion: 'SUCCESS' },
    { name: 'main-via-pr', conclusion: 'SKIPPED' },
    { name: 'host', conclusion: 'SKIPPED' },
    { name: 'install', conclusion: 'SKIPPED' },
    { name: 'ci', conclusion: 'SKIPPED' },
  ]
  const at = Date.parse('2027-01-02T12:40:00Z')
  const w2pr = (number, files, over = {}) => ({
    number,
    title: `w2 #${number}`,
    headRefName: `lane/L${number % 9 + 1}-w2-x`,
    headRefOid: `${number}`.padEnd(40, 'a'),
    mergeable: 'MERGEABLE',
    lastCommitAt: '2027-01-02T12:00:00Z',
    files,
    reviews: [],
    comments: [],
    checks: W2_CHECKS,
    ...over,
  })
  const reviewers = (status) =>
    ['dsh-claude-review', 'dsh-codex-review2', 'dsh-codex-review3', 'dsh-codex-review4'].map((title) => ({
      title,
      status: typeof status === 'function' ? status(title) : status,
    }))

  it('treats SKIPPED non-required jobs as neutral and a SKIPPED required job as not green', async () => {
    const { areCloudChecksGreen, areChecksGreen } = await import('./index.mjs')
    assert.equal(areCloudChecksGreen(W2_CHECKS), true)
    assert.equal(areChecksGreen(W2_CHECKS), true)
    const skippedVerify = W2_CHECKS.map((c) => (c.name === 'verify' ? { ...c, conclusion: 'SKIPPED' } : c))
    assert.equal(areCloudChecksGreen(skippedVerify), false)
    assert.equal(areChecksGreen(skippedVerify), false)
    const redCi = W2_CHECKS.map((c) => (c.name === 'ci' ? { ...c, conclusion: 'FAILURE' } : c))
    assert.equal(areCloudChecksGreen(redCi), false)
  })

  it('pings every required reviewer of every open W2 PR without a current-head verdict in one cycle', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pr-loop-w2-'))
    try {
      const prs = [
        w2pr(253, ['packages/api-v1/src/x.ts', 'docs/adr/0016.md']),
        w2pr(254, ['packages/conductor/src/a.ts']),
        w2pr(255, ['docs/architecture.md']),
        w2pr(256, ['packages/session/src/access/credential.ts', 'tests/x.test.mjs']),
      ]
      const sent = []
      const r = runPrLoop({
        stateFile: join(tmp, 'state.json'),
        logFile: join(tmp, 'log'),
        offFile: join(tmp, 'OFF'),
        coordinatorSession: coord,
        ciHeld: false,
        nowMs: at,
        baseBranches: ['integration/w2'],
        fetchPrsForBase: () => prs,
        fetchSessions: () => [],
        fetchReviewerSessions: () => reviewers('waiting'),
        fetchBasePushCiForBase: () => null,
        sendPing: (t, m) => sent.push([t, m]),
      })
      const pinged = r.records.filter((x) => x.action === 'ping-reviewer' && x.status === 'sent').map((x) => x.key).toSorted()
      assert.deepEqual(pinged, [
        `review:pr#253:dsh-codex-review4:${prs[0].headRefOid.slice(0, 7)}`,
        `review:pr#254:dsh-codex-review3:${prs[1].headRefOid.slice(0, 7)}`,
        `review:pr#255:dsh-codex-review4:${prs[2].headRefOid.slice(0, 7)}`,
        `review:pr#256:dsh-claude-review:${prs[3].headRefOid.slice(0, 7)}`,
        `review:pr#256:dsh-codex-review3:${prs[3].headRefOid.slice(0, 7)}`,
      ].toSorted())
      // All four heads are 40 min old with idle reviewers: one review-wait alarm per PR to the coordinator.
      assert.equal(r.records.filter((x) => x.key.startsWith('stall-review:') && x.status === 'sent' && x.target === coord).length, 4)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('alarms the coordinator after 15 min even when the CI gate blocks the reviewer ping, if a reviewer is idle', () => {
    const pending = w2pr(258, ['packages/conductor/src/a.ts'], {
      checks: [{ name: 'verify', status: 'IN_PROGRESS', conclusion: null }, { name: 'gate-x', conclusion: 'NEUTRAL' }],
    })
    const snap = (reviewerSessions, prsOver = pending) => ({ prs: [prsOver], sessions: [], reviewerSessions, coordinatorSession: coord })
    const r = evaluatePrLoop(snap(reviewers('waiting')), { lastSentAt: {} }, at, undefined, 'integration/w2')
    assert.equal(r.decisions.some((d) => d.action === 'ping-reviewer'), false)
    const alarm = r.decisions.find((d) => d.key === `stall-review:pr#258:${pending.headRefOid.slice(0, 7)}`)
    assert.equal(alarm?.target, coord)
    assert.match(alarm.message, /NOT sent, cloud checks not green: verify=IN_PROGRESS, gate-x=NEUTRAL/)
    // No idle reviewer -> no alarm (reviewers are the bottleneck, not the loop).
    const busy = evaluatePrLoop(snap(reviewers('running')), { lastSentAt: {} }, at, undefined, 'integration/w2')
    assert.equal(decisionKeys(busy).some((k) => k.startsWith('stall-review:')), false)
    // Red checks -> lane's problem, no review alarm.
    const red = w2pr(259, ['docs/a.md'], { checks: [{ name: 'verify', conclusion: 'FAILURE' }] })
    const redR = evaluatePrLoop(snap(reviewers('waiting'), red), { lastSentAt: {} }, at, undefined, 'integration/w2')
    assert.equal(decisionKeys(redR).some((k) => k.startsWith('stall-review:')), false)
    // Under 15 min -> no alarm.
    const fresh = evaluatePrLoop(snap(reviewers('waiting')), { lastSentAt: {} }, Date.parse('2027-01-02T12:14:00Z'), undefined, 'integration/w2')
    assert.equal(decisionKeys(fresh).some((k) => k.startsWith('stall-review:')), false)
  })

  it('suggests a reviewer-overrides line to rebalance a busy Codex reviewer onto an idle one', () => {
    const p = w2pr(255, ['docs/architecture.md'])
    const statuses = reviewers((t) => (t === 'dsh-codex-review4' ? 'running' : 'waiting'))
    const r = evaluatePrLoop({ prs: [p], sessions: [], reviewerSessions: statuses, coordinatorSession: coord }, { lastSentAt: {} }, at, undefined, 'integration/w2')
    const alarm = r.decisions.find((d) => d.key.startsWith('stall-review:pr#255:'))
    assert.match(alarm?.message ?? '', /reviewer-overrides\.txt: 255 replace=dsh-codex-review4 with=dsh-codex-review2/)
    assert.match(alarm.message, /reviewer ping sent/)
  })
})

describe('tools/pr-loop CI-held mode ignores outage-red checks', () => {
  it('raises no base hold/alert and no red-check continue ping while CI is held', () => {
    const head = 'd00d000000000000000000000000000000000000'
    const red = [{ name: 'verify', conclusion: 'FAILURE' }]
    const snap = (ciHeld) => ({
      prs: [{ number: 91, title: 't', headRefName: 'lane/L2-x', headRefOid: head, mergeable: 'MERGEABLE',
        lastCommitAt: '2027-01-01T00:55:00Z', files: ['packages/provider-codex/src/a.ts'], reviews: [], comments: [], checks: red }],
      sessions: [{ id: 's2', title: 'dsh-gem-2', status: 'waiting', lastOutput: '' }],
      coordinatorSession: 'coord-session',
      basePushCi: { headSha: 'e'.repeat(40), status: 'completed', conclusion: 'FAILURE' },
      ciHeld,
    })
    const live = evaluatePrLoop(snap(false), { lastSentAt: {} }, T0)
    assert.equal(live.decisions.some((d) => d.key.startsWith('base-ci-failed:')), true)
    assert.equal(live.decisions.some((d) => d.key === 'continue:pr#91:dsh-gem-2:d00d000'), true)
    const held = evaluatePrLoop(snap(true), { lastSentAt: {} }, T0)
    assert.equal(held.decisions.some((d) => d.key.startsWith('base-ci-failed:') || d.key.startsWith('continue:pr#91')), false)
    assert.deepEqual(held.nextBaseCiHoldByBranch, {})
  })

  it('sends no merge prompt while CI is held, even for a green approved PR', () => {
    const head = 'c0ffee0000000000000000000000000000000000'
    const pr = { number: 92, title: 't', headRefName: 'lane/L10-docs', headRefOid: head, mergeable: 'MERGEABLE',
      lastCommitAt: '2027-01-01T00:30:00Z', files: ['docs/architecture.md'], comments: [], checks: ALL_GREEN_CHECKS,
      reviews: [{ author: { login: 'windingwind' }, state: 'COMMENTED', body: 'dsh-codex-review4\nVERDICT: APPROVE',
        commit: { oid: head }, submittedAt: '2027-01-01T00:35:00Z' }] }
    const sessions = [{ id: 's10', title: 'dsh-gem-10', status: 'waiting', lastOutput: '' }]
    const merge = (ciHeld) => evaluatePrLoop({ prs: [pr], sessions, ciHeld }, { lastSentAt: {} }, T0)
      .decisions.some((d) => d.action === 'ping-lane-merge')
    assert.equal(merge(false), true)
    assert.equal(merge(true), false)
  })

  it('pings coordinator once per SHA when host is skipped on an integration/** push (#81)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pr-loop-host-skip-'))
    const stateFile = join(tmp, 'state.json')
    const logFile = join(tmp, 'pr-loop.log')
    const offFile = join(tmp, 'OFF')
    const sha1 = '5555555555555555555555555555555555555555'
    const sha2 = '6666666666666666666666666666666666666666'
    const sent = []
    try {
      runPrLoop({
        dryRun: false,
        stateFile,
        logFile,
        offFile,
        nowMs: T0,
        coordinatorSession: 'coord-session',
        ciHeld: false,
        fetchPrs: () => [],
        fetchSessions: () => [],
        fetchBasePushCi: () => ({
          headSha: sha1,
          status: 'completed',
          conclusion: 'SUCCESS',
          hostSkippedReason: 'DSH vendor pin unreachable',
        }),
        sendPing: (target, message) => sent.push({ target, message }),
      })
      assert.equal(sent.length, 1)
      assert.equal(sent[0].target, 'coord-session')
      assert.match(sent[0].message, /host was skipped \(NOT_VERIFIED\).*DSH vendor pin unreachable/)

      // Same sha1 even 2 hours later -> STILL deduped once per SHA forever
      runPrLoop({
        dryRun: false,
        stateFile,
        logFile,
        offFile,
        nowMs: T0 + 2 * 60 * 60_000,
        coordinatorSession: 'coord-session',
        ciHeld: false,
        fetchPrs: () => [],
        fetchSessions: () => [],
        fetchBasePushCi: () => ({
          headSha: sha1,
          status: 'completed',
          conclusion: 'SUCCESS',
          hostSkippedReason: 'DSH vendor pin unreachable',
        }),
        sendPing: (target, message) => sent.push({ target, message }),
      })
      assert.equal(sent.length, 1)

      // New sha2 -> pings again
      runPrLoop({
        dryRun: false,
        stateFile,
        logFile,
        offFile,
        nowMs: T0 + 3 * 60 * 60_000,
        coordinatorSession: 'coord-session',
        ciHeld: false,
        fetchPrs: () => [],
        fetchSessions: () => [],
        fetchBasePushCi: () => ({
          headSha: sha2,
          status: 'completed',
          conclusion: 'SUCCESS',
          hostSkippedReason: 'DSH vendor pin missing',
        }),
        sendPing: (target, message) => sent.push({ target, message }),
      })
      const hostSkipMsgs = sent.filter((s) => s.message.includes('host was skipped'))
      assert.equal(hostSkipMsgs.length, 2)
      assert.match(hostSkipMsgs[1].message, /6666666.*DSH vendor pin missing/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('treats line-2 "Reviewer: <handle> at <sha>" as authoritative for comments and reviews, ignoring hex/digit URLs', () => {
    const head = 'd6b1303000000000000000000000000000000000'
    const sessions = [{ id: 's1', title: 'dsh-gem-1', status: 'waiting', lastOutput: 'done' }]

    // 1. Signed comment with numeric review ID in URL (#pullrequestreview-6583142797) and prose naming another reviewer -> counts!
    const signedCommentRes = evaluatePrLoop(
      {
        prs: [
          {
            number: 75,
            title: 'session fix',
            headRefName: 'lane/L1-session',
            headRefOid: head,
            mergeable: 'MERGEABLE',
            lastCommitAt: '2027-01-01T00:20:00Z',
            files: ['packages/session/src/index.ts'],
            reviews: [],
            comments: [
              {
                author: { login: 'windingwind' },
                body: 'VERDICT: APPROVE\nReviewer: dsh-codex-review3 at d6b1303\n\nSee [existing approval](https://github.com/windingwind/conductable/pull/75#pullrequestreview-6583142797).',
                createdAt: '2027-01-01T00:30:00Z',
              },
            ],
            checks: ALL_GREEN_CHECKS,
          },
        ],
        sessions,
      },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(signedCommentRes.decisions.some((d) => d.action === 'ping-reviewer'), false)
    assert.equal(signedCommentRes.decisions.some((d) => d.action === 'ping-lane-merge' && d.target === 'dsh-gem-1'), true)

    // 2. Signed comment whose line-2 SHA is NOT the head (even if head appears later in prose) -> does NOT count!
    const wrongSignedCommentRes = evaluatePrLoop(
      {
        prs: [
          {
            number: 75,
            title: 'session fix',
            headRefName: 'lane/L1-session',
            headRefOid: head,
            mergeable: 'MERGEABLE',
            lastCommitAt: '2027-01-01T00:20:00Z',
            files: ['packages/session/src/index.ts'],
            reviews: [],
            comments: [
              {
                author: { login: 'windingwind' },
                body: 'VERDICT: APPROVE\nReviewer: dsh-codex-review3 at 1234567\n\nHead d6b1303 not reviewed.',
                createdAt: '2027-01-01T00:30:00Z',
              },
            ],
            checks: ALL_GREEN_CHECKS,
          },
        ],
        sessions,
      },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(wrongSignedCommentRes.decisions.some((d) => d.action === 'ping-lane-merge'), false)
    assert.equal(
      wrongSignedCommentRes.decisions.some((d) => d.action === 'ping-reviewer' && d.target === 'dsh-codex-review3'),
      true,
    )

    // 3. Same authoritative rule for PR reviews: wrong signed SHA does NOT count even if commit.oid matches head;
    //    matching signed SHA counts even with numeric URLs in body.
    const wrongSignedReviewRes = evaluatePrLoop(
      {
        prs: [
          {
            number: 75,
            title: 'session fix',
            headRefName: 'lane/L1-session',
            headRefOid: head,
            mergeable: 'MERGEABLE',
            lastCommitAt: '2027-01-01T00:20:00Z',
            files: ['packages/session/src/index.ts'],
            reviews: [
              {
                author: { login: 'windingwind' },
                state: 'COMMENTED',
                body: 'VERDICT: APPROVE\nReviewer: dsh-codex-review3 at 1234567\n',
                commit: { oid: head },
                submittedAt: '2027-01-01T00:30:00Z',
              },
            ],
            comments: [],
            checks: ALL_GREEN_CHECKS,
          },
        ],
        sessions,
      },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(wrongSignedReviewRes.decisions.some((d) => d.action === 'ping-lane-merge'), false)
    assert.equal(
      wrongSignedReviewRes.decisions.some((d) => d.action === 'ping-reviewer' && d.target === 'dsh-codex-review3'),
      true,
    )
  })

  it('auto-enqueues green+approved non-coordinator PRs, uses enqueue text (never gh pr merge), excludes coordinator-only PRs, and respects dry-run', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pr-loop-enqueue-'))
    const stateFile = join(tmp, 'state.json')
    const logFile = join(tmp, 'pr-loop.log')
    const offFile = join(tmp, 'OFF')
    const trainDir = join(tmp, 'merge-train')
    const head1 = 'a111111000000000000000000000000000000000'
    const head2 = 'b222222000000000000000000000000000000000'
    const prs = [
      {
        number: 88,
        title: 'lane PR',
        headRefName: 'lane/L10-docs',
        headRefOid: head1,
        mergeable: 'MERGEABLE',
        lastCommitAt: '2027-01-01T00:20:00Z',
        files: ['tools/pr-loop/index.mjs'],
        reviews: [
          {
            author: { login: 'windingwind' },
            state: 'COMMENTED',
            body: `VERDICT: APPROVE\nReviewer: dsh-codex-review4 at ${head1.slice(0, 7)}`,
            commit: { oid: head1 },
            submittedAt: '2027-01-01T00:30:00Z',
          },
        ],
        comments: [],
        checks: ALL_GREEN_CHECKS,
      },
      {
        number: 89,
        title: 'coordinator gate PR',
        headRefName: 'lane/L6-gates',
        headRefOid: head2,
        mergeable: 'MERGEABLE',
        lastCommitAt: '2027-01-01T00:20:00Z',
        files: ['tests/pending-gates.json'],
        reviews: [
          {
            author: { login: 'windingwind' },
            state: 'COMMENTED',
            body: `VERDICT: APPROVE\nReviewer: dsh-codex-review4 at ${head2.slice(0, 7)}`,
            commit: { oid: head2 },
            submittedAt: '2027-01-01T00:30:00Z',
          },
        ],
        comments: [],
        checks: ALL_GREEN_CHECKS,
      },
    ]
    const sessions = [
      { id: 's10', title: 'dsh-gem-10', status: 'waiting', lastOutput: '' },
      { id: 's6', title: 'dsh-gem-6', status: 'waiting', lastOutput: '' },
    ]
    const sent = []
    try {
      // 1. Dry run must not write queue file
      const dry = runPrLoop({
        dryRun: true,
        stateFile,
        logFile,
        offFile,
        trainDir,
        nowMs: T0,
        coordinatorSession: 'coord-session',
        ciHeld: false,
        fetchPrs: () => prs,
        fetchSessions: () => sessions,
        fetchBasePushCi: () => null,
        sendPing: (target, message) => sent.push({ target, message }),
      })
      assert.equal(dry.records.some((r) => r.action === 'enqueue-pr' && r.key === 'enqueue:integration/m2:pr#88:a111111' && r.status === 'dry-run'), true)
      assert.equal(dry.records.some((r) => r.key.includes('pr#89') && r.action === 'enqueue-pr'), false)
      assert.equal(existsSync(join(trainDir, 'queue', 'integration-m2', 'pr-88.json')), false)

      // 2. Live run writes queue/integration-m2/pr-88.json (never pr-89.json) and ping-lane-merge says `enqueue 88`, never `gh pr merge`
      const live1 = runPrLoop({
        dryRun: false,
        stateFile,
        logFile,
        offFile,
        trainDir,
        nowMs: T0,
        coordinatorSession: 'coord-session',
        ciHeld: false,
        fetchPrs: () => prs,
        fetchSessions: () => sessions,
        fetchBasePushCi: () => null,
        sendPing: (target, message) => sent.push({ target, message }),
      })
      assert.equal(live1.records.some((r) => r.action === 'enqueue-pr' && r.status === 'enqueued'), true)
      assert.equal(existsSync(join(trainDir, 'queue', 'integration-m2', 'pr-88.json')), true)
      assert.equal(existsSync(join(trainDir, 'queue', 'integration-m2', 'pr-89.json')), false)
      const qEntry = JSON.parse(readFileSync(join(trainDir, 'queue', 'integration-m2', 'pr-88.json'), 'utf8'))
      assert.equal(qEntry.kind, 'conductable-merge-train-entry/v1')
      assert.equal(qEntry.prNumber, 88)
      assert.equal(qEntry.baseBranch, 'integration/m2')
      assert.equal(qEntry.coordinator, false)
      assert.equal(qEntry.enqueuedAtMs, T0)

      const laneMsg = sent.find((s) => s.target === 'dsh-gem-10')?.message ?? ''
      assert.match(laneMsg, /enqueue 88/)
      assert.doesNotMatch(laneMsg, /gh pr merge/)

      // 3. After cooldown, re-running preserves original pr-88.json idempotently (already-queued)
      const live2 = runPrLoop({
        dryRun: false,
        stateFile,
        logFile,
        offFile,
        trainDir,
        nowMs: T0 + 31 * 60_000,
        coordinatorSession: 'coord-session',
        ciHeld: false,
        fetchPrs: () => prs,
        fetchSessions: () => sessions,
        fetchBasePushCi: () => null,
        sendPing: (target, message) => sent.push({ target, message }),
      })
      assert.equal(live2.records.some((r) => r.action === 'enqueue-pr' && r.status === 'already-queued'), true)
      const qEntry2 = JSON.parse(readFileSync(join(trainDir, 'queue', 'integration-m2', 'pr-88.json'), 'utf8'))
      assert.equal(qEntry2.enqueuedAtMs, T0)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('auto-enqueue excludes non-lane branches (chore/*) while still enqueueing busy recognized lanes (Major 2)', () => {
    const head1 = 'c333333000000000000000000000000000000000'
    const head2 = 'd444444000000000000000000000000000000000'
    const nonLanePr = {
      number: 95,
      title: 'chore scrub',
      headRefName: 'chore/public-scrub-m2',
      headRefOid: head1,
      mergeable: 'MERGEABLE',
      lastCommitAt: '2027-01-01T00:20:00Z',
      files: ['docs/example.md'],
      reviews: [
        {
          author: { login: 'windingwind' },
          state: 'COMMENTED',
          body: `VERDICT: APPROVE\nReviewer: dsh-codex-review4 at ${head1.slice(0, 7)}`,
          commit: { oid: head1 },
          submittedAt: '2027-01-01T00:30:00Z',
        },
      ],
      comments: [],
      checks: ALL_GREEN_CHECKS,
    }
    const busyLanePr = {
      number: 96,
      title: 'busy lane PR',
      headRefName: 'lane/L10-docs',
      headRefOid: head2,
      mergeable: 'MERGEABLE',
      lastCommitAt: '2027-01-01T00:20:00Z',
      files: ['docs/example.md'],
      reviews: [
        {
          author: { login: 'windingwind' },
          state: 'COMMENTED',
          body: `VERDICT: APPROVE\nReviewer: dsh-codex-review4 at ${head2.slice(0, 7)}`,
          commit: { oid: head2 },
          submittedAt: '2027-01-01T00:30:00Z',
        },
      ],
      comments: [],
      checks: ALL_GREEN_CHECKS,
    }
    const unknownLanePr = {
      number: 97,
      title: 'unknown lane number',
      headRefName: 'lane/L99-docs',
      headRefOid: head1,
      mergeable: 'MERGEABLE',
      lastCommitAt: '2027-01-01T00:20:00Z',
      files: ['tools/pr-loop/index.mjs'],
      reviews: [
        {
          author: { login: 'windingwind' },
          state: 'COMMENTED',
          body: `VERDICT: APPROVE\nReviewer: dsh-codex-review4 at ${head1.slice(0, 7)}`,
          commit: { oid: head1 },
          submittedAt: '2027-01-01T00:30:00Z',
        },
      ],
      comments: [],
      checks: ALL_GREEN_CHECKS,
    }
    const res = evaluatePrLoop(
      {
        prs: [nonLanePr, busyLanePr, unknownLanePr],
        sessions: [{ id: 's10', title: 'dsh-gem-10', status: 'working', lastOutput: '' }],
        ciHeld: false,
      },
      { lastSentAt: {} },
      T0,
    )
    assert.equal(res.decisions.some((d) => d.action === 'enqueue-pr' && d.prNumber === 95), false)
    assert.equal(res.decisions.some((d) => d.action === 'enqueue-pr' && d.prNumber === 97), false)
    assert.equal(res.decisions.some((d) => d.action === 'enqueue-pr' && d.prNumber === 96), true)
    assert.equal(res.decisions.some((d) => d.action === 'ping-lane-merge' && d.key.includes('pr#96')), false)
  })

  it('tracks recent integration pushes across rapid back-to-back pushes and retries unreadable annotations (Major 1)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pr-loop-rapid-pushes-'))
    const binDir = join(tmp, 'bin')
    const stateFile = join(tmp, 'state.json')
    const logFile = join(tmp, 'pr-loop.log')
    const offFile = join(tmp, 'OFF')
    const stageFile = join(tmp, 'stage.txt')
    mkdirSync(binDir, { recursive: true })

    const shaA = 'a'.repeat(40)
    const shaB = 'b'.repeat(40)
    const stubGh = join(binDir, 'gh')
    writeFileSync(
      stubGh,
      `#!/usr/bin/env node
import { readFileSync } from 'node:fs'
const args = process.argv.slice(2)
const stage = readFileSync(${JSON.stringify(stageFile)}, 'utf8').trim()
if (args[0] === 'run' && args[1] === 'list') {
  if (stage === '1-a-running') {
    process.stdout.write(JSON.stringify([{ databaseId: 101, headSha: ${JSON.stringify(shaA)}, status: 'in_progress', conclusion: null }]))
  } else if (stage === '2-b-running-a-done-api-err' || stage === '3-b-running-a-done-ok') {
    process.stdout.write(JSON.stringify([
      { databaseId: 102, headSha: ${JSON.stringify(shaB)}, status: 'in_progress', conclusion: null },
      { databaseId: 101, headSha: ${JSON.stringify(shaA)}, status: 'completed', conclusion: 'success' },
    ]))
  } else {
    process.stdout.write(JSON.stringify([
      { databaseId: 102, headSha: ${JSON.stringify(shaB)}, status: 'completed', conclusion: 'success' },
      { databaseId: 101, headSha: ${JSON.stringify(shaA)}, status: 'completed', conclusion: 'success' },
    ]))
  }
  process.exit(0)
}
if (args[0] === 'run' && args[1] === 'view') {
  const runId = args[2]
  const jobId = runId === '101' ? 501 : 502
  process.stdout.write(JSON.stringify({ jobs: [{ name: 'host', databaseId: jobId }] }))
  process.exit(0)
}
if (args[0] === 'api') {
  if (stage === '2-b-running-a-done-api-err' && args.some((a) => a.includes('/501/'))) {
    process.stderr.write('transient 502\\n')
    process.exit(1)
  }
  const msg = args.some((a) => a.includes('/501/')) ? 'DSH pin missing on A' : 'DSH pin missing on B'
  process.stdout.write(JSON.stringify([[{ title: 'host skipped', message: msg }]]))
  process.exit(0)
}
process.exit(1)
`,
    )
    chmodSync(stubGh, 0o755)

    const prevPath = process.env.PATH
    process.env.PATH = `${binDir}:${prevPath ?? ''}`
    const sent = []
    const runStage = (stage, nowMs) => {
      writeFileSync(stageFile, stage)
      return runPrLoop({
        dryRun: false,
        stateFile,
        logFile,
        offFile,
        nowMs,
        coordinatorSession: 'coord-session',
        ciHeld: false,
        fetchPrs: () => [],
        fetchSessions: () => [],
        sendPing: (target, message) => sent.push({ target, message }),
      })
    }
    try {
      // Stage 1: A in progress -> no skip ping
      runStage('1-a-running', T0)
      assert.equal(sent.filter((s) => s.message.includes('host was skipped')).length, 0)

      // Stage 2: B pushed (in progress), A completed, but annotation lookup for A fails transiently -> retried next cycle
      runStage('2-b-running-a-done-api-err', T0 + 60_000)
      assert.equal(sent.filter((s) => s.message.includes('host was skipped')).length, 0)

      // Stage 3: B still in progress, A annotation lookup succeeds -> A gets alerted even though B is latest!
      runStage('3-b-running-a-done-ok', T0 + 120_000)
      const skipAfter3 = sent.filter((s) => s.message.includes('host was skipped'))
      assert.equal(skipAfter3.length, 1)
      assert.match(skipAfter3[0].message, /DSH pin missing on A/)

      // Stage 4: B completes -> B gets alerted too, A is NOT duplicated
      runStage('4-both-done', T0 + 180_000)
      const skipAfter4 = sent.filter((s) => s.message.includes('host was skipped'))
      assert.equal(skipAfter4.length, 2)
      assert.match(skipAfter4[1].message, /DSH pin missing on B/)

      // Stage 5: Repeat -> neither A nor B re-alerted
      runStage('4-both-done', T0 + 3_600_000)
      assert.equal(sent.filter((s) => s.message.includes('host was skipped')).length, 2)
    } finally {
      process.env.PATH = prevPath
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('polls persisted unfinished run IDs even after >15 newer pushes push them out of the --limit 15 window (Major 1)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pr-loop-overflow-'))
    const binDir = join(tmp, 'bin')
    const stateFile = join(tmp, 'state.json')
    const logFile = join(tmp, 'pr-loop.log')
    const offFile = join(tmp, 'OFF')
    const stageFile = join(tmp, 'stage.txt')
    mkdirSync(binDir, { recursive: true })

    const shaA = '1'.repeat(40)
    const newerRuns = Array.from({ length: 16 }, (_, idx) => ({
      databaseId: 200 + (16 - idx),
      headSha: `${String(idx + 2).padStart(4, '0')}${'f'.repeat(36)}`,
      status: 'completed',
      conclusion: 'success',
    }))
    const stubGh = join(binDir, 'gh')
    writeFileSync(
      stubGh,
      `#!/usr/bin/env node
import { readFileSync } from 'node:fs'
const args = process.argv.slice(2)
const stage = readFileSync(${JSON.stringify(stageFile)}, 'utf8').trim()
const newer = ${JSON.stringify(newerRuns)}
if (args[0] === 'run' && args[1] === 'list') {
  const limitIdx = args.indexOf('--limit')
  const limit = limitIdx >= 0 ? Number(args[limitIdx + 1]) : 15
  if (stage === '1-a-running') {
    process.stdout.write(JSON.stringify([{ databaseId: 101, headSha: ${JSON.stringify(shaA)}, status: 'in_progress', conclusion: null }]))
  } else {
    // 16 newer clean pushes; A (id 101) is completely pushed off the 15-item list!
    process.stdout.write(JSON.stringify(newer.slice(0, limit)))
  }
  process.exit(0)
}
if (args[0] === 'run' && args[1] === 'view') {
  const runId = Number(args[2])
  if (runId === 101) {
    process.stdout.write(JSON.stringify({
      status: 'completed',
      conclusion: 'success',
      jobs: [{ name: 'host', databaseId: 9101 }],
    }))
  } else {
    process.stdout.write(JSON.stringify({
      status: 'completed',
      conclusion: 'success',
      jobs: [{ name: 'host', databaseId: 9000 + runId }],
    }))
  }
  process.exit(0)
}
if (args[0] === 'api') {
  if (args.some((a) => a.includes('/9101/'))) {
    process.stdout.write(JSON.stringify([
      [{ title: 'notice', message: 'page 1' }],
      [{ title: 'host skipped', message: 'DSH pin unreachable on overflowed A' }],
    ]))
  } else {
    process.stdout.write(JSON.stringify([[{ title: 'info', message: 'real host ran' }]]))
  }
  process.exit(0)
}
process.exit(1)
`,
    )
    chmodSync(stubGh, 0o755)

    const prevPath = process.env.PATH
    process.env.PATH = `${binDir}:${prevPath ?? ''}`
    const sent = []
    const runStage = (stage, nowMs) => {
      writeFileSync(stageFile, stage)
      return runPrLoop({
        dryRun: false,
        stateFile,
        logFile,
        offFile,
        nowMs,
        coordinatorSession: 'coord-session',
        ciHeld: false,
        fetchPrs: () => [],
        fetchSessions: () => [],
        sendPing: (target, message) => sent.push({ target, message }),
      })
    }
    try {
      // Poll 1: A is in progress -> persisted in pendingBaseHostSkipRuns
      runStage('1-a-running', T0)
      assert.equal(sent.filter((s) => s.message.includes('host was skipped')).length, 0)

      // Poll 2: A completed behind 16 newer clean pushes (pushed off --limit 15) -> STILL polled & alerted!
      runStage('2-overflowed', T0 + 60_000)
      const skipAlerts = sent.filter((s) => s.message.includes('host was skipped'))
      assert.equal(skipAlerts.length, 1)
      assert.match(skipAlerts[0].message, /DSH pin unreachable on overflowed A/)

      // Poll 3: Repeat -> A is already alerted, not duplicated
      runStage('2-overflowed', T0 + 120_000)
      assert.equal(sent.filter((s) => s.message.includes('host was skipped')).length, 1)
    } finally {
      process.env.PATH = prevPath
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('does not cache failed runs as clean so a rerun to SUCCESS with host-skipped warning still alerts once (Major)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pr-loop-rerun-skip-'))
    const binDir = join(tmp, 'bin')
    const stateFile = join(tmp, 'state.json')
    const logFile = join(tmp, 'pr-loop.log')
    const offFile = join(tmp, 'OFF')
    const stageFile = join(tmp, 'stage.txt')
    mkdirSync(binDir, { recursive: true })

    const sha401 = '4'.repeat(40)
    const stubGh = join(binDir, 'gh')
    writeFileSync(
      stubGh,
      `#!/usr/bin/env node
import { readFileSync } from 'node:fs'
const args = process.argv.slice(2)
const stage = readFileSync(${JSON.stringify(stageFile)}, 'utf8').trim()
if (args[0] === 'run' && args[1] === 'list') {
  const conclusion = stage === '1-failed' ? 'failure' : 'success'
  process.stdout.write(JSON.stringify([{ databaseId: 401, headSha: ${JSON.stringify(sha401)}, status: 'completed', conclusion }]))
  process.exit(0)
}
if (args[0] === 'run' && args[1] === 'view') {
  process.stdout.write(JSON.stringify({ jobs: [{ name: 'host', databaseId: 9401 }] }))
  process.exit(0)
}
if (args[0] === 'api') {
  process.stdout.write(JSON.stringify([
    [{ title: 'notice', message: 'page 1' }],
    [{ title: 'host skipped', message: 'DSH pin unavailable on rerun' }],
  ]))
  process.exit(0)
}
process.exit(1)
`,
    )
    chmodSync(stubGh, 0o755)

    const prevPath = process.env.PATH
    process.env.PATH = `${binDir}:${prevPath ?? ''}`
    const sent = []
    const runStage = (stage, nowMs) => {
      writeFileSync(stageFile, stage)
      return runPrLoop({
        dryRun: false,
        stateFile,
        logFile,
        offFile,
        nowMs,
        coordinatorSession: 'coord-session',
        ciHeld: false,
        fetchPrs: () => [],
        fetchSessions: () => [],
        sendPing: (target, message) => sent.push({ target, message }),
      })
    }
    try {
      // Poll 1: run 401 completed FAILURE -> must NOT be cached in checkedBaseHostSkipShas
      runStage('1-failed', T0)
      assert.equal(sent.filter((s) => s.message.includes('host was skipped')).length, 0)

      // Poll 2: run 401 reran to SUCCESS with page-2 host-skipped warning -> alerts once
      runStage('2-rerun-success', T0 + 60_000)
      const skipAlerts = sent.filter((s) => s.message.includes('host was skipped'))
      assert.equal(skipAlerts.length, 1)
      assert.match(skipAlerts[0].message, /DSH pin unavailable on rerun/)

      // Poll 3: unchanged -> not duplicated
      runStage('2-rerun-success', T0 + 120_000)
      assert.equal(sent.filter((s) => s.message.includes('host was skipped')).length, 1)
    } finally {
      process.env.PATH = prevPath
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('covers both integration/m2 and integration/w2 for idle, stall, and per-base auto-enqueue while refusing main (D310)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pr-loop-twobase-'))
    const stateFile = join(tmp, 'state.json')
    const logFile = join(tmp, 'pr-loop.log')
    const offFile = join(tmp, 'OFF')
    const trainDir = join(tmp, 'train')
    const T0 = Date.parse('2027-01-01T18:00:00Z')
    try {
      // Refuses main
      assert.throws(
        () =>
          runPrLoop({
            baseBranch: 'main',
            stateFile,
            logFile,
            offFile,
            trainDir,
            nowMs: T0,
            fetchPrsForBase: () => [],
            fetchSessions: () => [],
            fetchBasePushCiForBase: () => null,
            sendPing: () => {},
          }),
        /Unauthorized base branch/,
      )

      const m2Pr = {
        number: 120,
        headRefName: 'lane/L10-m2-fix',
        headRefOid: '120aaaa000000000000000000000000000000000',
        mergeable: 'MERGEABLE',
        files: ['tools/pr-loop/index.mjs'],
        commits: [{ oid: '120aaaa000000000000000000000000000000000', committedDate: '2027-01-01T17:50:00Z' }],
        checks: [
          { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2027-01-01T17:55:00Z' },
          { name: 'host', status: 'COMPLETED', conclusion: 'SKIPPED', completedAt: '2027-01-01T17:55:00Z' },
        ],
        comments: [],
        reviews: [
          {
            author: { login: 'dsh-codex-review4' },
            state: 'COMMENTED',
            body: 'VERDICT: APPROVE\nReviewer: dsh-codex-review4 at 120aaaa',
            commit: { oid: '120aaaa000000000000000000000000000000000' },
            submittedAt: '2027-01-01T17:56:00Z',
          },
        ],
      }
      const w2Pr = {
        number: 121,
        headRefName: 'lane/L8-w2-e2e',
        headRefOid: '121bbbb000000000000000000000000000000000',
        mergeable: 'MERGEABLE',
        files: ['tests/e2e/w2.test.ts'],
        commits: [{ oid: '121bbbb000000000000000000000000000000000', committedDate: '2027-01-01T17:50:00Z' }],
        checks: [
          { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2027-01-01T17:55:00Z' },
          { name: 'host', status: 'COMPLETED', conclusion: 'SKIPPED', completedAt: '2027-01-01T17:55:00Z' },
        ],
        comments: [],
        reviews: [
          {
            author: { login: 'dsh-codex-review4' },
            state: 'COMMENTED',
            body: 'VERDICT: APPROVE\nReviewer: dsh-codex-review4 at 121bbbb',
            commit: { oid: '121bbbb000000000000000000000000000000000' },
            submittedAt: '2027-01-01T17:56:00Z',
          },
        ],
      }
      // dsh-gem-8 has an open PR on integration/w2 ONLY -> MUST NOT be marked idle!
      // dsh-gem-9 has NO open PR on either base -> MUST be marked idle!
      const sessions = [
        { title: 'dsh-gem-8', status: 'waiting', lastOutput: 'waiting on PR #121' },
        { title: 'dsh-gem-9', status: 'waiting', lastOutput: 'done with previous task' },
        { title: 'dsh-gem-10', status: 'running', lastOutput: 'working' },
      ]

      const sent = []
      const runAt = (nowMs, w2Sha = 'w2base0000000000000000000000000000000000') =>
        runPrLoop({
          dryRun: false,
          baseBranches: ['integration/m2', 'integration/w2'],
          stateFile,
          logFile,
          offFile,
          trainDir,
          nowMs,
          coordinatorSession: 'coord-session',
          ciHeld: false,
          fetchPrsForBase: (base) => (base === 'integration/m2' ? [m2Pr] : [w2Pr]),
          fetchSessions: () => sessions,
          fetchBasePushCiForBase: (base) =>
            base === 'integration/m2'
              ? { headSha: 'm2base0000000000000000000000000000000000', status: 'completed', conclusion: 'SUCCESS' }
              : { headSha: w2Sha, status: 'completed', conclusion: 'SUCCESS' },
          sendPing: (target, message) => sent.push({ target, message }),
        })

      // Tick 1 at T0: auto-enqueues #120 into integration-m2 and #121 into integration-w2; only dsh-gem-9 is idle
      const r1 = runAt(T0)
      assert.equal(existsSync(join(trainDir, 'queue', 'integration-m2', 'pr-120.json')), true)
      assert.equal(existsSync(join(trainDir, 'queue', 'integration-w2', 'pr-121.json')), true)
      assert.equal(sent.some((s) => s.message.includes('dsh-gem-8 is idle')), false)
      assert.equal(sent.some((s) => s.message.includes('dsh-gem-9 is idle (no open PR to integration/m2 or integration/w2)')), true)
      assert.equal(r1.prCount, 2)

      // Tick 2 at T0 + 46 min: both bases stalled -> stall-base fires for BOTH integration/m2 and integration/w2
      // Also advance w2Sha on tick 3 and verify NO M2 audit-refresh reminder is emitted for integration/w2
      sent.length = 0
      runAt(T0 + 46 * 60_000)
      assert.equal(sent.some((s) => s.target === 'coord-session' && s.message.includes('Stall: integration/m2')), true)
      assert.equal(sent.some((s) => s.target === 'coord-session' && s.message.includes('Stall: integration/w2')), true)

      sent.length = 0
      runAt(T0 + 47 * 60_000, 'w2base1111111111111111111111111111111111')
      assert.equal(sent.some((s) => s.message.includes('tools/audit-matrix')), false)

      // Retargeting an unchanged head from integration/m2 -> integration/w2 1 min later must NOT be deduped
      // by the integration/m2 enqueue cooldown (Codex4 Major 2)
      const retargetPr = {
        ...w2Pr,
        number: 122,
        headRefName: 'lane/L8-retarget',
        headRefOid: '122cccc000000000000000000000000000000000',
        commits: [{ oid: '122cccc000000000000000000000000000000000', committedDate: '2027-01-01T17:50:00Z' }],
        reviews: [
          {
            author: { login: 'dsh-codex-review4' },
            state: 'COMMENTED',
            body: 'VERDICT: APPROVE\nReviewer: dsh-codex-review4 at 122cccc',
            commit: { oid: '122cccc000000000000000000000000000000000' },
            submittedAt: '2027-01-01T17:56:00Z',
          },
        ],
      }
      runPrLoop({
        dryRun: false,
        baseBranch: 'integration/m2',
        stateFile,
        logFile,
        offFile,
        trainDir,
        nowMs: T0 + 50 * 60_000,
        coordinatorSession: 'coord-session',
        ciHeld: false,
        fetchPrs: () => [retargetPr],
        fetchSessions: () => [],
        fetchBasePushCi: () => null,
        sendPing: () => {},
      })
      assert.equal(existsSync(join(trainDir, 'queue', 'integration-m2', 'pr-122.json')), true)
      const retargetRes = runPrLoop({
        dryRun: false,
        baseBranch: 'integration/w2',
        stateFile,
        logFile,
        offFile,
        trainDir,
        nowMs: T0 + 51 * 60_000,
        coordinatorSession: 'coord-session',
        ciHeld: false,
        fetchPrs: () => [retargetPr],
        fetchSessions: () => [],
        fetchBasePushCi: () => null,
        sendPing: () => {},
      })
      assert.equal(retargetRes.records.some((r) => r.action === 'enqueue-pr' && r.status === 'enqueued'), true)
      assert.equal(existsSync(join(trainDir, 'queue', 'integration-w2', 'pr-122.json')), true)

      // Legacy flat M2 entry (queue/pr-3.json) with coordinator=true must NOT be shadowed by enqueuePrForTrain (Codex3 Minor)
      mkdirSync(join(trainDir, 'queue'), { recursive: true })
      const legacyEntry = {
        kind: 'conductable-merge-train-entry/v1',
        prNumber: 3,
        coordinator: true,
        confirmNeedsResolved: true,
        enqueuedAt: new Date(1).toISOString(),
        enqueuedAtMs: 1,
        enqueuedSeq: 1,
      }
      writeFileSync(join(trainDir, 'queue', 'pr-3.json'), `${JSON.stringify(legacyEntry, null, 2)}\n`)
      const legacyRes = enqueuePrForTrain({ prNumber: 3, baseBranch: 'integration/m2', trainDir, nowMs: 9000 })
      assert.equal(legacyRes.status, 'already-queued')
      assert.equal(existsSync(join(trainDir, 'queue', 'integration-m2', 'pr-3.json')), false)
      const preserved = JSON.parse(readFileSync(join(trainDir, 'queue', 'pr-3.json'), 'utf8'))
      assert.equal(preserved.coordinator, true)
      assert.equal(preserved.confirmNeedsResolved, true)
      assert.equal(preserved.enqueuedAtMs, 1)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('applies coordinator reviewer-overrides.txt in pr-loop, rejects malformed/unknown/dropping entries, and logs applied overrides', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pr-loop-rev-ov-'))
    const stateFile = join(tmp, 'state.json')
    const logFile = join(tmp, 'pr-loop.log')
    const offFile = join(tmp, 'OFF')
    const trainDir = join(tmp, 'train')
    mkdirSync(trainDir, { recursive: true })
    const overridesFile = join(trainDir, 'reviewer-overrides.txt')
    const T0 = Date.parse('2027-01-01T19:00:00Z')
    try {
      writeFileSync(
        overridesFile,
        [
          '# load-balancing override for #130 and #135',
          '130 replace=dsh-codex-review3 with=dsh-codex-review4',
          '135 replace=dsh-codex-review3 with=dsh-codex-review2',
          'not-valid',
          '131 replace=dsh-codex-review3 with=fake-bot',
        ].join('\n'),
      )

      const parsed = readReviewerOverrides(overridesFile)
      assert.equal(parsed.warnings.length, 2)
      assert.equal(parsed.overrides.has(130), true)
      assert.equal(parsed.overrides.has(135), true)
      assert.equal(parsed.overrides.has(131), false)

      // Substitution-only guard
      const dropAttempt = applyReviewerOverrides(
        130,
        ['dsh-codex-review3', 'dsh-codex-review4'],
        parsed.overrides,
      )
      assert.deepEqual(dropAttempt.reviewers, ['dsh-codex-review3', 'dsh-codex-review4'])
      assert.equal(dropAttempt.applied.length, 0)
      assert.equal(dropAttempt.warnings.length, 1)

      // PR #130 touches examples/ (normally Codex3); with override it pings Codex4 and logs reviewer-override
      const pr130 = {
        number: 130,
        headRefName: 'lane/L10-w2-examples',
        headRefOid: '130aaaa000000000000000000000000000000000',
        mergeable: 'MERGEABLE',
        files: ['examples/provider/src/index.ts'],
        commits: [{ oid: '130aaaa000000000000000000000000000000000', committedDate: '2027-01-01T18:55:00Z' }],
        checks: [
          { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2027-01-01T18:56:00Z' },
          { name: 'host', status: 'COMPLETED', conclusion: 'SKIPPED', completedAt: '2027-01-01T18:56:00Z' },
        ],
        comments: [],
        reviews: [],
      }

      const sent = []
      const res = runPrLoop({
        dryRun: false,
        baseBranch: 'integration/w2',
        stateFile,
        logFile,
        offFile,
        trainDir,
        nowMs: T0,
        coordinatorSession: 'coord-session',
        ciHeld: false,
        fetchPrs: () => [pr130],
        fetchSessions: () => [],
        fetchBasePushCi: () => null,
        sendPing: (target, message) => sent.push({ target, message }),
      })

      assert.equal(sent.some((s) => s.target === 'dsh-codex-review4'), true)
      assert.equal(sent.some((s) => s.target === 'dsh-codex-review3'), false)
      assert.equal(
        res.records.some(
          (r) =>
            r.action === 'reviewer-override' &&
            r.status === 'applied' &&
            r.reason.includes('dsh-codex-review3 -> dsh-codex-review4'),
        ),
        true,
      )
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
