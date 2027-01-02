/**
 * Live `mode=real` E07 cross-host DSH upgrade probe (`0.4.1-alpha.1` -> `0.4.1-alpha.2`) and
 * deterministic fail-closed controls (`tests/probes/dsh/`, R07 / E07, DSH-only).
 *
 * Run via:
 *   CONDUCTABLE_TEST_DSH_HOME="$HOME/.dsh" DSH_APP_UPGRADE="<verified-alpha.2-.app>" \
 *     corepack pnpm@11.28.5 run test:probes tests/probes/dsh/e07-live.probe.test.ts
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runLiveE07 } from './e07-live-runner.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')

function makeTempDir(prefix: string): string {
  const base = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${prefix}-`))
}

describe('Wave-2 live-tier E07 cross-host DSH upgrade probe (alpha.1 -> alpha.2, mode=real)', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('controls: fails closed NOT_VERIFIED without CONDUCTABLE_TEST_DSH_HOME or without DSH_APP_UPGRADE (zero DSH launches)', async () => {
    const workDir = makeTempDir('e07-live-controls')
    tempDirs.push(workDir)
    const evidenceRoot = join(workDir, 'evidence')

    // 1. Missing CONDUCTABLE_TEST_DSH_HOME -> NOT_VERIFIED, credentialsPresent=false, releaseGateEligible=false
    const noCreds = await runLiveE07({
      env: { PATH: process.env['PATH'] },
      evidenceRoot,
    })
    expect(noCreds.status).toBe('NOT_VERIFIED')
    expect(noCreds.releaseGateEligible).toBe(false)
    expect(noCreds.manifest.credentialsPresent).toBe(false)
    expect(noCreds.manifest.mode).toBe('real')
    expect(existsSync(noCreds.written.manifestPath)).toBe(true)

    // 2. Valid test home shape but missing DSH_APP_UPGRADE -> NOT_VERIFIED, releaseGateEligible=false
    const fakeDshHome = join(workDir, 'fake-dsh-home')
    mkdirSync(fakeDshHome, { recursive: true })
    writeFileSync(join(fakeDshHome, '.credentials.yaml'), 'deepseek:\n  token: fake-token-for-preflight\n', 'utf8')
    const noUpgradeApp = await runLiveE07({
      env: {
        PATH: process.env['PATH'],
        CONDUCTABLE_TEST_DSH_HOME: fakeDshHome,
        DSH_APP: '/Applications/DeepSeek Harness.app',
        DSH_APP_UPGRADE: '',
      },
      evidenceRoot,
    })
    expect(noUpgradeApp.status).toBe('NOT_VERIFIED')
    expect(noUpgradeApp.releaseGateEligible).toBe(false)
    expect(noUpgradeApp.manifest.mode).toBe('real')
    expect(existsSync(noUpgradeApp.written.manifestPath)).toBe(true)
  })

  it('E07 (mode=real, alpha.1 -> alpha.2): verifies unmodified frozen-RC extension across real DSH upgrade, byte-for-byte patch, org/session persistence, and live DeepSeek turns', async (ctx) => {
    const result = await runLiveE07()
    if (result.status === 'NOT_VERIFIED') {
      ctx.skip(`E07 live mode=real NOT_VERIFIED: ${(result.reasons ?? []).join('; ')}`)
      return
    }
    expect(result.status).toBe('PASS')
    expect(result.releaseGateEligible).toBe(true)
    expect(result.manifest.test).toBe('E07')
    expect(result.manifest.mode).toBe('real')
    expect(result.manifest.credentialsPresent).toBe(true)
    expect((result.manifest.actual as Record<string, unknown>)['upgradedCleanly']).toBe(true)
  }, 240_000)
})
