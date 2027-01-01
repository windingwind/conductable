/**
 * Unit tests for `tools/ic-dryrun` using Node's built-in test runner (zero external deps).
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  extractFilesFromOutput,
  laneFromBranch,
  orderPrsForIntegration,
  ownerForFile,
  parseVitestFailures,
  renderDryRunReport,
  runIcDryRun,
  sessionForLane,
} from './index.mjs'

describe('orderPrsForIntegration', () => {
  it('orders direct integration/m2 PRs by ascending PR number and places stacked PRs after their base', () => {
    const prs = [
      { number: 30, title: 'L5 org', headRefName: 'lane/L5-org', baseRefName: 'integration/m2' },
      { number: 20, title: 'L2 stacked', headRefName: 'lane/L2-part2', baseRefName: 'lane/L2-part1' },
      { number: 25, title: 'L2 base', headRefName: 'lane/L2-part1', baseRefName: 'integration/m2' },
      { number: 35, title: 'L2 level-3', headRefName: 'lane/L2-part3', baseRefName: 'lane/L2-part2' },
      { number: 12, title: 'unrelated main PR', headRefName: 'chore/main-only', baseRefName: 'main' },
      { number: 15, title: 'L1 session', headRefName: 'lane/L1-session', baseRefName: 'integration/m2' },
    ]

    const { ordered, excluded, cycles } = orderPrsForIntegration(prs, 'integration/m2')
    // 15 (base) -> 25 (base) -> 20 (stacked on 25, smallest ready PR#) -> 30 (base) -> 35 (stacked on 20)
    assert.deepEqual(ordered.map(p => p.number), [15, 25, 20, 30, 35])
    assert.deepEqual(excluded.map(p => p.number), [12])
    assert.deepEqual(cycles, [])
  })

  it('detects cyclic base chains without hanging', () => {
    const prs = [
      { number: 10, title: 'a', headRefName: 'lane/L1-a', baseRefName: 'integration/m2' },
      { number: 11, title: 'b', headRefName: 'lane/L1-b', baseRefName: 'lane/L1-c' },
      { number: 12, title: 'c', headRefName: 'lane/L1-c', baseRefName: 'lane/L1-b' },
    ]
    const { ordered, excluded, cycles } = orderPrsForIntegration(prs, 'integration/m2')
    assert.deepEqual(ordered.map(p => p.number), [10])
    assert.deepEqual(excluded.map(p => p.number), [11, 12])
    assert.deepEqual(cycles, [])
  })
})

describe('ownership mapping', () => {
  it('extracts owning lane from branch prefix and maps to agent-deck session', () => {
    assert.equal(laneFromBranch('lane/L1-api-session'), 'L1')
    assert.equal(laneFromBranch('origin/lane/L5-org-messaging'), 'L5')
    assert.equal(laneFromBranch('lane/L10-delivery'), 'L10')
    assert.equal(laneFromBranch('chore/ci-suite-split'), 'coordinator')

    assert.equal(sessionForLane('L2'), 'dsh-gem-2')
    assert.equal(sessionForLane('L10'), 'dsh-gem-10')
    assert.equal(sessionForLane('coordinator'), null)
  })

  it('maps workspace file paths to owning lanes and falls back to touching PR branch', () => {
    assert.equal(ownerForFile('packages/session/src/public/service.ts'), 'L1')
    assert.equal(ownerForFile('tests/contracts/session.contract.test.ts'), 'L1')
    assert.equal(ownerForFile('packages/provider-codex/src/index.ts'), 'L2')
    assert.equal(ownerForFile('packages/provider-claude/src/index.ts'), 'L3')
    assert.equal(ownerForFile('packages/provider-dsh/src/index.ts'), 'L4')
    assert.equal(ownerForFile('packages/organization/src/index.ts'), 'L5')
    assert.equal(ownerForFile('packages/messaging/src/index.ts'), 'L5')
    assert.equal(ownerForFile('packages/agent-tools/src/index.ts'), 'L5')
    assert.equal(ownerForFile('tests/security/org-messaging-security.test.ts'), 'L5')
    assert.equal(ownerForFile('packages/api-v1/src/index.ts'), 'L6')
    assert.equal(ownerForFile('tests/architecture/boundaries.test.ts'), 'L6')
    assert.equal(ownerForFile('tools/ic-dryrun/index.mjs'), 'L6')
    assert.equal(ownerForFile('tests/e2e/authz-flow.test.ts'), 'L7')
    assert.equal(ownerForFile('tests/e2e/runtime-recovery.test.ts'), 'L8')
    assert.equal(ownerForFile('docs/delivery/M2-audit-response.md'), 'L10')
    assert.equal(ownerForFile('tests/suites.json'), 'coordinator')
    assert.equal(ownerForFile('.github/workflows/ci.yml'), 'coordinator')

    const touches = new Map([['tests/e2e/custom-scenario.test.ts', ['lane/L8-e2e-runtime']]])
    assert.equal(ownerForFile('tests/e2e/custom-scenario.test.ts', touches), 'L8')
    assert.equal(ownerForFile('README.md', touches), 'coordinator')
  })
})

describe('output parsing and deterministic markdown rendering', () => {
  it('parses Vitest JSON reports and compiler/lint file paths', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ic-dryrun-parse-'))
    try {
      const reportPath = join(dir, 'vitest.json')
      writeFileSync(reportPath, JSON.stringify({
        testResults: [
          {
            name: join(dir, 'packages/provider-codex/src/index.test.ts'),
            status: 'failed',
            assertionResults: [
              { status: 'passed', fullName: 'ok test' },
              { status: 'failed', fullName: 'codex > fails on timeout' },
            ],
          },
        ],
      }))
      const failures = parseVitestFailures(reportPath, dir)
      assert.deepEqual(failures, [
        { file: 'packages/provider-codex/src/index.test.ts', testName: 'codex > fails on timeout' },
      ])

      const files = extractFilesFromOutput(
        'packages/provider-codex/src/index.ts(11,3): error TS2305\n  ╭─[packages/session/src/index.ts:4:1]\n',
      )
      assert.deepEqual(files, [
        'packages/provider-codex/src/index.ts',
        'packages/session/src/index.ts',
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('renders byte-identical markdown across repeated calls', () => {
    const data = {
      baseRef: 'origin/integration/m2',
      baseSha: '1234567890abcdef',
      combinedHead: 'fedcba0987654321',
      merges: [
        {
          number: 25,
          headRefName: 'lane/L5-org-messaging',
          baseRefName: 'integration/m2',
          headSha: 'aaaaaaa1111111',
          ownerLane: 'L5',
          status: /** @type {const} */ ('merged'),
          conflictFiles: [],
          conflictPairs: [],
        },
        {
          number: 26,
          headRefName: 'lane/L3-provider-claude',
          baseRefName: 'integration/m2',
          headSha: 'bbbbbbb2222222',
          ownerLane: 'L3',
          status: /** @type {const} */ ('conflict'),
          conflictFiles: ['packages/shared.ts'],
          conflictPairs: ['lane/L3-provider-claude <-> lane/L5-org-messaging'],
        },
      ],
      suites: [
        { id: 'lint', status: /** @type {const} */ ('PASS'), exitCode: 0, failures: [] },
        {
          id: 'test:unit',
          status: /** @type {const} */ ('FAIL'),
          exitCode: 1,
          failures: [
            { file: 'packages/provider-codex/src/index.test.ts', testName: 'codex > timeout', ownerLane: 'L2' },
          ],
        },
      ],
    }

    const md1 = renderDryRunReport(data)
    const md2 = renderDryRunReport(data)
    assert.equal(md1, md2)
    assert.match(md1, /`fedcba0987654321`/)
    assert.match(md1, /lane\/L3-provider-claude <-> lane\/L5-org-messaging/)
    assert.match(md1, /codex > timeout/)
    assert.match(md1, /### L2/)
    assert.match(md1, /### L3/)
  })
})

describe('runIcDryRun end-to-end throwaway worktree', () => {
  it('merges clean + stacked branches, records conflict file + branch pair, writes report, and cleans up worktree', () => {
    const repo = mkdtempSync(join(tmpdir(), 'ic-dryrun-git-'))
    const git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@local', ...args], { cwd: repo, encoding: 'utf8' })

    try {
      git('init', '-b', 'integration/m2')
      writeFileSync(join(repo, 'shared.txt'), 'base\n')
      git('add', 'shared.txt')
      git('commit', '-m', 'base')

      // Branch 1: lane/L1-clean modifies shared.txt
      git('checkout', '-b', 'lane/L1-clean', 'integration/m2')
      writeFileSync(join(repo, 'shared.txt'), 'from-L1\n')
      git('add', 'shared.txt')
      git('commit', '-m', 'L1 edit')

      // Branch 2: lane/L1-stacked stacked on lane/L1-clean
      git('checkout', '-b', 'lane/L1-stacked', 'lane/L1-clean')
      writeFileSync(join(repo, 'stacked.txt'), 'stacked\n')
      git('add', 'stacked.txt')
      git('commit', '-m', 'L1 stacked edit')

      // Branch 3: lane/L2-conflict conflicts with lane/L1-clean on shared.txt
      git('checkout', '-b', 'lane/L2-conflict', 'integration/m2')
      writeFileSync(join(repo, 'shared.txt'), 'from-L2\n')
      git('add', 'shared.txt')
      git('commit', '-m', 'L2 conflicting edit')

      git('checkout', 'integration/m2')

      const result = runIcDryRun({
        repoRoot: repo,
        baseRef: 'integration/m2',
        outputPath: 'docs/delivery/ic-dryrun.md',
        skipFetch: true,
        skipInstall: true,
        prs: [
          { number: 10, title: 'L1 stacked', headRefName: 'lane/L1-stacked', baseRefName: 'lane/L1-clean' },
          { number: 11, title: 'L1 clean', headRefName: 'lane/L1-clean', baseRefName: 'integration/m2' },
          { number: 12, title: 'L2 conflict', headRefName: 'lane/L2-conflict', baseRefName: 'integration/m2' },
        ],
        checks: [
          { id: 'synthetic-pass', command: [process.execPath, '-e', 'process.exit(0)'], vitestSuite: null },
          {
            id: 'synthetic-fail',
            command: [process.execPath, '-e', 'console.error("packages/provider-codex/src/index.ts(1,1): error"); process.exit(1)'],
            vitestSuite: null,
          },
        ],
      })

      // Order: 11 (base) -> 10 (stacked on 11) -> 12 (conflicts with 11)
      assert.deepEqual(result.merges.map(m => [m.number, m.status]), [
        [11, 'merged'],
        [10, 'merged'],
        [12, 'conflict'],
      ])
      assert.deepEqual(result.merges[2]?.conflictFiles, ['shared.txt'])
      assert.deepEqual(result.merges[2]?.conflictPairs, ['lane/L2-conflict <-> lane/L1-clean'])
      assert.equal(result.suites[0]?.status, 'PASS')
      assert.equal(result.suites[1]?.status, 'FAIL')
      assert.equal(result.suites[1]?.failures[0]?.ownerLane, 'L2')

      // Report written
      assert.equal(existsSync(join(repo, 'docs/delivery/ic-dryrun.md')), true)
      const content = readFileSync(join(repo, 'docs/delivery/ic-dryrun.md'), 'utf8')
      assert.match(content, /lane\/L2-conflict <-> lane\/L1-clean/)

      // Throwaway worktree cleaned up
      const tmpEntries = existsSync(join(repo, 'artifacts/tmp')) ? readdirSync(join(repo, 'artifacts/tmp')) : []
      assert.deepEqual(tmpEntries.filter(e => e.startsWith('ic-dryrun-')), [])
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})
