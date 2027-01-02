import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkPinnedPnpmVersion, readPinnedPnpmVersion, runIcBuild } from './index.mjs'
import { runW2IcBuild } from './w2.mjs'

const CLI_PATH = resolve(fileURLToPath(new URL('./cli.mjs', import.meta.url)))

function createRepoWithPackageManager(packageManager) {
  const dir = mkdtempSync(join(tmpdir(), 'ic-build-pnpm-guard-'))
  mkdirSync(join(dir, 'requirements'), { recursive: true })
  writeFileSync(
    join(dir, 'requirements/R07.yaml'),
    'id: R07\ntitle: "Compatibility"\nacceptance_tests: [COMP-01]\n',
  )
  if (packageManager !== null) {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'test-repo', packageManager }))
  }
  return dir
}

describe('tools/ic-build pinned pnpm version guard (M2 and W2)', () => {
  it('parses packageManager pnpm@<ver> (with optional corepack hash) and skips unpinned repos', () => {
    const pinned = createRepoWithPackageManager('pnpm@11.28.5+sha512.abcdef')
    const unpinned = createRepoWithPackageManager(null)
    try {
      assert.equal(readPinnedPnpmVersion(pinned), '11.28.5')
      assert.equal(readPinnedPnpmVersion(unpinned), null)
      assert.equal(checkPinnedPnpmVersion({ repoRoot: unpinned, env: {} }).ok, true)
    } finally {
      rmSync(pinned, { recursive: true, force: true })
      rmSync(unpinned, { recursive: true, force: true })
    }
  })

  it('refuses both M2 runIcBuild and W2 runW2IcBuild when pnpm differs from packageManager', () => {
    const dir = createRepoWithPackageManager('pnpm@11.28.5')
    try {
      const stubAdapter = {
        fetchBranches() {
          throw new Error('should not reach fetchBranches when pnpm version mismatches')
        },
      }

      // 1. Bare pnpm 9.15.0 on PATH (no npm_config_user_agent) -> refused in M2 and W2
      const m2PathFail = runIcBuild({
        repoRoot: dir,
        dryRun: true,
        dateStamp: '20270102',
        adapter: /** @type {any} */ (stubAdapter),
        pnpmEnv: {},
        execPnpmVersion: () => '9.15.0',
      })
      assert.equal(m2PathFail.ok, false)
      assert.match(m2PathFail.message, /9\.15\.0/)
      assert.match(m2PathFail.message, /pnpm@11\.28\.5/)

      const w2PathFail = runW2IcBuild({
        repoRoot: dir,
        dryRun: true,
        dateStamp: '20270102',
        adapter: /** @type {any} */ (stubAdapter),
        pnpmEnv: {},
        execPnpmVersion: () => '9.15.0',
      })
      assert.equal(w2PathFail.ok, false)
      assert.match(w2PathFail.message, /9\.15\.0/)
      assert.match(w2PathFail.message, /pnpm@11\.28\.5/)

      // 2. Invoked via mismatched npm_config_user_agent (pnpm/9.15.0) -> refused even if PATH is 11.28.5
      const m2UaFail = runIcBuild({
        repoRoot: dir,
        dryRun: true,
        dateStamp: '20270102',
        adapter: /** @type {any} */ (stubAdapter),
        pnpmEnv: { npm_config_user_agent: 'pnpm/9.15.0 npm/? node/v24.21.0 darwin arm64' },
        execPnpmVersion: () => '11.28.5',
      })
      assert.equal(m2UaFail.ok, false)
      assert.match(m2UaFail.message, /npm_config_user_agent/)

      const w2UaFail = runW2IcBuild({
        repoRoot: dir,
        dryRun: true,
        dateStamp: '20270102',
        adapter: /** @type {any} */ (stubAdapter),
        pnpmEnv: { npm_config_user_agent: 'pnpm/9.15.0 npm/? node/v24.21.0 darwin arm64' },
        execPnpmVersion: () => '11.28.5',
      })
      assert.equal(w2UaFail.ok, false)
      assert.match(w2UaFail.message, /npm_config_user_agent/)

      // 3. Matching npm_config_user_agent (corepack pnpm/11.28.5) -> allowed even if bare PATH is 9.15.0
      const uaPass = checkPinnedPnpmVersion({
        repoRoot: dir,
        env: { npm_config_user_agent: 'pnpm/11.28.5 npm/? node/v24.21.0 darwin arm64' },
        execVersionFn: () => '9.15.0',
      })
      assert.equal(uaPass.ok, true)
      assert.equal(uaPass.source, 'npm_config_user_agent')

      // 4. Matching PATH pnpm 11.28.5 -> allowed
      const pathPass = checkPinnedPnpmVersion({
        repoRoot: dir,
        env: {},
        execVersionFn: () => '11.28.5',
      })
      assert.equal(pathPass.ok, true)
      assert.equal(pathPass.source, 'PATH')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('CLI --evidence-only refuses mismatched pnpm in both M2 and W2 modes and succeeds under matching corepack user-agent', () => {
    const dir = createRepoWithPackageManager('pnpm@11.28.5')
    try {
      for (const extraArgs of [[], ['--wave', 'w2']]) {
        const failRes = spawnSync(
          process.execPath,
          [CLI_PATH, '--dry-run', '--evidence-only', ...extraArgs],
          {
            cwd: dir,
            encoding: 'utf8',
            env: {
              ...process.env,
              npm_config_user_agent: 'pnpm/9.15.0 npm/? node/v24.21.0 darwin arm64',
            },
          },
        )
        assert.notEqual(failRes.status, 0, `expected non-zero exit for mismatched pnpm (${extraArgs.join(' ')})`)
        assert.match(failRes.stderr, /9\.15\.0/)
        assert.match(failRes.stderr, /pnpm@11\.28\.5/)

        const okRes = spawnSync(
          process.execPath,
          [CLI_PATH, '--dry-run', '--evidence-only', ...extraArgs],
          {
            cwd: dir,
            encoding: 'utf8',
            env: {
              ...process.env,
              npm_config_user_agent: 'pnpm/11.28.5 npm/? node/v24.21.0 darwin arm64',
            },
          },
        )
        assert.equal(okRes.status, 0, okRes.stderr)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
