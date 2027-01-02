import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  classifyNotVerifiedBlocker,
  createLiveIcAdapter,
  findPublicSafetyViolations,
  renderIcPrBody,
} from './index.mjs'
import { runW2IcBuild } from './w2.mjs'

function runGit(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim()
}

describe('tools/ic-build Wave-2 PR body completeness (gates, NOT_VERIFIED blockers, supplementary, known issues)', () => {
  it('classifies owner-input blockers vs code/evidence-run blockers accurately', () => {
    assert.equal(
      classifyNotVerifiedBlocker('owner input: D321 Claude re-login required before live Claude smoke'),
      'owner input',
    )
    assert.equal(
      classifyNotVerifiedBlocker('owner input: Telegram and Discord test bot credentials required'),
      'owner input',
    )
    assert.equal(
      classifyNotVerifiedBlocker('owner input: Feishu/Lark test app credentials required (D315)'),
      'owner input',
    )
    assert.equal(
      classifyNotVerifiedBlocker('pending TASK-01 evidence manifest'),
      'code / evidence run',
    )
  })

  it('renders W2 PR body with origin/integration/w2, install gate, NOT_VERIFIED blocker table, supplementary rows, and known issues while leaving M2 unchanged', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ic-build-w2-body-'))
    try {
      const bareDir = join(tmp, 'origin.git')
      const workDir = join(tmp, 'repo')
      const outDir = join(tmp, 'out-w2')
      mkdirSync(bareDir, { recursive: true })
      runGit(['init', '--bare', '-b', 'main'], bareDir)
      runGit(['clone', bareDir, workDir], tmp)
      runGit(['checkout', '-b', 'main'], workDir)
      mkdirSync(join(workDir, 'requirements'), { recursive: true })
      mkdirSync(join(workDir, 'docs/assumptions'), { recursive: true })
      mkdirSync(join(workDir, 'tests'), { recursive: true })
      writeFileSync(
        join(workDir, 'requirements/R01.yaml'),
        'id: R01\ntitle: "Providers"\nacceptance_tests: [PROV-03, E01]\n',
      )
      writeFileSync(
        join(workDir, 'requirements/R06.yaml'),
        'id: R06\ntitle: "Endpoints"\nacceptance_tests: [E04-channels]\n',
      )
      writeFileSync(
        join(workDir, 'requirements/R07.yaml'),
        'id: R07\ntitle: "Extensibility"\nacceptance_tests: [COMP-01, COMP-02]\n',
      )
      writeFileSync(
        join(workDir, 'docs/assumptions.md'),
        '# Assumptions\n\n## Trade-offs\n\n| ID | Trade-off | Alternative |\n| --- | --- | --- |\n| `T-01` | Plain tsc | Bundling |\n',
      )
      writeFileSync(join(workDir, 'tests/suites.json'), JSON.stringify({ unit: ['packages/*/src/**/*.test.ts'] }))
      writeFileSync(join(workDir, 'tests/pending-gates.json'), '[]\n')
      runGit(['add', '.'], workDir)
      runGit(['commit', '-m', 'init main'], workDir)
      runGit(['push', '-u', 'origin', 'main'], workDir)

      runGit(['checkout', '-b', 'integration/w2'], workDir)
      writeFileSync(join(workDir, 'w2.txt'), 'w2\n')
      runGit(['add', '.'], workDir)
      runGit(['commit', '-m', 'feat: w2'], workDir)
      runGit(['push', '-u', 'origin', 'integration/w2'], workDir)

      const live = createLiveIcAdapter({ repo: 'windingwind/conductable', repoRoot: workDir })
      const stubbed = { ...live, verifyIntegrationPushCi: () => ({ ok: true, runId: 9999 }) }
      const dry = runW2IcBuild({
        repoRoot: workDir,
        dateStamp: '20270102',
        dryRun: true,
        outDir,
        adapter: stubbed,
      })
      assert.equal(dry.ok, true)
      assert.equal(existsSync(join(outDir, 'pr-body.md')), true)
      const body = readFileSync(join(outDir, 'pr-body.md'), 'utf8')

      // 1. D300b gate-changes line names origin/integration/w2 (not hardcoded origin/integration/m2)
      assert.match(body, /between `origin\/main` and `origin\/integration\/w2`/)
      assert.doesNotMatch(body, /between `origin\/main` and `origin\/integration\/m2`/)

      // 2. Gates table includes install (D316)
      assert.match(body, /\| `install` \(GitHub macOS, packaged DSH DMG, D316\) \|/)

      // 3. NOT_VERIFIED rows table names owner-input blockers (D321 Claude re-login, channel bots, Feishu app) and code blockers
      assert.match(body, /### `NOT_VERIFIED` rows and blockers/)
      assert.match(body, /\| `PROV-03` \| — \| `owner input` \| .*D321 Claude re-login/)
      assert.match(body, /\| `E01` \| — \| `owner input` \| .*D321 Claude re-login/)
      assert.match(body, /\| `E04-channels` \| — \| `owner input` \| .*Telegram and Discord test bot credentials/)
      assert.match(body, /\| `E04-feishu` \| — \| `owner input` \| .*Feishu\/Lark test app credentials/)
      assert.match(body, /\| `COMP-01` \| — \| `code \/ evidence run` \|/)

      // 4. Supplementary checks & Known issues sections present and public-safe
      assert.match(body, /### Supplementary checks \(uncounted\)/)
      assert.match(body, /## Known issues and trade-offs/)
      assert.match(body, /D321/)
      assert.match(body, /1 trade-off\(s\)/)
      assert.deepEqual(findPublicSafetyViolations(body), [])

      // 5. M2 renderIcPrBody stays unchanged (no W2-only subsections, keeps origin/integration/m2)
      const m2Body = renderIcPrBody({
        wave: 'm2',
        icBranch: 'ic/m2-20270102',
        mainBranch: 'main',
        integrationBranch: 'integration/m2',
        mainSha: '8bec245000000000000000000000000000000000',
        integrationSha: '6b70fd4000000000000000000000000000000000',
        ciRunId: 53209256807,
        diffstat: '',
        removedFromMain: [],
        suites: { unit: ['packages/*/src/**/*.test.ts'] },
        pendingGates: [],
        evidenceCounts: { PASS: 12, NOT_VERIFIED: 8, OUT_OF_M2_SCOPE: 27 },
        committedEvidenceStatus: 'up-to-date',
        gateChanges: [],
      })
      assert.match(m2Body, /between `origin\/main` and `origin\/integration\/m2`/)
      assert.doesNotMatch(m2Body, /### `NOT_VERIFIED` rows and blockers/)
      assert.doesNotMatch(m2Body, /## Known issues and trade-offs/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
