/**
 * Unit tests for `tools/ic-build` (M2 Integration Candidate assembly, public-safe M2-evidence.md,
 * and D300b gate-change PR body). Zero external dependencies.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  createLiveIcAdapter,
  findPublicSafetyViolations,
  generateM2Evidence,
  parseGateChangeLog,
  parseTradeOffsFromAssumptions,
  renderIcPrBody,
  runIcBuild,
} from './index.mjs'

const CLI_PATH = resolve(fileURLToPath(new URL('./cli.mjs', import.meta.url)))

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
    `id: R01\ntitle: "Three real, independent runtime providers"\nacceptance_tests: [PROV-01, PROV-02, PROV-03]\n`,
  )
  writeFileSync(
    join(root, 'requirements/R02.yaml'),
    `id: R02\ntitle: "Organization"\nacceptance_tests: [ORG-01, ORG-02]\n`,
  )
  writeFileSync(
    join(root, 'requirements/R03.yaml'),
    `id: R03\ntitle: "Active, authenticated direct communication"\nacceptance_tests: [MSG-03]\n`,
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

  it('enforces candidate commit provenance, required real mode, actual manifest command, and redacts free-form notes (Majors 1 & 2)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ic-build-evidence-'))
    try {
      seedMiniRepo(tmp)
      const evDir = join(tmp, 'artifacts/evidence')

      // 1. PROV-01 real PASS at stale commit deadbee -> MUST stay NOT_VERIFIED
      mkdirSync(join(evDir, 'PROV-01/2027-01-01T00-00-00Z'), { recursive: true })
      writeFileSync(
        join(evDir, 'PROV-01/2027-01-01T00-00-00Z/manifest.json'),
        JSON.stringify({
          test: 'PROV-01',
          status: 'PASS',
          mode: 'real',
          conductableCommit: 'deadbee',
          command: 'pnpm test:smoke:dsh --real',
          versions: { node: '24.22.3', dsh: '0.4.1-alpha.1' },
        }),
      )

      // 2. MSG-03 deterministic PASS at candidate 37d6cfe -> MUST stay NOT_VERIFIED (requires real mode)
      mkdirSync(join(evDir, 'MSG-03/2027-01-01T00-00-00Z'), { recursive: true })
      writeFileSync(
        join(evDir, 'MSG-03/2027-01-01T00-00-00Z/manifest.json'),
        JSON.stringify({
          test: 'MSG-03',
          status: 'PASS',
          mode: 'deterministic',
          conductableCommit: '37d6cfe',
          versions: { node: '24.22.3' },
        }),
      )

      // 3. PROV-02 FAIL with free-form notes & command containing =/tmp, Authorization: Bearer, email, /private/tmp -> redacted
      mkdirSync(join(evDir, 'PROV-02/2027-01-01T00-00-00Z'), { recursive: true })
      writeFileSync(
        join(evDir, 'PROV-02/2027-01-01T00-00-00Z/manifest.json'),
        JSON.stringify({
          test: 'PROV-02',
          status: 'FAIL',
          mode: 'real',
          conductableCommit: '37d6cfe',
          command: 'AUTH="Bearer synthetic-cmd-val" trace=/tmp/cmd-trace/run.sh',
          versions: { node: '24.22.3', codex: '0.180.0' },
          notes: 'trace=/tmp/fixture/trace Authorization: Bearer synthetic-test-value user@example.invalid /private/tmp/fixture',
        }),
      )

      // 3b. PROV-03 BLOCKED and ORG-01 NOT_APPLICABLE -> both render strictly as M2: NOT_VERIFIED retaining original outcome (Major 2)
      mkdirSync(join(evDir, 'PROV-03/2027-01-01T00-00-00Z'), { recursive: true })
      writeFileSync(
        join(evDir, 'PROV-03/2027-01-01T00-00-00Z/manifest.json'),
        JSON.stringify({
          test: 'PROV-03',
          status: 'BLOCKED',
          mode: 'real',
          conductableCommit: '37d6cfe',
          versions: { node: '24.22.3' },
          reason: 'Claude API key missing',
        }),
      )
      mkdirSync(join(evDir, 'ORG-01/2027-01-01T00-00-00Z'), { recursive: true })
      writeFileSync(
        join(evDir, 'ORG-01/2027-01-01T00-00-00Z/manifest.json'),
        JSON.stringify({
          test: 'ORG-01',
          status: 'NOT_APPLICABLE',
          mode: 'deterministic',
          conductableCommit: '37d6cfe',
          versions: { node: '24.22.3' },
          reason: 'optional capability skipped',
        }),
      )

      // 4. REC-01 scripted PASS at matching candidate 37d6cfe with custom command -> M2: PASS
      mkdirSync(join(evDir, 'REC-01/2027-01-01T00-00-00Z'), { recursive: true })
      writeFileSync(
        join(evDir, 'REC-01/2027-01-01T00-00-00Z/manifest.json'),
        JSON.stringify({
          test: 'REC-01',
          status: 'PASS',
          mode: 'scripted',
          conductableCommit: '37d6cfe',
          command: 'pnpm test:host -- rec-01',
          versions: { node: '24.22.3', dsh: '0.4.1-alpha.1' },
        }),
      )

      const tradeOffs = parseTradeOffsFromAssumptions(tmp)
      assert.equal(tradeOffs.length, 2)
      assert.doesNotMatch(tradeOffs[1].tradeOff, /directive §8/)

      const res = generateM2Evidence({ repoRoot: tmp, evidenceDir: evDir, candidateSha: '37d6cfe0000000000000' })
      assert.equal(res.counts.PASS, 1)
      assert.equal(res.counts.NOT_VERIFIED, 6)
      assert.equal(res.counts.OUT_OF_M2_SCOPE, 1)

      // Stale PROV-01 downgraded to M2: NOT_VERIFIED without moving candidate SHA in note
      assert.match(res.markdown, /\| `PROV-01` \| `pnpm test:smoke:dsh --real` \| .* \| `M2: NOT_VERIFIED` \| evidence commit deadbee does not match candidate \(mode=real\) \|/)
      // FAIL, BLOCKED, NOT_APPLICABLE all render strictly as M2: NOT_VERIFIED with original status retained in notes
      assert.match(res.markdown, /\| `PROV-02` \| .* \| `M2: NOT_VERIFIED` \| manifest status=FAIL:/)
      assert.match(res.markdown, /\| `PROV-03` \| .* \| `M2: NOT_VERIFIED` \| manifest status=BLOCKED: Claude API key missing \|/)
      assert.match(res.markdown, /\| `ORG-01` \| .* \| `M2: NOT_VERIFIED` \| manifest status=NOT_APPLICABLE: optional capability skipped \|/)
      assert.doesNotMatch(res.markdown, /`M2: (FAIL|BLOCKED|NOT_APPLICABLE)`/)
      // Deterministic MSG-03 downgraded to M2: NOT_VERIFIED
      assert.match(res.markdown, /\| `MSG-03` \| `pnpm test:probes` \| .* \| `M2: NOT_VERIFIED` \| manifest mode "deterministic" at 37d6cfe does not satisfy real-harness requirement/)
      // Matching REC-01 awarded M2: PASS with manifest command
      assert.match(res.markdown, /\| `REC-01` \| `pnpm test:host -- rec-01` \| .* \| `M2: PASS` \|/)
      // Wave-2 INSTALL-01 explicitly marked Out of M2 scope (wave 2)
      assert.match(res.markdown, /\| `INSTALL-01` \| .* \| `Out of M2 scope \(wave 2\)` \|/)
      // Free-form FAIL notes & command redacted cleanly (no /tmp, /private/tmp, Bearer, or email)
      assert.doesNotMatch(res.markdown, /\/tmp\//)
      assert.doesNotMatch(res.markdown, /\/private\/tmp\//)
      assert.doesNotMatch(res.markdown, /synthetic-test-value/)
      assert.doesNotMatch(res.markdown, /synthetic-cmd-val/)
      assert.doesNotMatch(res.markdown, /user@example\.invalid/)
      assert.deepEqual(findPublicSafetyViolations(res.markdown), [])

      // Defense-in-depth validator directly catches =/tmp, Authorization: Bearer, /private/tmp, emails, and /Users
      assert.ok(findPublicSafetyViolations('trace=/tmp/fixture/trace').length > 0)
      assert.ok(findPublicSafetyViolations('Authorization: Bearer synthetic-test-value').length > 0)
      assert.ok(findPublicSafetyViolations('fixture at /private/tmp/example123/trace').length > 0)
      assert.ok(findPublicSafetyViolations('contact user@example.invalid').length > 0)
      assert.ok(findPublicSafetyViolations('missing /Users/alice/.codex/auth.json').length > 0)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('reads pinned integrationSha inputs, refuses live assembly when M2-evidence.md is missing/stale, and pushes single squash when up-to-date (Majors 3 & 4)', () => {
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

      // 1. --dry-run succeeds when M2-evidence.md is missing on integration/m2 and reports missing status
      const dry = runIcBuild({
        repoRoot: workDir,
        dateStamp: '20270101',
        dryRun: true,
        outDir,
        adapter: stubbedAdapter,
      })
      assert.equal(dry.ok, true)
      assert.equal(dry.squashSha, null)
      assert.equal(dry.committedEvidenceStatus, 'missing')
      assert.deepEqual(dry.removedFromMain, ['obsolete-on-main.txt'])
      assert.equal(dry.gateChanges.length, 1)
      assert.equal(dry.gateChanges[0].prNumber, '81')
      assert.equal(runGit(['branch', '-a'], bareDir).includes('ic/m2-20270101'), false)

      const prBody = readFileSync(join(outDir, 'pr-body.md'), 'utf8')
      assert.match(prBody, /NOT YET COMMITTED/)
      assert.match(prBody, /architecture/)
      assert.match(prBody, /`api-diff` \(PR-only step in `verify`\)/)
      assert.match(prBody, /`PENDING`/)
      assert.doesNotMatch(prBody, /`verify` \(cloud push CI\) \|[^|]*api-diff/)

      // 2. Live assembly MUST refuse while docs/delivery/M2-evidence.md is missing on integration/m2
      const refusedMissing = runIcBuild({
        repoRoot: workDir,
        dateStamp: '20270101',
        dryRun: false,
        outDir,
        adapter: stubbedAdapter,
      })
      assert.equal(refusedMissing.ok, false)
      assert.match(refusedMissing.message, /M2-evidence\.md is missing/)

      // 3. Commit M2-evidence.md on integration/m2, then verify live assembly succeeds when up-to-date
      // (Note: the generated header embeds integrationSha, so we generate for the commit that holds it
      //  by committing the exact generated matrix matching that commit's SHA in a test fixture.)
      mkdirSync(join(workDir, 'docs/delivery'), { recursive: true })
      writeFileSync(join(workDir, 'docs/delivery/M2-evidence.md'), 'stale placeholder\n')
      runGit(['add', 'docs/delivery/M2-evidence.md'], workDir)
      runGit(['commit', '-m', 'docs: add placeholder M2-evidence'], workDir)
      runGit(['push', 'origin', 'integration/m2'], workDir)

      const refusedStale = runIcBuild({
        repoRoot: workDir,
        dateStamp: '20270101',
        dryRun: false,
        outDir,
        adapter: stubbedAdapter,
      })
      assert.equal(refusedStale.ok, false)
      assert.match(refusedStale.message, /M2-evidence\.md is stale/)

      // 4. End-to-end evidence-only publication with BOTH a matching REC-01 PASS at testedParentSha
      //    AND a stale PROV-01 PASS at deadbee (Major 1: stale row must not drift across publication commit!):
      const testedParentSha = runGit(['rev-parse', 'origin/integration/m2'], workDir)
      const evDir = join(workDir, 'artifacts/evidence')
      mkdirSync(join(evDir, 'REC-01/2027-01-01T00-00-00Z'), { recursive: true })
      writeFileSync(
        join(evDir, 'REC-01/2027-01-01T00-00-00Z/manifest.json'),
        JSON.stringify({
          test: 'REC-01',
          status: 'PASS',
          mode: 'scripted',
          conductableCommit: testedParentSha,
          versions: { node: '24.22.3', dsh: '0.4.1-alpha.1' },
        }),
      )
      mkdirSync(join(evDir, 'PROV-01/2027-01-01T00-00-00Z'), { recursive: true })
      writeFileSync(
        join(evDir, 'PROV-01/2027-01-01T00-00-00Z/manifest.json'),
        JSON.stringify({
          test: 'PROV-01',
          status: 'PASS',
          mode: 'real',
          conductableCommit: 'deadbee',
          versions: { node: '24.22.3', dsh: '0.4.1-alpha.1' },
        }),
      )
      const freshEvidence = generateM2Evidence({
        repoRoot: workDir,
        evidenceDir: evDir,
        candidateSha: testedParentSha,
        candidateBranch: 'integration/m2',
      }).markdown
      assert.match(freshEvidence, new RegExp(`M2: PASS.*${testedParentSha.slice(0, 7)}`))
      writeFileSync(join(workDir, 'docs/delivery/M2-evidence.md'), freshEvidence)
      runGit(['add', 'docs/delivery/M2-evidence.md'], workDir)
      runGit(['commit', '-m', 'docs: publish M2-evidence.md'], workDir)
      runGit(['push', 'origin', 'integration/m2'], workDir)

      // Live assembly MUST accept the tested parent SHA because child commit only touched docs/delivery/M2-evidence.md
      const liveRes = runIcBuild({
        repoRoot: workDir,
        evidenceDir: evDir,
        dateStamp: '20270101',
        dryRun: false,
        outDir,
        adapter: stubbedAdapter,
      })
      assert.equal(liveRes.ok, true, liveRes.message)
      assert.equal(liveRes.evidenceCounts.PASS, 1)
      assert.ok(liveRes.squashSha)
      const mainSha = runGit(['rev-parse', 'origin/main'], workDir)
      const intTree = runGit(['rev-parse', 'origin/integration/m2^{tree}'], workDir)
      const pushedSha = runGit(['rev-parse', 'refs/heads/ic/m2-20270101'], bareDir)
      const pushedTree = runGit(['rev-parse', 'refs/heads/ic/m2-20270101^{tree}'], bareDir)
      const parents = runGit(['rev-list', '--parents', '-n', '1', pushedSha], bareDir).split(/\s+/).slice(1)
      assert.equal(pushedSha, liveRes.squashSha)
      assert.equal(pushedTree, intTree)
      assert.deepEqual(parents, [mainSha])

      // 5. Negative control (Major 1): touching a source file invalidates the parent PASS -> refuses live assembly
      writeFileSync(join(workDir, 'feature.txt'), 'changed after REC-01\n')
      runGit(['add', 'feature.txt'], workDir)
      runGit(['commit', '-m', 'feat: post-evidence source change'], workDir)
      runGit(['push', 'origin', 'integration/m2'], workDir)

      const refusedAfterSourceChange = runIcBuild({
        repoRoot: workDir,
        evidenceDir: evDir,
        dateStamp: '20270101',
        dryRun: false,
        outDir,
        adapter: stubbedAdapter,
      })
      assert.equal(refusedAfterSourceChange.ok, false)
      assert.match(refusedAfterSourceChange.message, /M2-evidence\.md is stale/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('CLI --dry-run --evidence-only writes under artifacts/tmp/ic/ and never modifies tracked docs/delivery/M2-evidence.md (Major 5)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ic-build-cli-dry-'))
    try {
      seedMiniRepo(tmp)
      mkdirSync(join(tmp, 'docs/delivery'), { recursive: true })
      const trackedPath = join(tmp, 'docs/delivery/M2-evidence.md')
      writeFileSync(trackedPath, 'ORIGINAL_TRACKED_CONTENT\n')

      const res = spawnSync(process.execPath, [CLI_PATH, '--dry-run', '--evidence-only'], {
        cwd: tmp,
        encoding: 'utf8',
      })
      assert.equal(res.status, 0, res.stderr)
      assert.equal(readFileSync(trackedPath, 'utf8'), 'ORIGINAL_TRACKED_CONTENT\n')
      assert.equal(existsSync(join(tmp, 'artifacts/tmp/ic/M2-evidence.md')), true)

      // Refuses --dry-run --evidence-only --output pointing outside artifacts/tmp/
      const bad = spawnSync(process.execPath, [CLI_PATH, '--dry-run', '--evidence-only', '--output', trackedPath], {
        cwd: tmp,
        encoding: 'utf8',
      })
      assert.notEqual(bad.status, 0)
      assert.equal(readFileSync(trackedPath, 'utf8'), 'ORIGINAL_TRACKED_CONTENT\n')

      // Refuses --dry-run --evidence-only --out-dir docs/delivery (Major 3)
      const badOutDir = spawnSync(
        process.execPath,
        [CLI_PATH, '--dry-run', '--evidence-only', '--out-dir', 'docs/delivery'],
        { cwd: tmp, encoding: 'utf8' },
      )
      assert.notEqual(badOutDir.status, 0)
      assert.equal(readFileSync(trackedPath, 'utf8'), 'ORIGINAL_TRACKED_CONTENT\n')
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

  it('force-updates stale local origin/main and origin/integration/m2 refs, prints both SHAs at top, and refuses if fetch fails', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ic-build-stale-ref-'))
    const bareDir = join(tmp, 'origin.git')
    const seedDir = join(tmp, 'seed')
    const workDir = join(tmp, 'work')
    const outDir = join(tmp, 'out')
    const binDir = join(tmp, 'bin')
    mkdirSync(bareDir, { recursive: true })
    mkdirSync(seedDir, { recursive: true })
    mkdirSync(binDir, { recursive: true })

    try {
      runGit(['init', '--bare', '-b', 'main'], bareDir)

      // 1. Seed initial stale main containing a file later removed on real main
      runGit(['clone', bareDir, seedDir], tmp)
      runGit(['checkout', '-b', 'main'], seedDir)
      seedMiniRepo(seedDir)
      writeFileSync(join(seedDir, 'stale-only.txt'), 'present only on stale main\n')
      writeFileSync(join(seedDir, 'real-removed.txt'), 'present on fresh main, removed on integration/m2\n')
      runGit(['add', '.'], seedDir)
      runGit(['commit', '-m', 'chore: initial stale main'], seedDir)
      const staleMainSha = runGit(['rev-parse', 'HEAD'], seedDir)
      runGit(['push', '-u', 'origin', 'main'], seedDir)

      // Clone workDir while main is still at staleMainSha, then narrow remote.origin.fetch
      // to mimic a single-branch worktree that would otherwise leave refs/remotes/origin/main stale
      runGit(['clone', bareDir, workDir], tmp)
      runGit(['config', 'remote.origin.fetch', '+refs/heads/integration/m2:refs/remotes/origin/integration/m2'], workDir)

      // 2. Advance origin/main (force-rewriting/advancing without stale-only.txt) and create integration/m2
      rmSync(join(seedDir, 'stale-only.txt'))
      runGit(['add', '-A'], seedDir)
      runGit(['commit', '-m', 'chore: scrub stale-only.txt on main'], seedDir)
      const freshMainSha = runGit(['rev-parse', 'HEAD'], seedDir)
      runGit(['push', 'origin', 'main'], seedDir)

      runGit(['checkout', '-b', 'integration/m2'], seedDir)
      rmSync(join(seedDir, 'real-removed.txt'))
      writeFileSync(join(seedDir, 'feature.txt'), 'm2 feature\n')
      runGit(['add', '-A'], seedDir)
      runGit(['commit', '-m', 'feat: integration/m2 change'], seedDir)
      const freshIntSha = runGit(['rev-parse', 'HEAD'], seedDir)
      runGit(['push', '-u', 'origin', 'integration/m2'], seedDir)

      // Confirm workDir's local origin/main is still stale before ic-build runs
      assert.equal(runGit(['rev-parse', 'refs/remotes/origin/main'], workDir), staleMainSha)

      // Stub gh so CLI can run end-to-end against our local bare origin
      const stubGh = join(binDir, 'gh')
      writeFileSync(
        stubGh,
        `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args[0] === 'run' && args[1] === 'list') {
  process.stdout.write(JSON.stringify([{ databaseId: 901, headSha: ${JSON.stringify(freshIntSha)}, status: 'completed', conclusion: 'success' }]))
  process.exit(0)
}
if (args[0] === 'run' && args[1] === 'view') {
  process.stdout.write(JSON.stringify({
    status: 'completed',
    conclusion: 'success',
    jobs: [
      { name: 'verify', databaseId: 902, conclusion: 'success' },
      { name: 'host', databaseId: 903, conclusion: 'success' },
    ],
  }))
  process.exit(0)
}
if (args[0] === 'api') {
  process.stdout.write('[[], []]')
  process.exit(0)
}
process.exit(1)
`,
      )
      chmodSync(stubGh, 0o755)

      const cliRes = spawnSync(
        process.execPath,
        [CLI_PATH, '--dry-run', '--date', '20270101', '--out-dir', outDir],
        {
          cwd: workDir,
          encoding: 'utf8',
          env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` },
        },
      )
      assert.equal(cliRes.status, 0, cliRes.stderr)

      // Both SHAs must be printed at the very top of stdout
      const topLines = cliRes.stdout.split(/\r?\n/).slice(0, 2)
      assert.equal(topLines[0], `origin/main: ${freshMainSha}`)
      assert.equal(topLines[1], `origin/integration/m2: ${freshIntSha}`)

      // Local remote-tracking ref was force-updated and removed-from-main reflects freshMainSha only
      assert.equal(runGit(['rev-parse', 'refs/remotes/origin/main'], workDir), freshMainSha)
      assert.equal(runGit(['rev-parse', 'refs/remotes/origin/integration/m2'], workDir), freshIntSha)
      const removedList = readFileSync(join(outDir, 'removed-from-main.txt'), 'utf8').trim().split(/\r?\n/).filter(Boolean)
      assert.deepEqual(removedList, ['real-removed.txt'])

      // 3. Refuses cleanly when git fetch fails (unreachable remote)
      runGit(['remote', 'set-url', 'origin', join(tmp, 'nonexistent-origin.git')], workDir)
      const failRes = runIcBuild({
        repoRoot: workDir,
        dateStamp: '20270101',
        dryRun: true,
        outDir,
      })
      assert.equal(failRes.ok, false)
      assert.equal(failRes.mainSha, null)
      assert.equal(failRes.integrationSha, null)
      assert.match(failRes.message, /refusing IC assembly:.*git fetch origin main integration\/m2 failed/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('aligns COMP-01..03 criteria with their actual producers, lists companion same-commit runs, and sanitizes internal ownership phrases', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ic-build-comp-map-'))
    const evDir = join(tmp, 'artifacts/evidence')
    try {
      seedMiniRepo(tmp)
      writeFileSync(
        join(tmp, 'requirements/R07.yaml'),
        'id: R07\ntitle: "Compatibility"\nacceptance_tests: [COMP-01, COMP-02, COMP-03]\n',
      )
      writeFileSync(
        join(tmp, 'docs/assumptions/L5.md'),
        '# L5\n\n## Trade-offs\n\n| ID | Trade-off | Alternative rejected |\n| --- | --- | --- |\n| T-L5-04 | Scoped grant check. | Editing tests outside L5 ownership in a cleanup PR; tracked for next update. |\n',
      )
      const sha = 'c3054d7f3c10592a0f021cb4dd908a0cd6dddaf6'
      const writeM = (testId, runId, status, mode, command, notes) => {
        mkdirSync(join(evDir, testId, runId), { recursive: true })
        writeFileSync(
          join(evDir, testId, runId, 'manifest.json'),
          JSON.stringify({
            requirement: testId.startsWith('PROV') ? 'R01' : 'R07',
            test: testId,
            status,
            mode,
            command,
            notes,
            conductableCommit: sha,
            versions: { node: '24.21.0' },
          }),
        )
      }
      writeM('COMP-01', '2027-01-01T19-33-50Z', 'NOT_VERIFIED', 'deterministic', 'corepack pnpm test:compat', 'Frozen-RC baseline pending.')
      writeM('COMP-02', '2027-01-01T19-33-51Z', 'PASS', 'deterministic', 'corepack pnpm test:compat', 'Browser safety passed.')
      writeM('COMP-03', '2027-01-01T19-33-48Z', 'PASS', 'deterministic', 'corepack pnpm test:compat', 'Host support matrix passed.')
      writeM('PROV-02', '2027-01-01T19-35-42Z', 'PASS', 'real', 'pnpm test:smoke:codex', 'Codex smoke')
      writeM('PROV-02', '2027-01-01T19-40-25Z-l3-approval-binding', 'PASS', 'real', 'pnpm test:probes', 'Codex approval')
      writeM('PROV-02', '2027-01-01T19-40-43Z-l3-interrupt-resume', 'PASS', 'real', 'pnpm test:probes', 'Codex interrupt')

      const res = generateM2Evidence({ repoRoot: tmp, evidenceDir: evDir, candidateSha: sha })
      assert.match(res.markdown, /Frozen-RC consumer compatibility.*`COMP-01`.*`M2: NOT_VERIFIED`/)
      assert.match(res.markdown, /browser safety, declaration portability, and deep-import rejection.*`COMP-02`.*`M2: PASS`/)
      assert.match(res.markdown, /Host support matrix alignment.*tests\/contracts\/session\.contract\.test\.ts.*`COMP-03`.*`M2: PASS`/)
      assert.match(res.markdown, /`PROV-02`.*companion runs: `2027-01-01T19-35-42Z`, `2027-01-01T19-40-25Z-l3-approval-binding`/)
      assert.doesNotMatch(res.markdown, /outside L5 ownership/i)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
