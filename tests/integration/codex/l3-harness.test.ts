/**
 * Deterministic L1 integration tests for the local L3 Codex probe harness:
 * verifies `~/.codex` rejection, `NOT_VERIFIED` preflight semantics, and redacted evidence output.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  checkL3CodexPreflight,
  resolveDedicatedCodexHome,
  writeL3Evidence,
} from '../../probes/codex/l3-codex-harness.js'

describe('L3(codex) harness preflight and evidence redaction', () => {
  it('rejects unset or ~/.codex home and reports NOT_VERIFIED without touching user auth', () => {
    expect(resolveDedicatedCodexHome(undefined)).toBeNull()
    expect(resolveDedicatedCodexHome('')).toBeNull()
    expect(resolveDedicatedCodexHome(join(homedir(), '.codex'))).toBeNull()

    const preflightUnset = checkL3CodexPreflight(undefined)
    expect(preflightUnset.ready).toBe(false)
    if (!preflightUnset.ready) expect(preflightUnset.status).toBe('NOT_VERIFIED')

    const preflightUserHome = checkL3CodexPreflight(join(homedir(), '.codex'))
    expect(preflightUserHome.ready).toBe(false)
    if (!preflightUserHome.ready) expect(preflightUserHome.status).toBe('NOT_VERIFIED')
  })

  it('writes manifest.json with versions/command and scrubs secrets from trace.jsonl', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'conductable-l3-evidence-'))
    const secret = 'SENTINEL_L3_EVIDENCE_SECRET'
    try {
      const { dir, manifestPath } = writeL3Evidence({
        caseId: 'l3-unit-check',
        status: 'NOT_VERIFIED',
        command: 'pnpm test:probes',
        versions: { node: process.version, codex: 'codex-cli 0.180.0', conductableCommit: 'abc1234' },
        testCodexHome: '/Volumes/xyw/deepseek-harness/test-homes/codex',
        expected: { ok: true },
        actual: { ready: false },
        notes: 'not logged in',
        rawTraces: [
          {
            dir: 'out',
            generation: 1,
            ts: '2027-01-01T00:00:00.000Z',
            frame: { method: 'thread/start', params: { note: `token ${secret}` } },
          },
        ],
        redactionCtx: { secrets: [{ value: secret, label: 'L3_SECRET' }] },
        baseDir: tmp,
      })

      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
      expect(manifest['status']).toBe('NOT_VERIFIED')
      expect(manifest['test']).toBe('PROV-02')
      expect(manifest['command']).toBe('pnpm test:probes')
      expect(manifest['versions']).toMatchObject({ codex: 'codex-cli 0.180.0', conductableCommit: 'abc1234' })

      const traceRaw = readFileSync(join(dir, 'l3-unit-check.trace.jsonl'), 'utf8')
      expect(traceRaw).not.toContain(secret)
      expect(traceRaw).toContain('<REDACTED_L3_SECRET>')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
