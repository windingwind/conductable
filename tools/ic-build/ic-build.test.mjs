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
          gitDirty: false,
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
          gitDirty: false,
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
      // Deterministic MSG-03 downgraded to M2: NOT_VERIFIED naming accepted modes
      assert.match(res.markdown, /\| `MSG-03` \| `pnpm test:probes` \| .* \| `M2: NOT_VERIFIED` \| manifest mode "deterministic" at 37d6cfe is not in accepted modes \[real, real-l3\] for MSG-03/)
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
          gitDirty: false,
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
          gitDirty: false,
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

  it('enforces B1 completeness (REC-02/PROV-03/MSG-02), spec p.36 COMP mapping + supplementary COMP-02, ORG-01/03 -> ORG-02 citation, gitDirty rejection, failed same-commit runs, strict docs/delivery reuse, and gate-adjacent paths', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ic-build-audit-fixes-'))
    const evDir = join(tmp, 'artifacts/evidence')
    try {
      seedMiniRepo(tmp)
      writeFileSync(
        join(tmp, 'requirements/R02.yaml'),
        'id: R02\ntitle: "Organization"\nacceptance_tests: [ORG-01, ORG-02, ORG-03]\n',
      )
      writeFileSync(
        join(tmp, 'requirements/R03.yaml'),
        'id: R03\ntitle: "Messaging"\nacceptance_tests: [MSG-01, MSG-02, MSG-03]\n',
      )
      writeFileSync(
        join(tmp, 'requirements/R07.yaml'),
        'id: R07\ntitle: "Compatibility"\nacceptance_tests: [COMP-01, COMP-02, COMP-03]\n',
      )
      writeFileSync(
        join(tmp, 'requirements/R08.yaml'),
        'id: R08\ntitle: "Recovery"\nacceptance_tests: [REC-01, REC-02]\n',
      )
      writeFileSync(
        join(tmp, 'docs/assumptions/L5.md'),
        '# L5\n\n## Trade-offs\n\n| ID | Trade-off | Alternative rejected |\n| --- | --- | --- |\n| T-L5-04 | Scoped grant check. | Editing tests outside L5 ownership in a cleanup PR; tracked for next update. |\n',
      )
      const sha = 'c3054d7f3c10592a0f021cb4dd908a0cd6dddaf6'
      const writeM = (testId, runId, extra) => {
        mkdirSync(join(evDir, testId, runId), { recursive: true })
        writeFileSync(
          join(evDir, testId, runId, 'manifest.json'),
          JSON.stringify({
            requirement: testId.startsWith('PROV') ? 'R01' : 'R07',
            test: testId,
            status: 'PASS',
            mode: 'deterministic',
            command: 'corepack pnpm test:compat',
            conductableCommit: sha,
            gitDirty: false,
            versions: { node: '24.21.0' },
            ...extra,
          }),
        )
      }

      // COMP-01..03: COMP-01 frozen-consumer is NOT_VERIFIED (devRoundTripStatus=PASS),
      // COMP-03 has full host support matrix proof -> COMP-01 MUST be M2: PASS while COMP-03 stays M2: NOT_VERIFIED
      writeM('COMP-01', '2027-01-01T19-33-50Z', {
        status: 'NOT_VERIFIED',
        actual: { devRoundTripStatus: 'PASS', frozenBaselinePresent: false },
        notes: 'Frozen-RC baseline pending.',
      })
      writeM('COMP-02', '2027-01-01T19-33-51Z', { notes: 'Browser safety passed.' })
      writeM('COMP-03', '2027-01-01T19-33-48Z', {
        actual: {
          passedCases: 15,
          dshCliChecked: true,
          detectedDshCliVersion: '0.4.1-alpha.1',
          detectedCordisVersion: '4.3.1-alpha.1',
        },
        notes: 'Host support matrix passed.',
      })

      // AUTH-01: mode="fake" MUST be rejected (accepts only deterministic)
      writeFileSync(
        join(tmp, 'requirements/R04.yaml'),
        'id: R04\ntitle: "Authorization"\nacceptance_tests: [AUTH-01]\n',
      )
      writeM('AUTH-01', '2027-01-01T19-33-46Z', {
        mode: 'fake',
        command: 'pnpm test:security',
        notes: 'fake mode must not pass',
      })

      // PROV-01: clean real PASS, but has an earlier same-commit FAIL run -> MUST force M2: NOT_VERIFIED
      writeM('PROV-01', '2027-01-01T19-30-00Z', { status: 'FAIL', mode: 'real', command: 'pnpm test:smoke:dsh', notes: 'first attempt failed' })
      writeM('PROV-01', '2027-01-01T19-35-00Z', { status: 'PASS', mode: 'real', command: 'pnpm test:smoke:dsh', notes: 'retry passed' })

      // PROV-02: complete real PASS set (smoke + approval probe) -> M2: PASS
      writeM('PROV-02', '2027-01-01T19-35-42Z', {
        mode: 'real',
        command: 'pnpm test:smoke:codex',
        actual: {
          createAccepted: true,
          sendAccepted: true,
          nativeIdPreserved: true,
          detachAccepted: true,
          resumeAccepted: true,
          interruptAccepted: true,
          interruptOutcome: 'interrupted',
          approvalRoundTripAccepted: true,
          approvedToolCalls: 1,
          historyEntriesCount: 7,
        },
      })
      writeM('PROV-02', '2027-01-01T19-40-25Z-l3-approval-binding', {
        mode: 'real',
        command: 'pnpm test:probes',
        actual: {
          digestMismatchRejected: true,
          exactApprovalAccepted: true,
          sideEffectsBeforeApproval: 0,
          approvedDeliveries: 1,
        },
      })

      // PROV-03: lone manifest with ONLY { deferExercised: true } -> MUST stay M2: NOT_VERIFIED (missing smoke/interrupt/resume/approval/restart/memory)
      writeM('PROV-03', '2027-01-01T19-36-08Z', { mode: 'real', command: 'pnpm test:smoke:claude', actual: { deferExercised: true } })

      // ORG-01/02/03: all clean PASS; ORG-01 and ORG-03 must cite ORG-02 manifest
      writeM('ORG-01', '2027-01-01T19-33-45Z', { command: 'pnpm test:contract' })
      writeM('ORG-02', '2027-01-01T19-33-46Z', { command: 'pnpm test:contract' })
      writeM('ORG-03', '2027-01-01T19-33-47Z', { command: 'pnpm test:contract' })

      // MSG-01: dirty manifest -> MUST be rejected as M2: NOT_VERIFIED
      writeM('MSG-01', '2027-01-01T19-33-45Z', { command: 'pnpm test:contract', gitDirty: true })
      // MSG-02: ONLY cooldownVerified + hopLimitVerified without IN_DOUBT/batching/reconciliation/budget -> MUST stay M2: NOT_VERIFIED
      writeM('MSG-02', '2027-01-01T19-33-45Z', { command: 'pnpm test:contract', actual: { cooldownVerified: true, hopLimitVerified: true } })
      // MSG-03: missing gitDirty field entirely -> MUST be rejected as M2: NOT_VERIFIED
      writeM('MSG-03', '2027-01-01T19-39-29Z', { mode: 'real', command: 'pnpm test:probes', gitDirty: undefined })

      // REC-01: NOT_VERIFIED with "offline SQLite backup" -> clarified as test-harness SQLite file copy
      writeM('REC-01', '2027-01-01T19-34-48Z', {
        status: 'NOT_VERIFIED',
        mode: 'scripted',
        command: 'pnpm test:host',
        notes: 'Verified offline SQLite backup before restart.',
      })
      // REC-02: duplicate externalDeliveries=2 MUST fail IN_DOUBT no-blind-resend even when backup/crashPoints/deterministicNoResend are true
      writeM('REC-02', '2027-01-01T19-34-55Z', {
        mode: 'scripted',
        command: 'pnpm test:host',
        actual: {
          rotatedEpoch: 2,
          staleApprovalStatus: 'rejected',
          deliveryStateBoot2: 'IN_DOUBT',
          gatedSideEffects: 0,
          externalDeliveries: 2,
          preMigrationBackup: true,
          crashPoints: 3,
          deterministicNoResend: true,
        },
      })

      const res = generateM2Evidence({ repoRoot: tmp, evidenceDir: evDir, candidateSha: sha })

      // Header states per-row mode rule, clean-tree rule, and failed-same-commit rule
      assert.match(res.markdown, /Per-row mode rule \(spec p\.36\)/)
      assert.match(res.markdown, /mode=fake.*never accepted/)
      assert.match(res.markdown, /gitDirty=false/)
      assert.match(res.markdown, /zero same-commit `FAIL` runs/)

      // B1 rows & partial-evidence negative controls (derived proven/missing)
      assert.match(res.markdown, /\| `REC-02` \| .* \| `M2: NOT_VERIFIED` \| proven: epoch rotation and stale approval rejection, pre-migration SQLite backup, multiple crash points, non-sleep no-blind-resend proof; missing: IN_DOUBT side-effect count on SIGKILL crash \|/)
      assert.match(res.markdown, /\| `PROV-03` \| .* \| `M2: NOT_VERIFIED` \| proven: defer\/resume \(expires in M2 per T-L3-04\); missing: native session smoke \(config \+ tools\), interrupt, detach\/resume, native approval round trip, reserved-to-created restart, memory recall after restart \|/)
      assert.match(res.markdown, /\| `MSG-02` \| .* \| `M2: NOT_VERIFIED` \| proven: cooldown, hop limit; missing: IN_DOUBT parking on lost receipt, per-member batch settlement, bounded reconciliation with failure isolation, budget \|/)
      assert.match(res.markdown, /\| `AUTH-01` \| .* \| `M2: NOT_VERIFIED` \| manifest mode "fake" at c3054d7 is not in accepted modes \[deterministic\] for AUTH-01 \|/)
      assert.match(res.markdown, /\| `REC-01` \| .* \| `M2: NOT_VERIFIED` \| Verified test-harness SQLite file copy \(product backup path unverified\) before restart\. \|/)

      // COMP-01 passes from host support matrix proof (COMP-03) independently of frozen status; COMP-03 host-only stays NOT_VERIFIED
      assert.match(res.markdown, /\| Host support matrix alignment \| `COMP-01` \| .*COMP-03.* \| `M2: PASS` \|/)
      assert.doesNotMatch(res.markdown, /\| `COMP-01` \|.*browser/i)
      assert.match(res.markdown, /Frozen RC tarball compatibility without recompilation \| `COMP-02` \| .* \| `Out of M2 scope \(wave 2\)` \|/)
      assert.match(res.markdown, /API-range negotiation rejects incompatible versions cleanly \| `COMP-03` \| .* \| `M2: NOT_VERIFIED` \| proven: none; missing: incompatible apiRange negotiation refusal/)
      assert.doesNotMatch(res.markdown, /session\.contract\.test\.ts/)
      assert.match(res.markdown, /## Supplementary checks \(not counted in R01–R08 PASS totals\)/)
      assert.match(res.markdown, /Public `@conductable\/api-v1` browser safety and declaration portability \| .*COMP-02.* \| `Supplementary: PASS`/)
      assert.match(res.markdown, /Packed `@conductable\/api-v1` dev round-trip and deep-import rejection \| .*COMP-01.* \| `Supplementary: PASS`/)

      // ORG-01 and ORG-03 cite ORG-02 manifest
      assert.match(res.markdown, /\| `ORG-01` \| .*artifacts\/evidence\/ORG-02\/2027-01-01T19-33-46Z\/manifest\.json.* \| `M2: PASS` \| .*also cites ORG-02/)
      assert.match(res.markdown, /\| `ORG-03` \| .*artifacts\/evidence\/ORG-02\/2027-01-01T19-33-46Z\/manifest\.json.* \| `M2: PASS` \| .*also cites ORG-02/)

      // Failed same-commit run on PROV-01 forces NOT_VERIFIED citing the failed run
      assert.match(res.markdown, /\| `PROV-01` \| .* \| `M2: NOT_VERIFIED` \| same-commit FAIL run\(s\) present \(`2027-01-01T19-30-00Z`\)/)

      // Dirty / missing gitDirty rejected
      assert.match(res.markdown, /\| `MSG-01` \| .* \| `M2: NOT_VERIFIED` \| evidence manifest recorded dirty working tree \(gitDirty=true\)/)
      assert.match(res.markdown, /\| `MSG-03` \| .* \| `M2: NOT_VERIFIED` \| evidence manifest missing clean-tree attestation \(gitDirty!==false\)/)

      // PASS count = PROV-02, ORG-01, ORG-02, ORG-03, COMP-01 (5 total; COMP-02/01 supplementary are NOT counted)
      assert.equal(res.counts.PASS, 5)
      assert.equal(res.counts.OUT_OF_M2_SCOPE, 1)
      assert.doesNotMatch(res.markdown, /outside L5 ownership/i)

      // Reverse-direction negative controls:
      // (a) COMP-01 with frozen PASS + COMP-02 PASS + COMP-03 {apiRangeRefused:true} ONLY (no host matrix) -> COMP-01 NOT_VERIFIED, COMP-03 PASS
      // (b) PROV-02 with isolated l3-interrupt-resume probe only -> PROV-02 NOT_VERIFIED
      // (c) REC-02 with missing externalDeliveries -> REC-02 NOT_VERIFIED
      const evNeg = join(tmp, 'artifacts/evidence-neg')
      const writeNeg = (testId, runId, extra) => {
        mkdirSync(join(evNeg, testId, runId), { recursive: true })
        writeFileSync(
          join(evNeg, testId, runId, 'manifest.json'),
          JSON.stringify({
            requirement: 'R07',
            test: testId,
            status: 'PASS',
            mode: 'deterministic',
            command: 'corepack pnpm test:compat',
            conductableCommit: sha,
            gitDirty: false,
            versions: { node: '24.21.0' },
            ...extra,
          }),
        )
      }
      writeNeg('COMP-01', '2027-01-01T19-33-50Z', { actual: { devRoundTripStatus: 'PASS' } })
      writeNeg('COMP-02', '2027-01-01T19-33-51Z', { actual: { browserSafe: true } })
      writeNeg('COMP-03', '2027-01-01T19-33-48Z', { actual: { apiRangeRefused: true } })
      writeNeg('PROV-02', '2027-01-01T19-40-43Z-l3-interrupt-resume', {
        requirement: 'R01',
        mode: 'real',
        command: 'pnpm test:probes tests/probes/codex/l3-interrupt-resume.test.ts',
        actual: {
          createAccepted: true,
          detachAccepted: true,
          resumeAccepted: true,
          interruptAccepted: true,
          interruptOutcome: 'interrupted',
        },
      })
      writeNeg('REC-02', '2027-01-01T19-34-55Z', {
        requirement: 'R08',
        mode: 'scripted',
        command: 'pnpm test:host',
        actual: {
          rotatedEpoch: 2,
          staleApprovalStatus: 'rejected',
          deliveryStateBoot2: 'IN_DOUBT',
          gatedSideEffects: 0,
          preMigrationBackup: true,
          crashPoints: 3,
          deterministicNoResend: true,
        },
      })
      const negRes = generateM2Evidence({ repoRoot: tmp, evidenceDir: evNeg, candidateSha: sha })
      assert.match(negRes.markdown, /\| `COMP-01` \| .* \| `M2: NOT_VERIFIED` \| proven: none; missing: host support matrix alignment/)
      assert.match(negRes.markdown, /\| `COMP-03` \| .* \| `M2: PASS` \|/)
      assert.match(negRes.markdown, /\| `PROV-02` \| .* \| `M2: NOT_VERIFIED` \| proven: session lifecycle \(create, detach\/resume, interrupt\); missing: active tool communications, approval round trip, native session history\/restart persistence \|/)
      assert.match(negRes.markdown, /\| `REC-02` \| .* \| `M2: NOT_VERIFIED` \| .*missing: IN_DOUBT side-effect count on SIGKILL crash \|/)

      // Failing-browser negative control: COMP-02 FAIL + full host matrix COMP-03 PASS ->
      // COMP-01 counted row claims ONLY host support matrix alignment (never browser), while supplementary browser row is NOT_VERIFIED (status=FAIL)
      const evFailBrowser = join(tmp, 'artifacts/evidence-fail-browser')
      const writeFb = (testId, runId, extra) => {
        mkdirSync(join(evFailBrowser, testId, runId), { recursive: true })
        writeFileSync(
          join(evFailBrowser, testId, runId, 'manifest.json'),
          JSON.stringify({
            requirement: 'R07',
            test: testId,
            status: 'PASS',
            mode: 'deterministic',
            command: 'corepack pnpm test:compat',
            conductableCommit: sha,
            gitDirty: false,
            versions: { node: '24.21.0' },
            ...extra,
          }),
        )
      }
      writeFb('COMP-02', '2027-01-01T19-33-51Z', { status: 'FAIL', actual: { passedCases: 1, expectedCases: 2 } })
      writeFb('COMP-03', '2027-01-01T19-33-48Z', {
        actual: {
          passedCases: 15,
          dshCliChecked: true,
          detectedDshCliVersion: '0.4.1-alpha.1',
          detectedCordisVersion: '4.3.1-alpha.1',
        },
      })
      const fbRes = generateM2Evidence({ repoRoot: tmp, evidenceDir: evFailBrowser, candidateSha: sha })
      assert.match(fbRes.markdown, /\| Host support matrix alignment \| `COMP-01` \| .*COMP-03.* \| `M2: PASS` \|/)
      assert.match(fbRes.markdown, /Public `@conductable\/api-v1` browser safety and declaration portability \| .*COMP-02.* \| `Supplementary: NOT_VERIFIED` \| informational only \(status=FAIL/)
      assert.equal(
        fbRes.markdown
          .split(/\r?\n/)
          .some((line) => line.includes('`M2: PASS`') && /browser/i.test(line)),
        false,
        'no counted M2: PASS row may claim browser compatibility',
      )

      // Major 3 canary: local path in versions.sdk MUST fail public-safety validation on evidence-index.md
      writeM('ORG-02', '2027-01-01T19-33-59Z', {
        command: 'pnpm test:contract',
        versions: { node: '24.21.0', sdk: '/Users/example/test-sdk' },
      })
      assert.throws(
        () => generateM2Evidence({ repoRoot: tmp, evidenceDir: evDir, candidateSha: sha }),
        /Public-safety check failed for docs\/delivery\/evidence-index\.md/,
      )

      // Live-adapter rename-bypass regression (Codex3 Major 1):
      // git mv scripts/run-suite.mjs docs/delivery/old.mjs MUST NOT carry evidence across the removal,
      // while a pure docs/delivery/ edit DOES carry evidence.
      const { collectAcceptedCandidateShas } = await import('./index.mjs')
      const renameTmp = mkdtempSync(join(tmpdir(), 'ic-build-rename-bypass-'))
      try {
        runGit(['init', '-b', 'main'], renameTmp)
        mkdirSync(join(renameTmp, 'scripts'), { recursive: true })
        mkdirSync(join(renameTmp, 'docs/delivery'), { recursive: true })
        writeFileSync(join(renameTmp, 'scripts/run-suite.mjs'), '// code\n')
        writeFileSync(join(renameTmp, 'docs/delivery/M2-evidence.md'), 'v1\n')
        runGit(['add', '.'], renameTmp)
        runGit(['commit', '-m', 'init'], renameTmp)
        const baseSha = runGit(['rev-parse', 'HEAD'], renameTmp)

        // Positive control: pure docs/delivery edit carries baseSha
        writeFileSync(join(renameTmp, 'docs/delivery/M2-evidence.md'), 'v2\n')
        runGit(['add', 'docs/delivery/M2-evidence.md'], renameTmp)
        runGit(['commit', '-m', 'docs: refresh M2-evidence'], renameTmp)
        const docOnlySha = runGit(['rev-parse', 'HEAD'], renameTmp)
        const liveRenameAdapter = createLiveIcAdapter({ repo: 'windingwind/conductable', repoRoot: renameTmp })
        assert.deepEqual(collectAcceptedCandidateShas(liveRenameAdapter, docOnlySha), [docOnlySha, baseSha])

        // Negative control: git mv from scripts/ into docs/delivery/ MUST stop at renameSha
        runGit(['mv', 'scripts/run-suite.mjs', 'docs/delivery/old.mjs'], renameTmp)
        runGit(['commit', '-m', 'chore: move script into docs/delivery'], renameTmp)
        const renameSha = runGit(['rev-parse', 'HEAD'], renameTmp)
        assert.deepEqual(collectAcceptedCandidateShas(liveRenameAdapter, renameSha), [renameSha])
      } finally {
        rmSync(renameTmp, { recursive: true, force: true })
      }

      // Major 5: tools/ic-build changes MUST NOT be treated as delivery-only reuse
      const mockAdapter = {
        getParents: (s) => (s === 'head2' ? ['head1'] : s === 'head1' ? ['base0'] : []),
        listChangedFiles: (from, to) =>
          from === 'head1' && to === 'head2'
            ? ['docs/delivery/M2-evidence.md']
            : from === 'base0' && to === 'head1'
              ? ['tools/ic-build/index.mjs', 'docs/delivery/M2-evidence.md']
              : [],
      }
      assert.deepEqual(collectAcceptedCandidateShas(mockAdapter, 'head2'), ['head2', 'head1'])

      // Major 4 helper check: scripts/lib/evidence.mjs isGitDirty on clean vs dirty temp git repo
      const { isGitDirty } = await import('../../scripts/lib/evidence.mjs')
      const gitTmp = mkdtempSync(join(tmpdir(), 'ic-build-dirty-check-'))
      try {
        runGit(['init', '-b', 'main'], gitTmp)
        writeFileSync(join(gitTmp, '.gitignore'), 'artifacts/\n')
        writeFileSync(join(gitTmp, 'tracked.txt'), 'clean\n')
        runGit(['add', '.'], gitTmp)
        runGit(['commit', '-m', 'init'], gitTmp)
        mkdirSync(join(gitTmp, 'artifacts/evidence'), { recursive: true })
        writeFileSync(join(gitTmp, 'artifacts/evidence/ignored.json'), '{}')
        assert.equal(isGitDirty(gitTmp), false, 'gitignored artifacts must not mark tree dirty')
        writeFileSync(join(gitTmp, 'tracked.txt'), 'dirty\n')
        assert.equal(isGitDirty(gitTmp), true, 'modified tracked file must mark tree dirty')
      } finally {
        rmSync(gitTmp, { recursive: true, force: true })
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('includes gate-adjacent paths (scripts/run-suite.mjs, scripts/lib/suite-runner.mjs, tools/merge-pr/) in D300b gateChanges', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ic-build-gate-paths-'))
    try {
      runGit(['init', '-b', 'main'], tmp)
      writeFileSync(join(tmp, 'README.md'), 'init\n')
      runGit(['add', '.'], tmp)
      runGit(['commit', '-m', 'init'], tmp)
      const mainSha = runGit(['rev-parse', 'HEAD'], tmp)

      mkdirSync(join(tmp, 'scripts/lib'), { recursive: true })
      mkdirSync(join(tmp, 'tools/merge-pr'), { recursive: true })
      writeFileSync(join(tmp, 'scripts/run-suite.mjs'), '// suite runner\n')
      runGit(['add', '.'], tmp)
      runGit(['commit', '-m', 'test: suite runner gate (#95)'], tmp)
      writeFileSync(join(tmp, 'tools/merge-pr/batch.mjs'), '// host-skip\n')
      runGit(['add', '.'], tmp)
      runGit(['commit', '-m', 'tools(merge-pr): host-skip handling (#77)'], tmp)
      const intSha = runGit(['rev-parse', 'HEAD'], tmp)

      const adapter = createLiveIcAdapter({ repo: 'windingwind/conductable', repoRoot: tmp })
      const changes = adapter.listGateChangeCommits(mainSha, intSha)
      assert.deepEqual(
        changes.map((c) => c.prNumber),
        ['77', '95'],
      )
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
  it('Wave-2 mode renders all 18 W2 rows (incl. E04-feishu), enforces new W2 evidence IDs/subcriteria, uses ic/w2-<date>, and keeps M2 byte-identical', async () => {
    const { generateW2Evidence, runW2IcBuild } = await import('./w2.mjs')
    const tmp = mkdtempSync(join(tmpdir(), 'ic-build-w2-'))
    const evDir = join(tmp, 'artifacts/evidence')
    try {
      // Seed all R01..R08 requirements matching the real repo
      mkdirSync(join(tmp, 'requirements'), { recursive: true })
      mkdirSync(join(tmp, 'docs/assumptions'), { recursive: true })
      mkdirSync(join(tmp, 'tests'), { recursive: true })
      writeFileSync(join(tmp, 'requirements/R01.yaml'), 'id: R01\ntitle: "Providers"\nacceptance_tests: [PROV-01, PROV-02, PROV-03, E01]\n')
      writeFileSync(join(tmp, 'requirements/R02.yaml'), 'id: R02\ntitle: "Organization"\nacceptance_tests: [ORG-01, ORG-02, ORG-03, AUTH-01, AUTH-02, AUTH-03, E03]\n')
      writeFileSync(join(tmp, 'requirements/R03.yaml'), 'id: R03\ntitle: "Messaging"\nacceptance_tests: [MSG-01, MSG-02, MSG-03, E02]\n')
      writeFileSync(join(tmp, 'requirements/R04.yaml'), 'id: R04\ntitle: "Tasks"\nacceptance_tests: [TASK-01, TASK-02, TASK-03, E03]\n')
      writeFileSync(join(tmp, 'requirements/R05.yaml'), 'id: R05\ntitle: "Decisions"\nacceptance_tests: [DEC-01, DEC-02, DEC-03, E04]\n')
      writeFileSync(join(tmp, 'requirements/R06.yaml'), 'id: R06\ntitle: "Endpoints"\nacceptance_tests: [AUTH-02, E04, E04-channels, E06]\n')
      writeFileSync(join(tmp, 'requirements/R07.yaml'), 'id: R07\ntitle: "API & Extensibility"\nacceptance_tests: [EXT-01, EXT-02, COMP-01, COMP-02, COMP-03, E06, E07]\n')
      writeFileSync(join(tmp, 'requirements/R08.yaml'), 'id: R08\ntitle: "Recovery & Gates"\nacceptance_tests: [REC-01, REC-02, AUTH-01, AUTH-02, AUTH-03, E01, E02, E03, E04, E05, E06, E07, INSTALL-01]\n')
      writeFileSync(join(tmp, 'docs/assumptions.md'), '# Assumptions\n')
      writeFileSync(join(tmp, 'tests/suites.json'), JSON.stringify({ unit: ['packages/*/src/**/*.test.ts'] }))
      writeFileSync(join(tmp, 'tests/pending-gates.json'), '[]\n')

      const sha = '389ddda000000000000000000000000000000000'
      const writeM = (testId, runId, extra) => {
        mkdirSync(join(evDir, testId, runId), { recursive: true })
        writeFileSync(
          join(evDir, testId, runId, 'manifest.json'),
          JSON.stringify({
            requirement: 'R07',
            test: testId,
            status: 'PASS',
            mode: 'deterministic',
            command: 'corepack pnpm test:compat',
            conductableCommit: sha,
            gitDirty: false,
            versions: { node: '24.21.0' },
            ...extra,
          }),
        )
      }

      // 1. M2 golden byte-identity check: compare against pinned pre-W2 M2 golden header & row bytes
      const m2MiniTmp = mkdtempSync(join(tmpdir(), 'ic-build-m2-golden-'))
      try {
        mkdirSync(join(m2MiniTmp, 'requirements'), { recursive: true })
        writeFileSync(
          join(m2MiniTmp, 'requirements/R07.yaml'),
          'id: R07\ntitle: "Compatibility"\nacceptance_tests: [COMP-01, COMP-02]\n',
        )
        const m2GoldenActual = generateM2Evidence({
          repoRoot: m2MiniTmp,
          evidenceDir: join(m2MiniTmp, 'artifacts/evidence'),
          candidateSha: sha,
        })
        const expectedM2Golden = [
          '# M2 Integration Candidate — Acceptance Evidence',
          '',
          'Generated deterministically by `node tools/ic-build/cli.mjs` for `integration/m2`.',
          '',
          '- Evidence index: [evidence-index.md](evidence-index.md)',
          '- Row states: `M2: PASS` | `M2: NOT_VERIFIED` | `Out of M2 scope (wave 2)`',
          '- Per-row mode rule (spec p.36): live-harness criteria (`PROV-01`, `PROV-02`, `PROV-03`, `MSG-03`) accept only `mode=real` (or `real-l3`) with live credentials; contract, security, and compatibility criteria (`ORG-*`, `AUTH-*`, `MSG-01`, `MSG-02`, `COMP-*`) accept only `mode=deterministic`; host-recovery criteria (`REC-01`, `REC-02`) accept `mode=scripted` or `mode=real` (`real-l3`). `mode=fake` is never accepted for `M2: PASS`.',
          '- Provenance and completeness rules: every `M2: PASS` requires a clean-tree manifest (`gitDirty=false`) whose `conductableCommit` matches the candidate (or an ancestor separated only by `docs/delivery/**` commits), zero same-commit `FAIL` runs for that test ID (any failed same-commit run forces `M2: NOT_VERIFIED` and cites the failed run), and full criterion coverage (partial coverage renders as `M2: NOT_VERIFIED` naming what is proven vs missing).',
          '- Wave-2 criteria are listed explicitly as `Out of M2 scope (wave 2)` and never counted as a pass. Any non-passing M2 outcome (`FAIL`, `BLOCKED`, `NOT_APPLICABLE`, dirty tree, stale commit, failed same-commit attempt, missing required mode, incomplete criterion coverage, or missing manifest) renders as `M2: NOT_VERIFIED` with the reason in Notes.',
          '',
          '## R07: Compatibility',
          '',
          '| Acceptance Criterion | Test ID | Command | Latest Artifact | Status | Notes / Reason |',
          '| --- | --- | --- | --- | --- | --- |',
          '| Host support matrix alignment | `COMP-01` | `pnpm test:compat` | — | `M2: NOT_VERIFIED` | pending host support matrix evidence manifest (L6) |',
          '| Frozen RC tarball compatibility without recompilation | `COMP-02` | `pnpm test:compat` | — | `Out of M2 scope (wave 2)` | awaiting first frozen RC candidate tarballs (R1 gate) |',
          '',
          '## Known limits',
          '',
          'Trade-offs recorded in `docs/assumptions.md` and `docs/assumptions/L*.md`:',
          '',
          '| ID | Trade-off / Known Limit | Alternative Rejected | Source |',
          '| --- | --- | --- | --- |',
          '| _none_ | — | — | — |',
          '',
        ].join('\n')
        assert.equal(m2GoldenActual.markdown, expectedM2Golden)
      } finally {
        rmSync(m2MiniTmp, { recursive: true, force: true })
      }

      // 2. Populate W2 manifests: COMP-01 (host matrix), COMP-02 (frozen RC), COMP-02-SURFACE (supplementary),
      //    COMP-03 (complete), PROV-03 (with deferResume correlated_resume), MSG-02, REC-02, REC-01, DEC-03
      writeM('COMP-01', '2027-01-02T00-00-01Z', {
        actual: {
          passedCases: 15,
          dshCliChecked: true,
          detectedDshCliVersion: '0.4.1-alpha.1',
          detectedCordisVersion: '4.3.1-alpha.1',
        },
      })
      writeM('COMP-02-SURFACE', '2027-01-02T00-00-01Z-surface', {
        actual: {
          sourceMode: 'packed-tarball',
          browserBundleVerified: true,
          dtsStrictBundlerVerified: true,
          deepImportsRejected: true,
        },
      })
      writeM('COMP-03', '2027-01-02T00-00-02Z-api-range', {
        actual: {
          apiRangeRefused: true,
          incompatibleApiRangeRejected: true,
          providerTooOldRejected: true,
          providerTooNewRejected: true,
          providerCompatibleRegistered: true,
          providerNoPartialRegistration: true,
          policyTooOldRejected: true,
          policyTooNewRejected: true,
          policyCompatibleRegistered: true,
          policyNoPartialRegistration: true,
        },
      })
      writeM('PROV-03', '2027-01-02T00-00-03Z-smoke', {
        requirement: 'R01',
        mode: 'real',
        command: 'pnpm test:smoke:claude',
        actual: {
          smokePassed: true,
          interruptVerified: true,
          resumeVerified: true,
          approvalVerified: true,
          reservedRestartVerified: true,
          memoryRecallVerified: true,
        },
      })
      writeM('PROV-03', '2027-01-02T00-00-04Z-defer-resume', {
        requirement: 'R01',
        mode: 'real',
        command: 'pnpm test:probes tests/probes/claude/prov-03.probes.test.ts',
        actual: {
          deferResume: {
            supported: true,
            outcome: 'correlated_resume',
            observedBehavior: 'correlated resume',
            deferredToolUseId: 'toolu_1',
            resumedToolUseId: 'toolu_1',
            correlated: true,
            fileWrittenBeforeResume: false,
            fileWrittenAfterResume: true,
          },
        },
      })
      writeM('MSG-02', '2027-01-02T00-00-05Z-l5', {
        requirement: 'R03',
        command: 'pnpm test:contract',
        actual: { inDoubtPreserved: true, batchSettledPerMember: true, reconciledIsolatedCount: 1 },
      })
      writeM('MSG-02', '2027-01-02T00-00-06Z-wakeup-limits', {
        requirement: 'R03',
        command: 'pnpm test:contract',
        actual: { cooldownVerified: true, hopLimitVerified: true, budgetVerified: true },
      })
      writeM('COMP-02', '2027-01-02T00-00-01Z-frozen', {
        expected: { isRealFrozenRc: true, usedRetainedFrozenArtifacts: true, unmodifiedConsumerMatches: true },
        actual: { unmodifiedConsumerMatches: true, frozenExamplesRunnableVerified: true },
      })
      writeM('REC-01', '2027-01-02T00-00-07Z', {
        requirement: 'R08',
        mode: 'scripted',
        command: 'pnpm test:host tests/host/recovery/rec-01-restart-order.test.ts',
        actual: {
          observedOrder: [
            'migration-backup',
            'identity-grants',
            'provider-register-fence',
            'native-snapshot-reconcile',
            'outbox',
            'automation',
          ],
          generationFenced: true,
          staleApprovalStatus: 'rejected',
          gatedSideEffects: 0,
          stage5OutboxBarrier: true,
        },
      })
      writeM('REC-02', '2027-01-02T00-00-08Z', {
        requirement: 'R08',
        mode: 'scripted',
        command: 'pnpm test:host tests/host/recovery/rec-02-crash-in-doubt.test.ts',
        actual: {
          preMigrationBackup: {
            backupCreated: true,
            backupFileMode: '0600',
            backupIntegrityOk: true,
            backupSeededRowsIntact: true,
            liveIntegrityOk: true,
            liveSeededRowsIntact: true,
          },
          crashBeforeOutboxWrite: {
            boot1BarrierHitBeforeOutboxInsert: true,
            sqliteIntegrityOk: true,
            sqliteMessagesBeforeRetry: 0,
            sqliteDeliveriesBeforeRetry: 0,
            sqliteOutboxBeforeRetry: 0,
            externalDeliveriesBeforeRetry: 0,
            retryDeliveryState: 'delivered',
            externalDeliveriesAfterRetry: 1,
          },
          crashAfterWriteBeforeTransport: {
            sqliteIntegrityOk: true,
            deliveryStateBoot1: 'accepted',
            deliveryStateBoot2: 'delivered',
            externalDeliveriesBoot1: 0,
            externalDeliveriesBoot2: 1,
          },
          crashAfterTransportBeforeAck: {
            sqliteIntegrityOk: true,
            rotatedEpoch: 2,
            staleApprovalStatus: 'rejected',
            deliveryStateBoot2: 'IN_DOUBT',
            externalDeliveries: 1,
            gatedSideEffects: 0,
            reconcileObserved: true,
            sentinelDeliveries: 1,
          },
        },
      })
      writeM('DEC-03', '2027-01-02T00-00-09Z', {
        requirement: 'R05',
        mode: 'real',
        command: 'pnpm test:probes',
        actual: {
          openedDecisionCount: 1,
          decisionBound: true,
          staleDigestConflict: true,
          bridgeAppliedCount: 1,
          fileContentMatches: true,
          crossProviderDigestAligned: true,
        },
      })
      // Negative control: E01 with mode="real" but missing credentialsPresent/models/log/trace & fallback fake command -> W2: NOT_VERIFIED
      writeM('E01', '2027-01-02T00-00-09Z', {
        requirement: 'R01',
        mode: 'real',
        command: 'pnpm test:e2e:fake',
        actual: {},
      })
      // Negative control: E04-feishu two-run sequence (older ineligible companion with all flags true +
      // newer live-eligible primary with actual={}) -> MUST stay W2: NOT_VERIFIED (companion filtered out)
      writeM('E04-feishu', '2027-01-02T00-00-05Z-ineligible', {
        requirement: 'R06',
        mode: 'real',
        command: 'pnpm test:e2e:fake',
        actual: {
          distinctHumanRoutingVerified: true,
          cardCallbackVerified: true,
          groupImpersonationRefused: true,
          fourSecretIsolationVerified: true,
        },
      })
      writeM('E04-feishu', '2027-01-02T00-00-10Z', {
        requirement: 'R06',
        mode: 'real',
        command: 'pnpm test:smoke:channels -- feishu',
        credentialsPresent: true,
        models: [{ provider: 'dsh', modelId: 'DeepSeek-V4.1-Flash', kind: 'real' }],
        logFile: 'redacted.log',
        traceFile: 'trace.jsonl',
        traceCount: 1,
        actual: {},
      })
      writeFileSync(join(evDir, 'E04-feishu/2027-01-02T00-00-10Z/redacted.log'), 'ok\n')
      writeFileSync(join(evDir, 'E04-feishu/2027-01-02T00-00-10Z/trace.jsonl'), '{"event":"feishu"}\n')

      const w2Res = generateW2Evidence({ repoRoot: tmp, evidenceDir: evDir, candidateSha: sha })
      // All 8 newly-wired W2 IDs pass with affirmative subcriteria, each reading strictly from its own manifest dir
      assert.match(w2Res.markdown, /\| Host support matrix alignment \| `COMP-01` \| .*artifacts\/evidence\/COMP-01\/.* \| `W2: PASS` \|/)
      assert.match(w2Res.markdown, /\| Frozen RC tarball compatibility without recompilation \| `COMP-02` \| .*artifacts\/evidence\/COMP-02\/.* \| `W2: PASS` \|/)
      assert.match(w2Res.markdown, /\| API-range negotiation rejects incompatible versions cleanly \| `COMP-03` \| .*artifacts\/evidence\/COMP-03\/.* \| `W2: PASS` \|/)
      assert.match(w2Res.markdown, /Public `@conductable\/api-v1` packed-tarball browser safety.*artifacts\/evidence\/COMP-02-SURFACE\/.* \| `Supplementary: PASS` \|/)
      assert.match(w2Res.markdown, /\| API-range negotiation rejects incompatible versions cleanly \| `COMP-03` \| .*COMP-03.* \| `W2: PASS` \|/)
      assert.match(w2Res.markdown, /\| Real Claude Code provider.* \| `PROV-03` \| .* \| `W2: PASS` \|/)
      assert.match(w2Res.markdown, /\| Wakeup batching.* \| `MSG-02` \| .* \| `W2: PASS` \|/)
      assert.match(w2Res.markdown, /\| Real DSH host restart recovery order.* \| `REC-01` \| .* \| `W2: PASS` \|/)
      assert.match(w2Res.markdown, /\| Pre-migration SQLite backup.* \| `REC-02` \| .* \| `W2: PASS` \|/)
      assert.match(w2Res.markdown, /\| Decision bound to live native request ID.* \| `DEC-03` \| .* \| `W2: PASS` \|/)
      // E01 without live credentials/models/trace stays W2: NOT_VERIFIED
      assert.match(w2Res.markdown, /\| `E01` \| .* \| `W2: NOT_VERIFIED` \| live scenario eligibility failed \(ADR-0008 §6\); missing: credentialsPresent=true, real models\[\] \(provider \+ modelId\), positive integer traceCount, logFile missing, traceFile missing, non-fake live command \|/)
      // E04-feishu with empty actual={} stays W2: NOT_VERIFIED naming all 3 ADR-0013 §A.7 controls
      assert.match(w2Res.markdown, /\| Real Feishu\/Lark channel adapter.* \| `E04-feishu` \| .* \| `W2: NOT_VERIFIED` \| proven: none; missing: distinct human routing and verified card callbacks, group-impersonation refusal, four-secret isolation \|/)
      assert.equal(w2Res.counts.PASS, 8)
      // Total rows = 47 M2 rows + 1 E04-feishu = 48 rows
      assert.equal(w2Res.rowCount, 48)

      // Negative controls for all 6 reviewer findings:
      const evW2Neg = join(tmp, 'artifacts/evidence-w2-neg')
      const writeW2Neg = (testId, runId, extra) => {
        mkdirSync(join(evW2Neg, testId, runId), { recursive: true })
        writeFileSync(
          join(evW2Neg, testId, runId, 'manifest.json'),
          JSON.stringify({
            requirement: 'R08',
            test: testId,
            status: 'PASS',
            mode: 'scripted',
            command: 'pnpm test:host',
            conductableCommit: sha,
            gitDirty: false,
            versions: { node: '24.21.0' },
            ...extra,
          }),
        )
      }
      // (a) PROV-03 with expired_fail_safe + legacy deferExercised=true MUST stay W2: NOT_VERIFIED
      writeW2Neg('PROV-03', '2027-01-02T00-00-20Z-defer', {
        requirement: 'R01',
        mode: 'real',
        command: 'pnpm test:probes',
        actual: {
          smokePassed: true,
          interruptVerified: true,
          resumeVerified: true,
          approvalVerified: true,
          reservedRestartVerified: true,
          memoryRecallVerified: true,
          deferExercised: true,
          deferResume: { supported: false, outcome: 'expired_fail_safe', correlated: false, fileWrittenBeforeResume: false, fileWrittenAfterResume: false },
        },
      })
      // (b) REC-01 with reversed order + staleStatus='accepted' MUST stay W2: NOT_VERIFIED
      writeW2Neg('REC-01', '2027-01-02T00-00-21Z', {
        actual: {
          observedOrder: ['automation', 'outbox', 'native-snapshot-reconcile', 'provider-register-fence', 'identity-grants', 'migration-backup'],
          startupOrderVerified: true,
          generationFenced: true,
          staleStatus: 'accepted',
          gatedSideEffects: 0,
          stage5OutboxBarrier: true,
        },
      })
      // (c) REC-02 with bare preMigrationBackup=true, CP1 afterRetry=2, CP2 1->2 MUST stay W2: NOT_VERIFIED
      writeW2Neg('REC-02', '2027-01-02T00-00-22Z', {
        actual: {
          preMigrationBackup: true,
          crashBeforeOutboxWrite: { boot1BarrierHitBeforeOutboxInsert: true, sqliteIntegrityOk: true, externalDeliveriesAfterRetry: 2 },
          crashAfterWriteBeforeTransport: { sqliteIntegrityOk: true, externalDeliveriesBoot1: 1, externalDeliveriesBoot2: 2 },
          crashAfterTransportBeforeAck: { sqliteIntegrityOk: true, rotatedEpoch: 2, staleApprovalStatus: 'rejected', deliveryStateBoot2: 'IN_DOUBT', externalDeliveries: 1, gatedSideEffects: 0, reconcileObserved: true, sentinelDeliveries: 1 },
        },
      })
      // (d) DEC-03 with openedDecisionCount=1 and decisionBound=false MUST stay W2: NOT_VERIFIED
      writeW2Neg('DEC-03', '2027-01-02T00-00-23Z', {
        requirement: 'R05',
        mode: 'real',
        actual: { openedDecisionCount: 1, decisionBound: false, staleDigestConflict: true, bridgeAppliedCount: 1, fileContentMatches: true, crossProviderDigestAligned: true },
      })
      // (e) COMP-02 contradictory fixture: expected true but actual.usedRetainedFrozenArtifacts=false MUST stay W2: NOT_VERIFIED
      writeW2Neg('COMP-02', '2027-01-02T00-00-24Z', {
        requirement: 'R07',
        mode: 'deterministic',
        expected: { isRealFrozenRc: true, usedRetainedFrozenArtifacts: true },
        actual: { usedRetainedFrozenArtifacts: false, unmodifiedConsumerMatches: true, frozenExamplesRunnableVerified: true },
      })
      // (f) REC-01 with exact order, generationFenced=false + providerOwnershipRestored=true MUST stay W2: NOT_VERIFIED
      writeW2Neg('REC-01', '2027-01-02T00-00-25Z', {
        actual: {
          observedOrder: [
            'migration-backup',
            'identity-grants',
            'provider-register-fence',
            'native-snapshot-reconcile',
            'outbox',
            'automation',
          ],
          generationFenced: false,
          providerOwnershipRestored: true,
          staleApprovalStatus: 'rejected',
          gatedSideEffects: 0,
          stage5OutboxBarrier: true,
        },
      })
      // (g) E01 with mode="real-l3" rejected (strict real-only), and E02 with deleted trace.jsonl on disk rejected
      writeW2Neg('E01', '2027-01-02T00-00-26Z', {
        requirement: 'R01',
        mode: 'real-l3',
        command: 'pnpm test:probes',
        credentialsPresent: true,
        models: [{ provider: 'dsh', modelId: 'DeepSeek-V4.1-Flash', kind: 'real' }],
        logFile: 'redacted.log',
        traceFile: 'trace.jsonl',
        traceCount: 1,
      })
      writeW2Neg('E02', '2027-01-02T00-00-27Z', {
        requirement: 'R03',
        mode: 'real',
        command: 'pnpm test:probes',
        credentialsPresent: true,
        models: [{ provider: 'dsh', modelId: 'DeepSeek-V4.1-Flash', kind: 'real' }],
        logFile: 'redacted.log',
        traceFile: 'trace.jsonl',
        traceCount: 1,
      })
      writeFileSync(join(evW2Neg, 'E02/2027-01-02T00-00-27Z/redacted.log'), 'log present\n')

      const w2Neg = generateW2Evidence({ repoRoot: tmp, evidenceDir: evW2Neg, candidateSha: sha })
      assert.match(w2Neg.markdown, /\| `PROV-03` \| .* \| `W2: NOT_VERIFIED` \| .*missing: defer\/resume \(PreToolUse defer across restart\) \|/)
      assert.match(w2Neg.markdown, /\| `REC-01` \| .* \| `W2: NOT_VERIFIED` \| .*missing: generation fencing and stale-approval rejection \|/)
      assert.match(w2Neg.markdown, /\| `REC-02` \| .* \| `W2: NOT_VERIFIED` \| .*missing: pre-migration SQLite backup.*crash point 1.*crash point 2.* \|/)
      assert.match(w2Neg.markdown, /\| `DEC-03` \| .* \| `W2: NOT_VERIFIED` \| .*missing: decision bound to nativeRequestId, actionDigest, and sessionGeneration \|/)
      assert.match(w2Neg.markdown, /\| `COMP-02` \| .* \| `W2: NOT_VERIFIED` \| .*missing: real frozen RC baseline with retained artifacts, matching unmodified consumer, and runnable frozen examples \(same run\) \|/)
      assert.match(w2Neg.markdown, /\| `E01` \| .* \| `W2: NOT_VERIFIED` \| manifest mode "real-l3" at 389ddda is not in accepted modes \[real\] for E01 \|/)
      assert.match(w2Neg.markdown, /\| `E02` \| .* \| `W2: NOT_VERIFIED` \| live scenario eligibility failed \(ADR-0008 §6\); missing: traceFile not found on disk \|/)

      // (h) traceCount type-coercion negative controls (true, "1", [1]) vs numeric 1 positive control
      for (const badTraceCount of [true, '1', [1]]) {
        const tcDir = join(tmp, `artifacts/evidence-tc-${typeof badTraceCount}-${Array.isArray(badTraceCount) ? 'arr' : String(badTraceCount)}`)
        const runDir = join(tcDir, 'E01/2027-01-02T00-00-30Z')
        mkdirSync(runDir, { recursive: true })
        writeFileSync(join(runDir, 'redacted.log'), 'log\n')
        writeFileSync(join(runDir, 'trace.jsonl'), '{"ev":1}\n')
        writeFileSync(
          join(runDir, 'manifest.json'),
          JSON.stringify({
            requirement: 'R01',
            test: 'E01',
            status: 'PASS',
            mode: 'real',
            command: 'pnpm test:probes',
            conductableCommit: sha,
            gitDirty: false,
            credentialsPresent: true,
            models: [{ provider: 'dsh', modelId: 'DeepSeek-V4.1-Flash', kind: 'real' }],
            logFile: 'redacted.log',
            traceFile: 'trace.jsonl',
            traceCount: badTraceCount,
            versions: { node: '24.21.0' },
          }),
        )
        const tcRes = generateW2Evidence({ repoRoot: tmp, evidenceDir: tcDir, candidateSha: sha })
        assert.match(
          tcRes.markdown,
          /\| `E01` \| .* \| `W2: NOT_VERIFIED` \| live scenario eligibility failed \(ADR-0008 §6\); missing: positive integer traceCount \|/,
          `traceCount=${JSON.stringify(badTraceCount)} must be rejected`,
        )
      }
      const tcOkDir = join(tmp, 'artifacts/evidence-tc-ok')
      const tcOkRunDir = join(tcOkDir, 'E01/2027-01-02T00-00-31Z')
      mkdirSync(tcOkRunDir, { recursive: true })
      writeFileSync(join(tcOkRunDir, 'redacted.log'), 'log\n')
      writeFileSync(join(tcOkRunDir, 'trace.jsonl'), '{"ev":1}\n')
      writeFileSync(
        join(tcOkRunDir, 'manifest.json'),
        JSON.stringify({
          requirement: 'R01',
          test: 'E01',
          status: 'PASS',
          mode: 'real',
          command: 'pnpm test:probes',
          conductableCommit: sha,
          gitDirty: false,
          credentialsPresent: true,
          models: [{ provider: 'dsh', modelId: 'DeepSeek-V4.1-Flash', kind: 'real' }],
          logFile: 'redacted.log',
          traceFile: 'trace.jsonl',
          traceCount: 1,
          actual: {
            dshSessionCreated: true,
            codexSessionCreated: true,
            claudeSessionCreated: true,
            providerReloadedOrUninstalled: true,
            otherOwnersUnaffected: true,
            postLifecycleTurnsCompleted: 3,
            liveProvidersCompleted: 3,
          },
          versions: { node: '24.21.0' },
        }),
      )
      const tcOkRes = generateW2Evidence({ repoRoot: tmp, evidenceDir: tcOkDir, candidateSha: sha })
      assert.match(tcOkRes.markdown, /\| `E01` \| .* \| `W2: PASS` \|/)

      // 3. runW2IcBuild dry-run creates ic/w2-20270102 branch name, writes W2-evidence.md + pr-body.md, pushes nothing
      const bareDir = join(tmp, 'origin.git')
      const workDir = join(tmp, 'repo')
      const outDir = join(tmp, 'out-w2')
      mkdirSync(bareDir, { recursive: true })
      runGit(['init', '--bare', '-b', 'main'], bareDir)
      runGit(['clone', bareDir, workDir], tmp)
      runGit(['checkout', '-b', 'main'], workDir)
      seedMiniRepo(workDir)
      runGit(['add', '.'], workDir)
      runGit(['commit', '-m', 'init main'], workDir)
      runGit(['push', '-u', 'origin', 'main'], workDir)
      runGit(['checkout', '-b', 'integration/w2'], workDir)
      writeFileSync(join(workDir, 'w2-feature.txt'), 'w2\n')
      runGit(['add', '.'], workDir)
      runGit(['commit', '-m', 'feat: w2 change'], workDir)
      runGit(['push', '-u', 'origin', 'integration/w2'], workDir)

      const live = createLiveIcAdapter({ repo: 'windingwind/conductable', repoRoot: workDir })
      const stubbed = { ...live, verifyIntegrationPushCi: () => ({ ok: true, runId: 7777 }) }
      const dryW2 = runW2IcBuild({
        repoRoot: workDir,
        dateStamp: '20270102',
        dryRun: true,
        outDir,
        adapter: stubbed,
      })
      assert.equal(dryW2.ok, true)
      assert.equal(dryW2.icBranch, 'ic/w2-20270102')
      assert.equal(dryW2.squashSha, null)
      assert.equal(existsSync(join(outDir, 'W2-evidence.md')), true)
      assert.match(readFileSync(join(outDir, 'pr-body.md'), 'utf8'), /# Wave-2 Integration Candidate \(`ic\/w2-20270102` -> `main`\)/)
      assert.match(readFileSync(join(outDir, 'pr-body.md'), 'utf8'), /docs\/delivery\/W2-evidence\.md/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('Wave-2 schemas enforce 1:1 affirmative sub-criteria for E01, E02, E04, E05, E06, E07+E07-compat, DEC-01..03, EXT-01..02', async () => {
    const { generateW2Evidence } = await import('./w2.mjs')
    const tmp = mkdtempSync(join(tmpdir(), 'ic-build-w2-schemas-'))
    try {
      mkdirSync(join(tmp, 'requirements'), { recursive: true })
      mkdirSync(join(tmp, 'docs/assumptions'), { recursive: true })
      writeFileSync(join(tmp, 'requirements/R01.yaml'), 'id: R01\ntitle: "Providers"\nacceptance_tests: [E01]\n')
      writeFileSync(join(tmp, 'requirements/R03.yaml'), 'id: R03\ntitle: "Messaging"\nacceptance_tests: [E02]\n')
      writeFileSync(join(tmp, 'requirements/R05.yaml'), 'id: R05\ntitle: "Decisions"\nacceptance_tests: [DEC-01, DEC-02, DEC-03, E04]\n')
      writeFileSync(join(tmp, 'requirements/R07.yaml'), 'id: R07\ntitle: "Extensibility"\nacceptance_tests: [EXT-01, EXT-02, COMP-02, E06, E07]\n')
      writeFileSync(join(tmp, 'requirements/R08.yaml'), 'id: R08\ntitle: "Recovery"\nacceptance_tests: [E05]\n')
      writeFileSync(join(tmp, 'docs/assumptions.md'), '# Assumptions\n')

      const sha = '905ac1a000000000000000000000000000000000'
      const writeRun = (baseDir, testId, runId, extra, liveFiles = false) => {
        const runDir = join(baseDir, testId, runId)
        mkdirSync(runDir, { recursive: true })
        if (liveFiles) {
          writeFileSync(join(runDir, 'redacted.log'), 'live run log\n')
          writeFileSync(join(runDir, 'trace.jsonl'), '{"event":"ok"}\n')
        }
        writeFileSync(
          join(runDir, 'manifest.json'),
          JSON.stringify({
            requirement: 'R08',
            test: testId,
            status: 'PASS',
            mode: liveFiles ? 'real' : 'deterministic',
            command: liveFiles ? 'pnpm test:probes' : 'pnpm test:contract',
            conductableCommit: sha,
            gitDirty: false,
            ...(liveFiles
              ? {
                  credentialsPresent: true,
                  models: [
                    { provider: 'dsh', modelId: 'DeepSeek-V4.1-Flash', kind: 'real' },
                    { provider: 'codex', modelId: 'gpt-5.4-mini', kind: 'real' },
                    { provider: 'claude', modelId: 'claude-sonnet-4-6', kind: 'real' },
                  ],
                  logFile: 'redacted.log',
                  traceFile: 'trace.jsonl',
                  traceCount: 3,
                }
              : {}),
            versions: { node: '24.21.0' },
            ...extra,
          }),
        )
      }

      // Positive control: every newly wired W2 schema passes when all sub-criteria are affirmatively attested
      const evOk = join(tmp, 'artifacts/evidence-ok')
      writeRun(
        evOk,
        'E01',
        '2027-01-02T01-00-01Z',
        {
          actual: {
            dshSessionCreated: true,
            codexSessionCreated: true,
            claudeSessionCreated: true,
            providerReloadedOrUninstalled: true,
            otherOwnersUnaffected: true,
            postLifecycleTurnsCompleted: true,
            liveProvidersCompleted: 3,
          },
        },
        true,
      )
      writeRun(
        evOk,
        'E02',
        '2027-01-02T01-00-02Z',
        {
          actual: {
            allThreeHarnessesActive: true,
            conductorRelayCount: 0,
            ringMessagesExchanged: 3,
            dshToCodexDelivered: true,
            codexToClaudeDelivered: true,
            claudeToDshDelivered: true,
            distinctHarnessSenders: 3,
          },
        },
        true,
      )
      writeRun(
        evOk,
        'E04',
        '2027-01-02T01-00-03Z',
        {
          actual: {
            nestedConductorEscalated: true,
            twoHumansDomainRouted: true,
            plainTextBlockedApproval: true,
            crossDomainBlocked: true,
            imposterBlocked: true,
            revokedEndpointBlocked: true,
          },
        },
        true,
      )
      writeRun(
        evOk,
        'E05',
        '2027-01-02T01-00-04Z',
        {
          actual: {
            observedOrder: [
              'migration-backup',
              'identity-grants',
              'provider-register-fence',
              'native-snapshot-reconcile',
              'outbox',
              'automation',
            ],
            recoveryOrderVerified: true,
            recoveredDomains: { inbox: true, identity: true, tasks: true, decisions: true },
            crashPoints: ['before-outbox-write', 'after-outbox-before-transport', 'after-transport-before-ack'],
            duplicateSideEffects: 0,
            noDuplicateSideEffects: true,
            pendingNativeApprovals: {
              dsh: { outcome: 'expired', staleReuseBlocked: true, sideEffectsAfterRestart: 0 },
              codex: {
                outcome: 'expired',
                decisionStatusAfterRestart: 'expired',
                staleReuseBlocked: true,
                sideEffectsAfterRestart: 0,
              },
              claude: {
                outcome: 'correlated_resume',
                correlated: true,
                fileWrittenBeforeResume: false,
                fileWrittenAfterResume: true,
              },
            },
          },
        },
        true,
      )
      writeRun(
        evOk,
        'E06',
        '2027-01-02T01-00-05Z',
        {
          actual: {
            subCriteria: {
              personalDefaultZeroSetup: 'PASS',
              teamTemplatePreviewApply: 'PASS',
              templateReapplyIdempotent: 'PASS',
              templateUserEditsPreserved: 'PASS',
              templateConflictExplicit: 'PASS',
              thirdPartyTarballLifecycle: 'PASS',
            },
          },
        },
        true,
      )
      const e07FullSubCriteria = {
        frozenV1Unmodified: 'PASS',
        v1V2Coexistence: 'PASS',
        incompatibleRangeRefused: 'PASS',
        upgradePreservesDataAndPatches: 'PASS',
        rollbackRestoresPreviousVersion: 'PASS',
        realDshPluginInstallUpgrade: 'PASS',
      }
      writeRun(evOk, 'E07', '2027-01-02T01-00-06Z', { actual: { subCriteria: e07FullSubCriteria } }, true)
      writeRun(evOk, 'E07-compat', '2027-01-02T01-00-07Z', {
        command: 'pnpm test:compat',
        actual: {
          isRealFrozenRc: true,
          frozenV1UnmodifiedLoaded: true,
          v2FacadeCoexists: true,
          sharedRegistryVerified: true,
          sharedAuthorizationVerified: true,
          sharedDataVerified: true,
          v2ConsumerUnmodifiedLoaded: true,
          incompatibleV1Refused: true,
          incompatibleV2Refused: true,
          noPartialRegistration: true,
          subcriteria: {
            'E07-compat.frozen-v1-unchanged': 'PASS',
            'E07-compat.v2-facade-coexistence': 'PASS',
            'E07-compat.incompatible-version-refusal': 'PASS',
          },
        },
      })
      writeRun(evOk, 'DEC-01', '2027-01-02T01-00-08Z', {
        actual: {
          nestedConductorLevels: 2,
          serialEscalationPreservesDecisionId: true,
          conductorDisabledManualApproval: true,
        },
      })
      writeRun(evOk, 'DEC-02', '2027-01-02T01-00-09Z', {
        actual: {
          domainRoutedHumans: 2,
          staleRevisionConflict: true,
          rotatedBindingFenced: true,
        },
      })
      // DEC-03 using Codex #179 nested manifest shape + explicit cross-provider digest alignment
      writeRun(evOk, 'DEC-03', '2027-01-02T01-00-10Z', {
        mode: 'real-l3',
        command: 'pnpm test:probes tests/probes/codex/l3-codex-decisions.test.ts',
        actual: {
          nativeApprovalBound: {
            decisionOpened: true,
            nativeRequestIdBound: true,
            actionDigestBoundAndFormatted: true,
            actionDigestSensitiveToArgs: true,
            generationBound: true,
          },
          staleConflict: {
            staleRevisionConflict: true,
            staleDigestConflict: true,
            resolveRequestCallsOnConflict: 0,
            sideEffectsOnConflict: 0,
          },
          applyOnce: {
            escalatedPreservingDecisionId: true,
            replayIdempotent: true,
            resolveRequestCalls: 1,
            approvedDeliveries: 1,
          },
          crossProviderDigestAligned: true,
        },
      })
      writeRun(evOk, 'EXT-01', '2027-01-02T01-00-11Z', {
        actual: {
          externalProviderVerified: true,
          externalPolicyVerified: true,
          zeroCoreImports: true,
        },
      })
      writeRun(evOk, 'EXT-02', '2027-01-02T01-00-12Z', {
        actual: {
          customClientVerified: true,
          uiProjectionVerified: true,
          unauthorizedRejected: true,
        },
      })

      const okRes = generateW2Evidence({ repoRoot: tmp, evidenceDir: evOk, candidateSha: sha })
      for (const id of ['E01', 'E02', 'E04', 'E05', 'E06', 'E07', 'DEC-01', 'DEC-02', 'DEC-03', 'EXT-01', 'EXT-02']) {
        assert.match(okRes.markdown, new RegExp(`\\| \`${id}\` \\| .* \\| \`W2: PASS\` \\|`), `${id} should be W2: PASS`)
      }
      assert.match(okRes.markdown, /\| `E07` \| .*E07-compat.* \| `W2: PASS` \| .*also cites E07-compat/)

      // Negative controls: each missing/failing sub-criterion forces W2: NOT_VERIFIED with the exact missing reason
      const evNeg = join(tmp, 'artifacts/evidence-neg')
      writeRun(
        evNeg,
        'E01',
        '2027-01-02T01-01-01Z',
        {
          actual: {
            dshSessionCreated: true,
            codexSessionCreated: true,
            claudeSessionCreated: true,
            providerReloadedOrUninstalled: true,
            otherOwnersUnaffected: false,
            postLifecycleTurnsCompleted: true,
            liveProvidersCompleted: 3,
          },
        },
        true,
      )
      writeRun(
        evNeg,
        'E02',
        '2027-01-02T01-01-02Z',
        {
          actual: {
            allThreeHarnessesActive: true,
            conductorRelayCount: 1,
            ringMessagesExchanged: 3,
            dshToCodexDelivered: true,
            codexToClaudeDelivered: true,
            claudeToDshDelivered: true,
            distinctHarnessSenders: 3,
          },
        },
        true,
      )
      writeRun(
        evNeg,
        'E05',
        '2027-01-02T01-01-03Z',
        {
          actual: {
            observedOrder: [
              'migration-backup',
              'identity-grants',
              'provider-register-fence',
              'native-snapshot-reconcile',
              'outbox',
              'automation',
            ],
            recoveryOrderVerified: true,
            recoveredDomains: { inbox: true, identity: true, tasks: true, decisions: true },
            crashPoints: ['before-outbox-write'],
            duplicateSideEffects: 0,
            noDuplicateSideEffects: true,
            pendingNativeApprovals: {
              dsh: { outcome: 'expired', staleReuseBlocked: true, sideEffectsAfterRestart: 0 },
              codex: {
                outcome: 'expired',
                decisionStatusAfterRestart: 'expired',
                staleReuseBlocked: true,
                sideEffectsAfterRestart: 0,
              },
              claude: { outcome: 'correlated_resume', correlated: false, fileWrittenBeforeResume: false, fileWrittenAfterResume: false },
            },
          },
        },
        true,
      )
      writeRun(
        evNeg,
        'E06',
        '2027-01-02T01-01-04Z',
        {
          actual: {
            subCriteria: {
              personalDefaultZeroSetup: 'PASS',
              teamTemplatePreviewApply: 'PASS',
              templateReapplyIdempotent: 'PASS',
              templateUserEditsPreserved: 'FAIL',
              templateConflictExplicit: 'PASS',
              thirdPartyTarballLifecycle: 'PASS',
            },
          },
        },
        true,
      )
      writeRun(evNeg, 'E07', '2027-01-02T01-01-05Z', { actual: { subCriteria: e07FullSubCriteria } }, true)
      writeRun(evNeg, 'E07-compat', '2027-01-02T01-01-06Z', {
        command: 'pnpm test:compat',
        actual: {
          isRealFrozenRc: false,
          frozenV1UnmodifiedLoaded: true,
          v2FacadeCoexists: true,
          sharedRegistryVerified: true,
          sharedAuthorizationVerified: true,
          sharedDataVerified: true,
          v2ConsumerUnmodifiedLoaded: true,
          incompatibleV1Refused: true,
          incompatibleV2Refused: true,
          noPartialRegistration: true,
        },
      })
      writeRun(evNeg, 'DEC-03', '2027-01-02T01-01-07Z', {
        mode: 'real-l3',
        actual: {
          nativeApprovalBound: {
            decisionOpened: true,
            nativeRequestIdBound: true,
            actionDigestBoundAndFormatted: true,
            actionDigestSensitiveToArgs: true,
            generationBound: true,
          },
          staleConflict: { staleDigestConflict: true, sideEffectsOnConflict: 1 },
          applyOnce: { replayIdempotent: true, resolveRequestCalls: 1, approvedDeliveries: 1 },
        },
      })
      writeRun(evNeg, 'EXT-02', '2027-01-02T01-01-08Z', {
        actual: { customClientVerified: true, uiProjectionVerified: false, unauthorizedRejected: true },
      })

      const negRes = generateW2Evidence({ repoRoot: tmp, evidenceDir: evNeg, candidateSha: sha })
      assert.match(negRes.markdown, /\| `E01` \| .* \| `W2: NOT_VERIFIED` \| .*missing: provider reload\/uninstall isolation/)
      assert.match(negRes.markdown, /\| `E02` \| .* \| `W2: NOT_VERIFIED` \| .*missing: zero conductor LLM relay/)
      assert.match(negRes.markdown, /\| `E05` \| .* \| `W2: NOT_VERIFIED` \| .*missing: pending native approvals across DSH, Codex, and Claude safely reconciled/)
      assert.match(negRes.markdown, /\| `E06` \| .* \| `W2: NOT_VERIFIED` \| .*missing: user configuration edits preserved/)
      assert.match(negRes.markdown, /\| `E07` \| .* \| `W2: NOT_VERIFIED` \| companion test ID E07-compat incomplete .*frozen v1 artifact loaded unchanged/)
      assert.match(negRes.markdown, /\| `DEC-03` \| .* \| `W2: NOT_VERIFIED` \| .*missing: stale actionDigest rejected with CONFLICT/)
      assert.match(negRes.markdown, /\| `EXT-02` \| .* \| `W2: NOT_VERIFIED` \| .*missing: read-only UI projection over public @conductable\/api-v1/)

      // Table-driven regression controls covering all Codex2 review findings (Majors 1-6, Minor, Follow-up)
      const regressionCases = [
        {
          name: 'E01 rejects duplicate provider array ["dsh","dsh","dsh"]',
          row: 'E01',
          live: true,
          actual: {
            dshSessionCreated: true,
            codexSessionCreated: true,
            claudeSessionCreated: true,
            providerReloadedOrUninstalled: true,
            otherOwnersUnaffected: true,
            postLifecycleTurnsCompleted: 3,
            liveProvidersCompleted: ['dsh', 'dsh', 'dsh'],
          },
          reasonRe: /missing: post-lifecycle turns completed across live providers/,
        },
        {
          name: 'E05 rejects crashPoints=[null]',
          row: 'E05',
          live: true,
          actual: {
            observedOrder: ['migration-backup', 'identity-grants', 'provider-register-fence', 'native-snapshot-reconcile', 'outbox', 'automation'],
            recoveryOrderVerified: true,
            recoveredDomains: { inbox: true, identity: true, tasks: true, decisions: true },
            crashPoints: [null],
            duplicateSideEffects: 0,
            noDuplicateSideEffects: true,
            pendingNativeApprovals: {
              dsh: { outcome: 'expired', staleReuseBlocked: true, sideEffectsAfterRestart: 0 },
              codex: { outcome: 'expired', decisionStatusAfterRestart: 'expired', staleReuseBlocked: true, sideEffectsAfterRestart: 0 },
              claude: { outcome: 'correlated_resume', correlated: true, fileWrittenBeforeResume: false, fileWrittenAfterResume: true },
            },
          },
          reasonRe: /missing: named crash points with zero duplicate side effects/,
        },
        {
          name: 'E05 rejects expired_fail_safe Claude outcome when fileWrittenAfterResume=true',
          row: 'E05',
          live: true,
          actual: {
            observedOrder: ['migration-backup', 'identity-grants', 'provider-register-fence', 'native-snapshot-reconcile', 'outbox', 'automation'],
            recoveryOrderVerified: true,
            recoveredDomains: { inbox: true, identity: true, tasks: true, decisions: true },
            crashPoints: ['before-outbox-write'],
            duplicateSideEffects: 0,
            noDuplicateSideEffects: true,
            pendingNativeApprovals: {
              dsh: { outcome: 'expired', staleReuseBlocked: true, sideEffectsAfterRestart: 0 },
              codex: { outcome: 'expired', decisionStatusAfterRestart: 'expired', staleReuseBlocked: true, sideEffectsAfterRestart: 0 },
              claude: { outcome: 'expired_fail_safe', correlated: true, fileWrittenBeforeResume: false, fileWrittenAfterResume: true },
            },
          },
          reasonRe: /missing: pending native approvals across DSH, Codex, and Claude safely reconciled/,
        },
        {
          name: 'E06 rejects subCriteria FAIL even when legacy boolean is true',
          row: 'E06',
          live: true,
          actual: {
            templateUserEditsPreserved: true,
            subCriteria: {
              personalDefaultZeroSetup: 'PASS',
              teamTemplatePreviewApply: 'PASS',
              templateReapplyIdempotent: 'PASS',
              templateUserEditsPreserved: 'FAIL',
              templateConflictExplicit: 'PASS',
              thirdPartyTarballLifecycle: 'PASS',
            },
          },
          reasonRe: /missing: user configuration edits preserved/,
        },
        {
          name: 'E07 rejects realDshPluginInstallUpgrade=NOT_VERIFIED even with passing E07-compat',
          row: 'E07',
          live: true,
          actual: {
            subCriteria: {
              ...e07FullSubCriteria,
              realDshPluginInstallUpgrade: 'NOT_VERIFIED',
            },
          },
          extraRuns: [
            {
              testId: 'E07-compat',
              actual: {
                isRealFrozenRc: true,
                frozenV1UnmodifiedLoaded: true,
                v2FacadeCoexists: true,
                sharedRegistryVerified: true,
                sharedAuthorizationVerified: true,
                sharedDataVerified: true,
                v2ConsumerUnmodifiedLoaded: true,
                incompatibleV1Refused: true,
                incompatibleV2Refused: true,
                noPartialRegistration: true,
                subcriteria: {
                  'E07-compat.frozen-v1-unchanged': 'PASS',
                  'E07-compat.v2-facade-coexistence': 'PASS',
                  'E07-compat.incompatible-version-refusal': 'PASS',
                },
              },
            },
          ],
          reasonRe: /missing: real DSH plugin install and upgrade verified \(E07\)/,
        },
        {
          name: 'E07 rejects E07-compat with deleted subcriteria object',
          row: 'E07',
          live: true,
          actual: { subCriteria: e07FullSubCriteria },
          extraRuns: [
            {
              testId: 'E07-compat',
              actual: {
                isRealFrozenRc: true,
                frozenV1UnmodifiedLoaded: true,
                v2FacadeCoexists: true,
                sharedRegistryVerified: true,
                sharedAuthorizationVerified: true,
                sharedDataVerified: true,
                v2ConsumerUnmodifiedLoaded: true,
                incompatibleV1Refused: true,
                incompatibleV2Refused: true,
                noPartialRegistration: true,
              },
            },
          ],
          reasonRe: /companion test ID E07-compat incomplete/,
        },
        {
          name: 'DEC-03 rejects approvedDeliveries=2',
          row: 'DEC-03',
          mode: 'real-l3',
          actual: {
            nativeApprovalBound: { decisionOpened: true, nativeRequestIdBound: true, actionDigestBoundAndFormatted: true, actionDigestSensitiveToArgs: true, generationBound: true },
            staleConflict: { staleDigestConflict: true, resolveRequestCallsOnConflict: 0, sideEffectsOnConflict: 0 },
            applyOnce: { replayIdempotent: true, resolveRequestCalls: 1, approvedDeliveries: 2 },
            crossProviderDigestAligned: true,
          },
          reasonRe: /missing: exact digest approval applied/,
        },
        {
          name: 'DEC-03 rejects resolveRequestCallsOnConflict=1',
          row: 'DEC-03',
          mode: 'real-l3',
          actual: {
            nativeApprovalBound: { decisionOpened: true, nativeRequestIdBound: true, actionDigestBoundAndFormatted: true, actionDigestSensitiveToArgs: true, generationBound: true },
            staleConflict: { staleDigestConflict: true, resolveRequestCallsOnConflict: 1, sideEffectsOnConflict: 0 },
            applyOnce: { replayIdempotent: true, resolveRequestCalls: 1, approvedDeliveries: 1 },
            crossProviderDigestAligned: true,
          },
          reasonRe: /missing: stale actionDigest rejected with CONFLICT/,
        },
        {
          name: 'DEC-03 rejects crossProviderDigestAligned=false',
          row: 'DEC-03',
          mode: 'real-l3',
          actual: {
            nativeApprovalBound: { decisionOpened: true, nativeRequestIdBound: true, actionDigestBoundAndFormatted: true, actionDigestSensitiveToArgs: true, generationBound: true },
            staleConflict: { staleDigestConflict: true, resolveRequestCallsOnConflict: 0, sideEffectsOnConflict: 0 },
            applyOnce: { replayIdempotent: true, resolveRequestCalls: 1, approvedDeliveries: 1 },
            crossProviderDigestAligned: false,
          },
          reasonRe: /missing: cross-provider actionDigest alignment/,
        },
        {
          name: 'DEC-01 rejects malformed nestedConductorLevels=[2]',
          row: 'DEC-01',
          actual: {
            nestedConductorLevels: [2],
            serialEscalationPreservesDecisionId: true,
            conductorDisabledManualApproval: true,
          },
          reasonRe: /missing: nested DSH conductor levels/,
        },
        {
          name: 'DEC-02 rejects malformed domainRoutedHumans=[2]',
          row: 'DEC-02',
          actual: {
            domainRoutedHumans: [2],
            staleRevisionConflict: true,
            rotatedBindingFenced: true,
          },
          reasonRe: /missing: multiple human decision makers routed by domain/,
        },
        {
          name: 'E04 rejects contradicted securityBoundaries flag',
          row: 'E04',
          live: true,
          actual: {
            nestedConductorEscalated: true,
            twoHumansDomainRouted: true,
            plainTextBlockedApproval: true,
            crossDomainBlocked: true,
            imposterBlocked: false,
            revokedEndpointBlocked: true,
            subCriteria: { securityBoundaries: 'PASS' },
          },
          reasonRe: /missing: negative security checks/,
        },
        {
          name: 'EXT-01 rejects missing zeroCoreImports',
          row: 'EXT-01',
          actual: {
            externalProviderVerified: true,
            externalPolicyVerified: true,
            zeroCoreImports: false,
          },
          reasonRe: /missing: zero core package modifications or internal imports/,
        },
        {
          name: 'E05 rejects failed DSH pending native approval outcome',
          row: 'E05',
          live: true,
          actual: {
            observedOrder: ['migration-backup', 'identity-grants', 'provider-register-fence', 'native-snapshot-reconcile', 'outbox', 'automation'],
            recoveryOrderVerified: true,
            recoveredDomains: { inbox: true, identity: true, tasks: true, decisions: true },
            crashPoints: ['before-outbox-write'],
            duplicateSideEffects: 0,
            noDuplicateSideEffects: true,
            pendingNativeApprovals: {
              dsh: { outcome: 'failed', staleReuseBlocked: true, sideEffectsAfterRestart: 0 },
              codex: { outcome: 'expired', decisionStatusAfterRestart: 'expired', staleReuseBlocked: true, sideEffectsAfterRestart: 0 },
              claude: { outcome: 'correlated_resume', correlated: true, fileWrittenBeforeResume: false, fileWrittenAfterResume: true },
            },
          },
          reasonRe: /missing: pending native approvals across DSH, Codex, and Claude safely reconciled/,
        },
        {
          name: 'E05 rejects failed Codex pending native approval outcome',
          row: 'E05',
          live: true,
          actual: {
            observedOrder: ['migration-backup', 'identity-grants', 'provider-register-fence', 'native-snapshot-reconcile', 'outbox', 'automation'],
            recoveryOrderVerified: true,
            recoveredDomains: { inbox: true, identity: true, tasks: true, decisions: true },
            crashPoints: ['before-outbox-write'],
            duplicateSideEffects: 0,
            noDuplicateSideEffects: true,
            pendingNativeApprovals: {
              dsh: { outcome: 'expired_fail_safe', staleReuseBlocked: true, sideEffectsAfterRestart: 0 },
              codex: { outcome: 'failed', decisionStatusAfterRestart: 'expired', staleReuseBlocked: true, sideEffectsAfterRestart: 0 },
              claude: { outcome: 'correlated_resume', correlated: true, fileWrittenBeforeResume: false, fileWrittenAfterResume: true },
            },
          },
          reasonRe: /missing: pending native approvals across DSH, Codex, and Claude safely reconciled/,
        },
        {
          name: 'DEC-03 rejects decisionBound=true when nativeApprovalBound.generationBound=false',
          row: 'DEC-03',
          mode: 'real-l3',
          actual: {
            decisionBound: true,
            nativeApprovalBound: {
              decisionOpened: true,
              nativeRequestIdBound: true,
              actionDigestBoundAndFormatted: true,
              actionDigestSensitiveToArgs: true,
              generationBound: false,
            },
            staleConflict: { staleDigestConflict: true, resolveRequestCallsOnConflict: 0, sideEffectsOnConflict: 0 },
            applyOnce: { replayIdempotent: true, resolveRequestCalls: 1, approvedDeliveries: 1 },
            crossProviderDigestAligned: true,
          },
          reasonRe: /missing: decision bound to nativeRequestId, actionDigest, and sessionGeneration/,
        },
        {
          name: 'DEC-03 rejects nativeApprovalBound.actionDigestSensitiveToArgs=false',
          row: 'DEC-03',
          mode: 'real-l3',
          actual: {
            nativeApprovalBound: {
              decisionOpened: true,
              nativeRequestIdBound: true,
              actionDigestBoundAndFormatted: true,
              actionDigestSensitiveToArgs: false,
              generationBound: true,
            },
            staleConflict: { staleDigestConflict: true, resolveRequestCallsOnConflict: 0, sideEffectsOnConflict: 0 },
            applyOnce: { replayIdempotent: true, resolveRequestCalls: 1, approvedDeliveries: 1 },
            crossProviderDigestAligned: true,
          },
          reasonRe: /missing: decision bound to nativeRequestId, actionDigest, and sessionGeneration/,
        },
        {
          name: 'DEC-03 rejects exactApprovalApplied=true when bridgeAppliedCount=0 and fileContentMatches=false',
          row: 'DEC-03',
          mode: 'real-l3',
          actual: {
            decisionBound: true,
            staleDigestConflict: true,
            exactApprovalApplied: true,
            bridgeAppliedCount: 0,
            fileContentMatches: false,
            crossProviderDigestAligned: true,
          },
          reasonRe: /missing: exact digest approval applied/,
        },
        {
          name: 'COMP-02 rejects frozenExamplesRunnableVerified=false even when real frozen RC consumer passes',
          row: 'COMP-02',
          actual: {
            isRealFrozenRc: true,
            usedRetainedFrozenArtifacts: true,
            unmodifiedConsumerMatches: true,
            frozenApiConsumerStatus: 'PASS',
            frozenExamplesLoaded: true,
            frozenExamplesRunnableVerified: false,
          },
          reasonRe: /missing: real frozen RC baseline with retained artifacts, matching unmodified consumer, and runnable frozen examples \(same run\)/,
        },
        {
          name: 'COMP-02 rejects split runs (primary retained+non-runnable, companion source-rebuilt+runnable)',
          row: 'COMP-02',
          actual: {
            isRealFrozenRc: true,
            usedRetainedFrozenArtifacts: true,
            unmodifiedConsumerMatches: true,
            frozenExamplesRunnableVerified: false,
          },
          extraRuns: [
            {
              testId: 'COMP-02',
              runId: '2027-01-02T01-01-59Z-companion-rebuilt',
              actual: {
                isRealFrozenRc: true,
                usedRetainedFrozenArtifacts: false,
                unmodifiedConsumerMatches: true,
                frozenExamplesRunnableVerified: true,
              },
            },
          ],
          reasonRe: /missing: real frozen RC baseline with retained artifacts, matching unmodified consumer, and runnable frozen examples \(same run\)/,
        },
        {
          name: 'COMP-01 does not read legacy COMP-HOST manifest and COMP-02 does not read COMP-02-SURFACE',
          row: 'COMP-02',
          evidenceTestId: 'COMP-02-SURFACE',
          actual: {
            sourceMode: 'packed-tarball',
            browserBundleVerified: true,
            dtsStrictBundlerVerified: true,
            deepImportsRejected: true,
          },
          extraRuns: [
            {
              testId: 'COMP-HOST',
              runId: '2027-01-02T01-02-00Z',
              actual: {
                passedCases: 15,
                dshCliChecked: true,
                detectedDshCliVersion: '0.4.1-alpha.1',
                detectedCordisVersion: '4.3.1-alpha.1',
              },
            },
          ],
          reasonRe: /awaiting frozen RC candidate tarball baseline under artifacts\/evidence\/COMP-02\//,
        },
      ]

      for (const [idx, tc] of regressionCases.entries()) {
        const caseDir = join(tmp, `artifacts/evidence-reg-${idx}`)
        writeRun(
          caseDir,
          tc.evidenceTestId ?? tc.row,
          '2027-01-02T01-02-01Z',
          { ...(tc.mode ? { mode: tc.mode } : {}), actual: tc.actual },
          Boolean(tc.live),
        )
        for (const extra of tc.extraRuns ?? []) {
          writeRun(
            caseDir,
            extra.testId,
            extra.runId ?? '2027-01-02T01-02-02Z',
            { command: 'pnpm test:compat', actual: extra.actual },
          )
        }
        const caseRes = generateW2Evidence({ repoRoot: tmp, evidenceDir: caseDir, candidateSha: sha })
        const rowLine = caseRes.markdown
          .split(/\r?\n/)
          .find((line) => line.includes(`| \`${tc.row}\` |`))
        assert.ok(rowLine, `${tc.name}: expected row for ${tc.row}`)
        assert.match(rowLine, /\| `W2: NOT_VERIFIED` \|/, `${tc.name}: must render W2: NOT_VERIFIED`)
        assert.match(rowLine, tc.reasonRe, `${tc.name}: expected matching missing reason`)
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
