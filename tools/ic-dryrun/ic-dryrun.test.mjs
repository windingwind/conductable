/**
 * Unit tests for `tools/ic-dryrun` using Node's built-in test runner (zero external deps).
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import {
  DIRECTIVE_10_JOINT_GATES,
  evaluateJointGates,
  extractFilesFromOutput,
  laneFromBranch,
  orderPrsForIntegration,
  ownerForFile,
  parseVitestFailures,
  parseVitestFileStats,
  renderDryRunReport,
  runIcDryRun,
} from './index.mjs'

const gitIn = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@local', ...args], { cwd, encoding: 'utf8' })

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
  it('extracts owning lane from branch prefix', () => {
    assert.equal(laneFromBranch('lane/L1-api-session'), 'L1')
    assert.equal(laneFromBranch('origin/lane/L5-org-messaging'), 'L5')
    assert.equal(laneFromBranch('lane/L10-delivery'), 'L10')
    assert.equal(laneFromBranch('chore/ci-suite-split'), 'coordinator')
  })

  it('maps workspace file paths to owning lanes and falls back to touching PR branch', () => {
    assert.equal(ownerForFile('packages/session/src/public/service.ts'), 'L1')
    assert.equal(ownerForFile('tests/contracts/session.contract.test.ts'), 'L1')
    assert.equal(ownerForFile('packages/provider-codex/src/index.ts'), 'L2')
    assert.equal(ownerForFile('packages/provider-claude/src/index.ts'), 'L3')
    assert.equal(ownerForFile('packages/provider-dsh/src/index.ts'), 'L4')
    assert.equal(ownerForFile('tests/host/recovery/rec-01-restart-order.test.ts'), 'L9')
    assert.equal(ownerForFile('tests/host/dsh/p0-c-native.test.ts'), 'L4')
    assert.equal(ownerForFile('packages/organization/src/index.ts'), 'L5')
    assert.equal(ownerForFile('packages/messaging/src/index.ts'), 'L5')
    assert.equal(ownerForFile('packages/agent-tools/src/index.ts'), 'L5')
    assert.equal(ownerForFile('tests/security/org-messaging-security.test.ts'), 'L5')
    assert.equal(ownerForFile('packages/api-v1/src/index.ts'), 'L6')
    assert.equal(ownerForFile('tests/architecture/boundaries.test.ts'), 'L6')
    assert.equal(ownerForFile('tools/ic-dryrun/index.mjs'), 'L6')
    assert.equal(ownerForFile('tests/e2e/authz-flow.test.ts'), 'L7')
    assert.equal(ownerForFile('tests/e2e/runtime-recovery.test.ts'), 'L8')
    assert.equal(ownerForFile('docs/delivery/evidence-index.md'), 'L10')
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

  it('fetches refs/pull/<n>/head directly, verifies headRefOid, and rejects mismatched SHAs (Major 1)', () => {
    const bare = mkdtempSync(join(tmpdir(), 'ic-dryrun-origin-'))
    const repo = mkdtempSync(join(tmpdir(), 'ic-dryrun-clone-'))

    try {
      gitIn(bare, 'init', '--bare', '-b', 'integration/m2')
      gitIn(repo, 'init', '-b', 'integration/m2')
      gitIn(repo, 'remote', 'add', 'origin', bare)
      writeFileSync(join(repo, 'base.txt'), 'base\n')
      gitIn(repo, 'add', 'base.txt')
      gitIn(repo, 'commit', '-m', 'base')
      gitIn(repo, 'push', '-u', 'origin', 'integration/m2')

      // Commit A: actual PR #1 head at refs/pull/1/head
      gitIn(repo, 'checkout', '-b', 'lane/L1-pr1', 'integration/m2')
      writeFileSync(join(repo, 'pr1.txt'), 'from-pr-ref\n')
      gitIn(repo, 'add', 'pr1.txt')
      gitIn(repo, 'commit', '-m', 'pr1 actual head')
      const prSha = gitIn(repo, 'rev-parse', 'HEAD').trim()
      gitIn(repo, 'push', 'origin', `${prSha}:refs/pull/1/head`)

      // Commit B: different commit pushed to refs/heads/lane/L1-pr1
      writeFileSync(join(repo, 'pr1.txt'), 'from-diverged-branch\n')
      gitIn(repo, 'add', 'pr1.txt')
      gitIn(repo, 'commit', '-m', 'diverged branch commit')
      const divergedSha = gitIn(repo, 'rev-parse', 'HEAD').trim()
      gitIn(repo, 'push', 'origin', 'lane/L1-pr1')
      gitIn(repo, 'checkout', 'integration/m2')

      // 1) Matching headRefOid merges refs/pull/1/head (prSha), not divergedSha
      const ok = runIcDryRun({
        repoRoot: repo,
        baseRef: 'origin/integration/m2',
        outputPath: 'docs/delivery/ic-dryrun.md',
        skipInstall: true,
        prs: [{ number: 1, title: 'pr1', headRefName: 'lane/L1-pr1', baseRefName: 'integration/m2', headRefOid: prSha }],
        checks: [],
      })
      assert.equal(ok.merges[0]?.status, 'merged')
      assert.equal(ok.merges[0]?.headSha, prSha)
      assert.notEqual(ok.merges[0]?.headSha, divergedSha)

      // 2) Mismatched headRefOid records fetch-error
      const mismatch = runIcDryRun({
        repoRoot: repo,
        baseRef: 'origin/integration/m2',
        outputPath: 'docs/delivery/ic-dryrun.md',
        skipInstall: true,
        prs: [{ number: 1, title: 'pr1', headRefName: 'lane/L1-pr1', baseRefName: 'integration/m2', headRefOid: divergedSha }],
        checks: [],
      })
      assert.equal(mismatch.merges[0]?.status, 'fetch-error')
      assert.match(mismatch.merges[0]?.detail ?? '', /!= listed headRefOid/)
    } finally {
      rmSync(bare, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('writes merge evidence and marks dependent checks NOT_RUN when install fails (Major 2)', () => {
    const repo = mkdtempSync(join(tmpdir(), 'ic-dryrun-install-'))
    const git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@local', ...args], { cwd: repo, encoding: 'utf8' })

    try {
      git('init', '-b', 'integration/m2')
      writeFileSync(join(repo, 'f.txt'), 'base\n')
      git('add', 'f.txt')
      git('commit', '-m', 'base')

      git('checkout', '-b', 'lane/L1-a', 'integration/m2')
      writeFileSync(join(repo, 'f.txt'), 'a\n')
      git('add', 'f.txt')
      git('commit', '-m', 'a')

      git('checkout', '-b', 'lane/L2-b', 'integration/m2')
      writeFileSync(join(repo, 'f.txt'), 'b\n')
      git('add', 'f.txt')
      git('commit', '-m', 'b')
      git('checkout', 'integration/m2')

      const result = runIcDryRun({
        repoRoot: repo,
        baseRef: 'integration/m2',
        outputPath: 'docs/delivery/fresh.md',
        skipFetch: true,
        installCommand: [process.execPath, '-e', 'console.error("simulated install failure"); process.exit(17)'],
        prs: [
          { number: 1, title: 'a', headRefName: 'lane/L1-a', baseRefName: 'integration/m2' },
          { number: 2, title: 'b', headRefName: 'lane/L2-b', baseRefName: 'integration/m2' },
        ],
        checks: [
          { id: 'lint', command: [process.execPath, '-e', 'process.exit(0)'], vitestSuite: null },
        ],
      })

      assert.ok(result.installError)
      assert.equal(result.merges[1]?.status, 'conflict')
      assert.equal(result.suites[0]?.id, 'install')
      assert.equal(result.suites[0]?.status, 'FAIL')
      assert.equal(result.suites[0]?.exitCode, 17)
      assert.equal(result.suites[1]?.id, 'lint')
      assert.equal(result.suites[1]?.status, 'NOT_RUN')
      assert.equal(existsSync(join(repo, 'docs/delivery/fresh.md')), true)
      const md = readFileSync(join(repo, 'docs/delivery/fresh.md'), 'utf8')
      assert.match(md, /lane\/L2-b <-> lane\/L1-a/)
      assert.match(md, /\| `lint` \| `NOT_RUN` \|/)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('filters out non-conflicting prior editors of the same file using git merge-tree (Major 3)', () => {
    const repo = mkdtempSync(join(tmpdir(), 'ic-dryrun-pairs-'))
    const git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@local', ...args], { cwd: repo, encoding: 'utf8' })

    try {
      git('init', '-b', 'integration/m2')
      const baseLines = Array.from({ length: 30 }, (_, i) => `line-${i + 1}`)
      writeFileSync(join(repo, 'multi.txt'), `${baseLines.join('\n')}\n`)
      git('add', 'multi.txt')
      git('commit', '-m', 'base')

      // #5 replaces line 1
      git('checkout', '-b', 'lane/L1-p5', 'integration/m2')
      const p5 = [...baseLines]
      p5[0] = 'line-1-from-p5'
      writeFileSync(join(repo, 'multi.txt'), `${p5.join('\n')}\n`)
      git('add', 'multi.txt')
      git('commit', '-m', 'p5 line 1')

      // #6 replaces line 30 (disjoint from #5 and #7)
      git('checkout', '-b', 'lane/L2-p6', 'integration/m2')
      const p6 = [...baseLines]
      p6[29] = 'line-30-from-p6'
      writeFileSync(join(repo, 'multi.txt'), `${p6.join('\n')}\n`)
      git('add', 'multi.txt')
      git('commit', '-m', 'p6 line 30')

      // #7 replaces line 1 (conflicts with #5, NOT with #6)
      git('checkout', '-b', 'lane/L3-p7', 'integration/m2')
      const p7 = [...baseLines]
      p7[0] = 'line-1-from-p7'
      writeFileSync(join(repo, 'multi.txt'), `${p7.join('\n')}\n`)
      git('add', 'multi.txt')
      git('commit', '-m', 'p7 line 1')

      git('checkout', 'integration/m2')

      const result = runIcDryRun({
        repoRoot: repo,
        baseRef: 'integration/m2',
        outputPath: 'docs/delivery/ic-dryrun.md',
        skipFetch: true,
        skipInstall: true,
        prs: [
          { number: 5, title: 'p5', headRefName: 'lane/L1-p5', baseRefName: 'integration/m2' },
          { number: 6, title: 'p6', headRefName: 'lane/L2-p6', baseRefName: 'integration/m2' },
          { number: 7, title: 'p7', headRefName: 'lane/L3-p7', baseRefName: 'integration/m2' },
        ],
        checks: [],
      })

      assert.equal(result.merges[0]?.status, 'merged')
      assert.equal(result.merges[1]?.status, 'merged')
      assert.equal(result.merges[2]?.status, 'conflict')
      assert.deepEqual(result.merges[2]?.conflictFiles, ['multi.txt'])
      assert.deepEqual(result.merges[2]?.conflictPairs, ['lane/L3-p7 <-> lane/L1-p5'])
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})

describe('directive §10 joint gate evaluation (--gates)', () => {
  it('defines all 8 directive §10 joint gates (JG-01..JG-08)', () => {
    assert.deepEqual(
      DIRECTIVE_10_JOINT_GATES.map(g => g.id),
      ['JG-01', 'JG-02', 'JG-03', 'JG-04', 'JG-05', 'JG-06', 'JG-07', 'JG-08'],
    )
    for (const gate of DIRECTIVE_10_JOINT_GATES) {
      assert.ok(gate.tests.length > 0, `${gate.id} must map to at least one test`)
    }
  })

  it('reports PASS, FAIL, NOT_VERIFIED, and MISSING accurately', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ic-dryrun-gates-'))
    try {
      const touch = rel => {
        const full = join(dir, rel)
        mkdirSync(dirname(full), { recursive: true })
        writeFileSync(full, '// fixture\n')
      }
      touch('tests/e2e/pass.test.ts')
      touch('tests/e2e/fail.test.ts')
      touch('tests/host/not-run.test.ts')
      touch('tests/e2e/skipped.test.ts')

      const reportPath = join(dir, 'vitest-e2e.json')
      writeFileSync(reportPath, JSON.stringify({
        testResults: [
          {
            name: join(dir, 'tests/e2e/pass.test.ts'),
            status: 'passed',
            assertionResults: [{ status: 'passed', fullName: 'ok' }],
          },
          {
            name: join(dir, 'tests/e2e/fail.test.ts'),
            status: 'failed',
            assertionResults: [{ status: 'failed', fullName: 'boom' }],
          },
          {
            name: join(dir, 'tests/e2e/skipped.test.ts'),
            status: 'passed',
            assertionResults: [
              { status: 'passed', fullName: 'ok' },
              { status: 'skipped', fullName: 'skip' },
            ],
          },
        ],
      }))

      const fileStats = parseVitestFileStats(reportPath, dir, 'test:e2e:fake')
      const results = evaluateJointGates({
        worktreeDir: dir,
        fileStats,
        executedSuites: new Set(['test:e2e:fake']),
        failedSuites: new Set(['test:e2e:fake']),
        gates: [
          { id: 'G-PASS', name: 'Passing gate', tests: [{ suite: 'test:e2e:fake', file: 'tests/e2e/pass.test.ts' }] },
          {
            id: 'G-FAIL',
            name: 'Failing gate (FAIL beats NOT_RUN and MISSING)',
            tests: [
              { suite: 'test:e2e:fake', file: 'tests/e2e/fail.test.ts' },
              { suite: 'test:host', file: 'tests/host/not-run.test.ts' },
              { suite: 'test:e2e:fake', file: 'tests/e2e/missing.test.ts' },
            ],
          },
          {
            id: 'G-NV-HOST',
            name: 'Not verified due to unrun host suite',
            tests: [
              { suite: 'test:e2e:fake', file: 'tests/e2e/pass.test.ts' },
              { suite: 'test:host', file: 'tests/host/not-run.test.ts' },
            ],
          },
          {
            id: 'G-NV-SKIP',
            name: 'Not verified due to skipped assertion',
            tests: [{ suite: 'test:e2e:fake', file: 'tests/e2e/skipped.test.ts' }],
          },
          {
            id: 'G-MISSING',
            name: 'Missing test file',
            tests: [
              { suite: 'test:e2e:fake', file: 'tests/e2e/pass.test.ts' },
              { suite: 'test:e2e:fake', file: 'tests/e2e/does-not-exist.test.ts' },
            ],
          },
        ],
      })

      assert.deepEqual(
        results.map(r => [r.id, r.status]),
        [
          ['G-PASS', 'PASS'],
          ['G-FAIL', 'FAIL'],
          ['G-NV-HOST', 'NOT_VERIFIED'],
          ['G-NV-SKIP', 'NOT_VERIFIED'],
          ['G-MISSING', 'MISSING'],
        ],
      )

      const md = renderDryRunReport({
        baseRef: 'origin/integration/m2',
        baseSha: '1111111',
        combinedHead: '2222222',
        merges: [],
        suites: [],
        jointGates: results,
      })
      assert.match(md, /## Directive §10 Joint Gate Table/)
      assert.match(md, /\| `G-PASS` \| Passing gate \| `test:e2e:fake` \|.*\| `PASS` \|/)
      assert.match(md, /\| `G-FAIL` \|.*\| `FAIL` \|/)
      assert.match(md, /\| `G-NV-HOST` \|.*\| `NOT_VERIFIED` \|/)
      assert.match(md, /\| `G-MISSING` \|.*\| `MISSING` \|/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('evaluates joint gates inside the throwaway worktree when runIcDryRun({ gates: true }) is called', () => {
    const repo = mkdtempSync(join(tmpdir(), 'ic-dryrun-gates-e2e-'))
    try {
      gitIn(repo, 'init', '-b', 'integration/m2')
      mkdirSync(join(repo, 'tests/e2e'), { recursive: true })
      writeFileSync(join(repo, 'tests/e2e/sample.test.ts'), '// sample\n')
      gitIn(repo, 'add', '.')
      gitIn(repo, 'commit', '-m', 'base')

      const result = runIcDryRun({
        repoRoot: repo,
        baseRef: 'integration/m2',
        outputPath: 'docs/delivery/ic-dryrun.md',
        skipFetch: true,
        skipInstall: true,
        gates: true,
        prs: [],
        checks: [],
        jointGateSpecs: [
          { id: 'JG-01', name: 'Sample exists', tests: [{ suite: 'test:e2e:fake', file: 'tests/e2e/sample.test.ts' }] },
          { id: 'JG-02', name: 'Sample missing', tests: [{ suite: 'test:e2e:fake', file: 'tests/e2e/absent.test.ts' }] },
        ],
      })

      assert.deepEqual(
        result.jointGates?.map(g => [g.id, g.status]),
        [
          ['JG-01', 'NOT_VERIFIED'],
          ['JG-02', 'MISSING'],
        ],
      )
      const md = readFileSync(join(repo, 'docs/delivery/ic-dryrun.md'), 'utf8')
      assert.match(md, /## Directive §10 Joint Gate Table/)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('fails closed when parseVitestFileStats encounters a corrupt JSON report', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ic-dryrun-corrupt-'))
    try {
      const badReport = join(dir, 'vitest-bad.json')
      writeFileSync(badReport, '{not valid json')
      assert.throws(() => parseVitestFileStats(badReport, dir, 'test:e2e:fake'), /Failed to parse Vitest JSON report/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
