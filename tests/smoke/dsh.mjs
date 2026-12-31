/**
 * PROV-01 real smoke driver for `scripts/smoke.mjs dsh` (R01, R03, R05; PR #16 contract).
 *
 * Verifies the pinned DSH CLI version against `EXPECTED_DSH_VERSION` before running
 * `tests/integration/dsh/prov-01-smoke.test.ts` in an isolated `DSH_HOME` under `artifacts/tmp/`.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const TMP_BASE = join(REPO_ROOT, 'artifacts', 'tmp')
const DEFAULT_DSH_APP = '/Applications/DeepSeek Harness.app'
const EXPECTED_DSH_VERSION = process.env.DSH_EXPECTED_VERSION ?? '0.4.1-alpha.1'

/** Requirement covered by this smoke driver. */
export const requirement = 'R01'

/** Acceptance test ID covered by this smoke driver. */
export const test = 'PROV-01'

function resolveCli() {
  const app = process.env.DSH_APP ?? DEFAULT_DSH_APP
  const candidate = process.env.DSH_CLI ?? join(app, 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh')
  return existsSync(candidate) ? candidate : null
}

function readIsolatedDshVersion(cli) {
  mkdirSync(TMP_BASE, { recursive: true })
  const tempHome = mkdtempSync(join(TMP_BASE, 'smoke-dsh-ver-'))
  try {
    return execFileSync(cli, ['--version'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, DSH_HOME: tempHome },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } finally {
    rmSync(tempHome, { recursive: true, force: true })
  }
}

/** Runs PROV-01 against the pinned DSH CLI in an isolated `DSH_HOME` under `artifacts/tmp/`. */
export async function run() {
  const cli = resolveCli()
  if (!cli) {
    return {
      status: 'BLOCKED',
      notes: 'Pinned DSH CLI not installed on this host (set DSH_CLI or install DeepSeek Harness.app).',
    }
  }
  const dshVersion = readIsolatedDshVersion(cli)
  if (dshVersion !== EXPECTED_DSH_VERSION) {
    return {
      status: 'FAIL',
      expected: { dshVersion: EXPECTED_DSH_VERSION },
      actual: { dshVersion },
      versions: { dsh: dshVersion, expectedDsh: EXPECTED_DSH_VERSION, node: process.version },
      notes: `Refusing to pass smoke on unpinned DSH version "${dshVersion}" (expected "${EXPECTED_DSH_VERSION}").`,
    }
  }
  const res = spawnSync(
    'pnpm',
    ['exec', 'vitest', 'run', '--project', 'integration', 'tests/integration/dsh/prov-01-smoke.test.ts'],
    { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const tracePath = `fixtures/traces/dsh/${dshVersion}/prov-01-smoke.jsonl`
  const ok = res.status === 0
  return {
    status: ok ? 'PASS' : 'FAIL',
    expected: {
      dshVersion: EXPECTED_DSH_VERSION,
      flow: 'create, discover, observed read-only, send/history (live + cold), approval digest round trip, detach/resume, dispose ownership',
    },
    actual: {
      dshVersion,
      exitCode: res.status,
      passed: ok,
    },
    versions: { dsh: dshVersion, node: process.version },
    trace: existsSync(join(REPO_ROOT, tracePath)) ? [tracePath] : [],
    notes: 'Isolated DSH_HOME under artifacts/tmp/; no owner ~/.dsh touched.',
  }
}
