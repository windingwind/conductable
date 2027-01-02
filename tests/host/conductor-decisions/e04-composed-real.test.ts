/**
 * Tests for the `mode=real` variant of composed E04 (`e04-composed-real.ts`, `R05 E04`, D309, #215).
 *
 * Covers:
 * 1. Fail-closed `NOT_VERIFIED` preflight when D309 test homes are absent (zero subprocesses,
 *    valid `artifacts/evidence/E04` manifest validated via `tools/evidence-index`).
 * 2. Fail-closed `NOT_VERIFIED` when ambient Claude override vars (`ANTHROPIC_API_KEY`) are set.
 * 3. Disposable Codex home cloning (`0700` dir, `0600` files, symlink refusal, cleanup on dispose,
 *    never pointing `CODEX_HOME` at the designated source directory).
 * 4. Live-gated `runRealComposedE04({ env: process.env })`: fails closed cleanly with
 *    `NOT_VERIFIED` in CI / credential-free environments and drives real Codex, DSH, and Claude
 *    providers when all three D309 test homes are explicitly supplied.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runRealComposedE04 } from './e04-composed-real.js'
import { cloneCodexAuthToDisposableDir, preflightE04RealHomes } from './e04-composed-real-support.js'

const ROOT = resolve(import.meta.dirname, '../../..')
const TMP_ROOT = join(ROOT, 'artifacts', 'tmp')

describe('Real-mode composed E04 (Codex + DSH + Claude, D309 disposable homes, R05 E04)', () => {
  const scratchDirs: string[] = []

  afterEach(() => {
    while (scratchDirs.length > 0) {
      const dir = scratchDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fails closed NOT_VERIFIED with zero subprocesses when D309 test homes are absent', async () => {
    mkdirSync(TMP_ROOT, { recursive: true })
    const evidenceRoot = mkdtempSync(join(TMP_ROOT, 'e04-real-ev-'))
    scratchDirs.push(evidenceRoot)

    const result = await runRealComposedE04({ env: {}, evidenceRoot })
    expect(result.status).toBe('NOT_VERIFIED')
    expect(result.releaseGateEligible).toBe(false)
    expect(result.manifest.mode).toBe('real')
    expect(result.manifest.credentialsPresent).toBe(false)
    expect(result.manifest.models).toEqual([])
    expect(existsSync(result.written.manifestPath)).toBe(true)
    expect(result.written.logPath && existsSync(result.written.logPath)).toBe(true)
    expect(result.written.tracePath && existsSync(result.written.tracePath)).toBe(true)

    const evidenceIndexPath = resolve(ROOT, 'tools/evidence-index/index.mjs')
    const evidenceIndex = (await import(evidenceIndexPath)) as {
      parseAndValidateManifest(
        rawJson: string,
        meta: { readonly testId: string; readonly runId: string; readonly relPath: string },
      ): { readonly violations: readonly string[] }
    }
    const runId = basename(dirname(result.written.manifestPath))
    const checked = evidenceIndex.parseAndValidateManifest(readFileSync(result.written.manifestPath, 'utf8'), {
      testId: 'E04',
      runId,
      relPath: `artifacts/evidence/E04/${runId}/manifest.json`,
    })
    expect(checked.violations).toEqual([])
  })

  it('fails closed NOT_VERIFIED when ambient Claude override env vars are set', () => {
    const pre = preflightE04RealHomes({ ANTHROPIC_API_KEY: 'ambient-override-forbidden' })
    expect(pre.ok).toBe(false)
    if (!pre.ok) {
      expect(pre.reasons.some((r) => r.includes('ANTHROPIC_API_KEY'))).toBe(true)
    }
  })

  it('clones Codex auth into a 0700 disposable dir with 0600 files, rejects symlinks, and cleans up', () => {
    mkdirSync(TMP_ROOT, { recursive: true })
    const parent = mkdtempSync(join(TMP_ROOT, 'e04-codex-clone-test-'))
    scratchDirs.push(parent)
    const src = join(parent, 'source-codex')
    mkdirSync(src, { recursive: true })
    writeFileSync(join(src, 'auth.json'), '{"tokens":{}}\n', 'utf8')
    writeFileSync(join(src, 'config.toml'), 'model = "gpt-5.4"\n', 'utf8')

    const cloned = cloneCodexAuthToDisposableDir(src, parent, {})
    try {
      expect(resolve(cloned.homeDir)).not.toBe(resolve(src))
      expect(cloned.env['CODEX_HOME']).toBe(cloned.homeDir)
      expect(statSync(cloned.homeDir).mode & 0o777).toBe(0o700)
      expect(statSync(join(cloned.homeDir, 'auth.json')).mode & 0o777).toBe(0o600)
      expect(statSync(join(cloned.homeDir, 'config.toml')).mode & 0o777).toBe(0o600)
    } finally {
      cloned.dispose()
    }
    expect(existsSync(cloned.homeDir)).toBe(false)

    // Symlink auth file must be rejected fail-closed.
    const symSrc = join(parent, 'symlink-codex')
    mkdirSync(symSrc, { recursive: true })
    const outside = join(parent, 'outside.json')
    writeFileSync(outside, '{}', 'utf8')
    symlinkSync(outside, join(symSrc, 'auth.json'))
    expect(() => cloneCodexAuthToDisposableDir(symSrc, parent, {})).toThrow(/symlink/i)
  })

  it('writes artifacts/evidence/E04 cleanly (NOT_VERIFIED when D309 test homes are absent)', async () => {
    // Strip D309 homes if not all three are explicitly provided; never invokes live models without all three.
    const result = await runRealComposedE04({ env: process.env })
    expect(['PASS', 'NOT_VERIFIED']).toContain(result.status)
    expect(existsSync(result.written.manifestPath)).toBe(true)
  }, 300_000)
})
