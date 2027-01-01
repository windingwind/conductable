/**
 * Unit tests for `tools/ic-build` (M2 Integration Candidate assembly, public-safe M2-evidence.md,
 * and D300b gate-change PR body). Zero external dependencies.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  createLiveIcAdapter,
  findPublicSafetyViolations,
  generateM2Evidence,
  parseGateChangeLog,
  parseTradeOffsFromAssumptions,
  renderIcPrBody,
  runIcBuild,
} from './index.mjs'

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

function seedMiniRepo(root) {
  mkdirSync(join(root, 'requirements'), { recursive: true })
  mkdirSync(join(root, 'docs/assumptions'), { recursive: true })
  mkdirSync(join(root, 'tests'), { recursive: true })

  writeFileSync(
    join(root, 'requirements/R01.yaml'),
    `id: R01\ntitle: "Three real, independent runtime providers"\nacceptance_tests: [PROV-01, PROV-02]\n`,
  )
  writeFileSync(
    join(root, 'requirements/R08.yaml'),
    `id: R08\ntitle: "Recovery, security, audit and release gates"\nacceptance_tests: [REC-01, INSTALL-01]\n`,
  )
  writeFileSync(
    join(root, 'docs/assumptions.md'),
    `# Assumptions\n\n## Trade-offs taken\n\n| ID | Trade-off | Alternative rejected |\n| --- | --- | --- |\n| T-01 | Plain tsc output. | Bundling. |\n`,
  )
  writeFileSync(
    join(root, 'docs/assumptions/L5.md'),
    `# L5\n\n## Trade-offs\n\n| ID | Trade-off | Alternative rejected |\n| --- | --- | --- |\n| T-L5-03 | Keep backups (directive §8). | Auto-delete. |\n`,
  )
  writeFileSync(
    join(root, 'tests/suites.json'),
    JSON.stringify({ unit: ['packages/*/src/**/*.test.ts'], host: ['tests/host/**/*.test.ts'] }, null, 2),
  )
  writeFileSync(join(root, 'tests/pending-gates.json'), '[]\n')
}

describe('tools/ic-build', () => {
  it('verifyIntegrationPushCi refuses missing/failed/host-skipped/unreadable runs and passes on clean verify+host', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ic-build-ci-'))
    const binDir = join(tmp, 'bin')
    const modeFile = join(tmp, 'mode.txt')
    mkdirSync(binDir, { recursive: true })

    const sha = 'a'.repeat(40)
    const stubGh = join(binDir, 'gh')
    writeFileSync(
      stubGh,
      `#!/usr/bin/env node
import { readFileSync } from 'node:fs'
const args = process.argv.slice(2)
const mode = readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim()
if (args[0] === 'run' && args[1] === 'list') {
  if (mode === 'no-run') {
    process.stdout.write('[]')
  } else {
    process.stdout.write(JSON.stringify([{ databaseId: 500, headSha: ${JSON.stringify(sha)}, status: 'completed', conclusion: 'success' }]))
  }
  process.exit(0)
}
if (args[0] === 'run' && args[1] === 'view') {
  if (mode === 'host-failed') {
    process.stdout.write(JSON.stringify({
      status: 'completed',
      conclusion: 'failure',
      jobs: [
        { name: 'verify', databaseId: 501, conclusion: 'success' },
        { name: 'host', databaseId: 502, conclusion: 'failure' },
      ],
    }))
  } else if (mode === 'missing-host-id') {
    process.stdout.write(JSON.stringify({
      status: 'completed',
      conclusion: 'success',
      jobs: [
        { name: 'verify', databaseId: 501, conclusion: 'success' },
        { name: 'host', conclusion: 'success' },
      ],
    }))
  } else {
    process.stdout.write(JSON.stringify({
      status: 'completed',
      conclusion: 'success',
      jobs: [
        { name: 'verify', databaseId: 501, conclusion: 'success' },
        { name: 'host', databaseId: 502, conclusion: 'success' },
      ],
    }))
  }
  process.exit(0)
}
if (args[0] === 'api') {
  if (!args.includes('--paginate') || !args.includes('--slurp')) process.exit(2)
  if (mode === 'api-error') {
    process.stderr.write('HTTP 502\\n')
    process.exit(1)
  }
  if (mode === 'host-skipped-page2') {
    process.stdout.write(JSON.stringify([
      [{ title: 'info', message: 'page 1' }],
      [{ title: 'host skipped', message: 'DSH pin unreachable' }],
    ]))
    process.exit(0)
  }
  process.stdout.write(JSON.stringify([[{ title: 'info', message: 'real host suite passed' }], []]))
  process.exit(0)
}
process.exit(1)
`,
    )
    chmodSync(stubGh, 0o755)

    const prevPath = process.env.PATH
    process.env.PATH = `${binDir}:${prevPath ?? ''}`
    try {
      const adapter = createLiveIcAdapter({ repo: 'windingwind/conductable', repoRoot: tmp })

      writeFileSync(modeFile, 'no-run')
      assert.equal(adapter.verifyIntegrationPushCi({ integrationBranch: 'integration/m2', integrationSha: sha }).ok, false)

      writeFileSync(modeFile, 'host-failed')
      assert.equal(adapter.verifyIntegrationPushCi({ integrationBranch: 'integration/m2', integrationSha: sha }).ok, false)

      writeFileSync(modeFile, 'missing-host-id')
      const rMissing = adapter.verifyIntegrationPushCi({ integrationBranch: 'integration/m2', integrationSha: sha })
      assert.equal(rMissing.ok, false)
      assert.match(rMissing.reason, /databaseId missing/)

      writeFileSync(modeFile, 'api-error')
      const rErr = adapter.verifyIntegrationPushCi({ integrationBranch: 'integration/m2', integrationSha: sha })
      assert.equal(rErr.ok, false)
      assert.match(rErr.reason, /unable to read host check-run annotations/)

      writeFileSync(modeFile, 'host-skipped-page2')
      const rSkip = adapter.verifyIntegrationPushCi({ integrationBranch: 'integration/m2', integrationSha: sha })
      assert.equal(rSkip.ok, false)
      assert.match(rSkip.reason, /SKIPPED.*DSH pin unreachable/)

      writeFileSync(modeFile, 'clean')
      const rOk = adapter.verifyIntegrationPushCi({ integrationBranch: 'integration/m2', integrationSha: sha })
      assert.equal(rOk.ok, true)
      assert.equal(rOk.runId, 500)
    } finally {
      process.env.PATH = prevPath
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('generates public-safe M2-evidence.md with PASS/NOT_VERIFIED reasons, trade-offs, and leak rejection', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ic-build-evidence-'))
    try {
      seedMiniRepo(tmp)
      const evDir = join(tmp, 'artifacts/evidence')
      mkdirSync(join(evDir, 'PROV-01/2027-01-01T00-00-00Z'), { recursive: true })
      writeFileSync(
        join(evDir, 'PROV-01/2027-01-01T00-00-00Z/manifest.json'),
        JSON.stringify({
          test: 'PROV-01',
          status: 'PASS',
          mode: 'real',
          conductableCommit: '37d6cfe',
          versions: { node: '24.22.3', dsh: '0.4.1-alpha.1' },
          environment: { os: 'darwin', arch: 'arm64' },
        }),
      )
      mkdirSync(join(evDir, 'PROV-02/2027-01-01T00-00-00Z'), { recursive: true })
      writeFileSync(
        join(evDir, 'PROV-02/2027-01-01T00-00-00Z/manifest.json'),
        JSON.stringify({
          test: 'PROV-02',
          status: 'NOT_VERIFIED',
          mode: 'real',
          conductableCommit: '37d6cfe',
          versions: { node: '24.22.3', codex: '0.180.0' },
          reason: 'isolated test-home login pending',
        }),
      )

      const tradeOffs = parseTradeOffsFromAssumptions(tmp)
      assert.equal(tradeOffs.length, 2)
      assert.doesNotMatch(tradeOffs[1].tradeOff, /directive §8/)

      const res = generateM2Evidence({ repoRoot: tmp, evidenceDir: evDir, candidateSha: '37d6cfe0000000000000' })
      assert.equal(res.counts.PASS, 1)
      assert.equal(res.counts.NOT_VERIFIED, 3)
      assert.equal(res.tradeOffCount, 2)
      assert.match(res.markdown, /\| `PROV-01` \| `pnpm test:smoke:dsh` \| `artifacts\/evidence\/PROV-01\/2027-01-01T00-00-00Z\/manifest\.json` \| `PASS` \|/)
      assert.match(res.markdown, /\| `PROV-02` \| `pnpm test:smoke:codex` \| .* \| `NOT_VERIFIED` \| isolated test-home login pending \|/)
      assert.match(res.markdown, /## Known limits/)
      assert.match(res.markdown, /`T-01`/)
      assert.match(res.markdown, /`T-L5-03`/)
      assert.deepEqual(findPublicSafetyViolations(res.markdown), [])

      // Leak detection must reject local paths in a manifest reason
      writeFileSync(
        join(evDir, 'PROV-02/2027-01-01T00-00-00Z/manifest.json'),
        JSON.stringify({
          test: 'PROV-02',
          status: 'NOT_VERIFIED',
          mode: 'real',
          conductableCommit: '37d6cfe',
          versions: { node: '24.22.3' },
          reason: 'missing /Users/alice/.codex/auth.json',
        }),
      )
      assert.throws(() => generateM2Evidence({ repoRoot: tmp, evidenceDir: evDir }), /Public-safety check failed/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('assembles a single squash commit on ic/m2-<yyyymmdd> matching integration/m2 tree, supports --dry-run, and drafts D300b PR body', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ic-build-git-'))
    const bareDir = join(tmp, 'origin.git')
    const workDir = join(tmp, 'repo')
    const outDir = join(tmp, 'out')
    try {
      mkdirSync(bareDir, { recursive: true })
      runGit(['init', '--bare'], bareDir)
      runGit(['clone', bareDir, workDir], tmp)
      runGit(['checkout', '-b', 'main'], workDir)
      seedMiniRepo(workDir)
      writeFileSync(join(workDir, 'obsolete-on-main.txt'), 'old file\n')
      runGit(['add', '.'], workDir)
      runGit(['commit', '-m', 'initial main'], workDir)
      runGit(['push', '-u', 'origin', 'main'], workDir)

      runGit(['checkout', '-b', 'integration/m2'], workDir)
      rmSync(join(workDir, 'obsolete-on-main.txt'))
      mkdirSync(join(workDir, '.github/workflows'), { recursive: true })
      writeFileSync(join(workDir, '.github/workflows/ci.yml'), 'name: ci\n')
      runGit(['add', '-A'], workDir)
      runGit(['commit', '-m', 'ci: single verify job (#81)'], workDir)
      writeFileSync(join(workDir, 'feature.txt'), 'new feature\n')
      runGit(['add', '-A'], workDir)
      runGit(['commit', '-m', 'feat: m2 feature (#90)'], workDir)
      runGit(['push', '-u', 'origin', 'integration/m2'], workDir)

      const live = createLiveIcAdapter({ repo: 'windingwind/conductable', repoRoot: workDir })
      const stubbedAdapter = {
        ...live,
        verifyIntegrationPushCi: () => ({ ok: true, runId: 9999 }),
      }

      // 1. --dry-run writes artifacts under outDir and pushes NOTHING
      const dry = runIcBuild({
        repoRoot: workDir,
        dateStamp: '20270101',
        dryRun: true,
        outDir,
        adapter: stubbedAdapter,
      })
      assert.equal(dry.ok, true)
      assert.equal(dry.squashSha, null)
      assert.deepEqual(dry.removedFromMain, ['obsolete-on-main.txt'])
      assert.equal(dry.gateChanges.length, 1)
      assert.equal(dry.gateChanges[0].prNumber, '81')
      assert.equal(existsSync(join(outDir, 'M2-evidence.md')), true)
      assert.equal(existsSync(join(outDir, 'pr-body.md')), true)
      assert.equal(existsSync(join(outDir, 'ic-summary.json')), true)
      assert.equal(runGit(['branch', '-a'], bareDir).includes('ic/m2-20270101'), false)

      const prBody = readFileSync(join(outDir, 'pr-body.md'), 'utf8')
      assert.match(prBody, /## Scope summary/)
      assert.match(prBody, /## Gates table/)
      assert.match(prBody, /docs\/delivery\/M2-evidence\.md/)
      assert.match(prBody, /D300b/)
      assert.match(prBody, /#81/)
      assert.match(prBody, /obsolete-on-main\.txt/)

      // 2. Live run creates single squash commit on ic/m2-20270101 whose parent is main and tree equals integration/m2
      const liveRes = runIcBuild({
        repoRoot: workDir,
        dateStamp: '20270101',
        dryRun: false,
        outDir,
        adapter: stubbedAdapter,
      })
      assert.equal(liveRes.ok, true)
      assert.ok(liveRes.squashSha)
      const mainSha = runGit(['rev-parse', 'origin/main'], workDir)
      const intTree = runGit(['rev-parse', 'origin/integration/m2^{tree}'], workDir)
      const pushedSha = runGit(['rev-parse', 'refs/heads/ic/m2-20270101'], bareDir)
      const pushedTree = runGit(['rev-parse', 'refs/heads/ic/m2-20270101^{tree}'], bareDir)
      const parents = runGit(['rev-list', '--parents', '-n', '1', pushedSha], bareDir).split(/\s+/).slice(1)
      assert.equal(pushedSha, liveRes.squashSha)
      assert.equal(pushedTree, intTree)
      assert.deepEqual(parents, [mainSha])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('parseGateChangeLog and renderIcPrBody format D300b gate changes cleanly', () => {
    const parsed = parseGateChangeLog(
      [
        '33812b2000000000000000000000000000000000\tci: one cloud verify job (#81)',
        'e3ec19b000000000000000000000000000000000\tMerge main (#29 host job fix) into integration/m2',
      ].join('\n'),
    )
    assert.deepEqual(
      parsed.map((p) => p.prNumber),
      ['81', '29'],
    )
    const body = renderIcPrBody({
      icBranch: 'ic/m2-20270101',
      mainBranch: 'main',
      integrationBranch: 'integration/m2',
      mainSha: '1111111000',
      integrationSha: '2222222000',
      ciRunId: 42,
      diffstat: ' 2 files changed',
      removedFromMain: [],
      suites: { unit: ['packages/*/src/**/*.test.ts'] },
      pendingGates: [],
      evidenceCounts: { PASS: 1, NOT_VERIFIED: 2, FAIL: 0, BLOCKED: 0 },
      gateChanges: parsed,
    })
    assert.match(body, /\| #81 \| `33812b2` \|/)
    assert.match(body, /\| #29 \| `e3ec19b` \|/)
  })
})
