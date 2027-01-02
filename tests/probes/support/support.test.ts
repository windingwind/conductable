/**
 * Deterministic unit tests for `tests/probes/support/**`.
 *
 * Verifies directive §9 invariants: real-mode rejects scripted models, missing credentials
 * record NOT_VERIFIED (never PASS), secrets and local paths are redacted across manifest/logs/traces,
 * and owner harness homes (`~/.dsh`, `~/.codex`, `~/.claude`) are rejected.
 */
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readBundledClaudeSdkVersion } from '../ring/ring-preflight.js'
import {
  EvidenceValidationError,
  HarnessIsolationError,
  assertNotOwnerHarnessHome,
  resolveIsolatedHarnessHome,
  writeMissingCredentialsEvidence,
  writeProbeEvidence,
} from './index.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('tests/probes/support evidence writer', () => {
  it('writes manifest.json, redacted.log, and trace.jsonl with versions, commands, and model ids', () => {
    const root = makeTempDir('conductable-ev-')
    const sentinel = 'SENTINEL_TOKEN_9f8e7d6c5b4a'

    const res = writeProbeEvidence({
      requirement: 'R01',
      testId: 'PROV-01',
      status: 'PASS',
      mode: 'real',
      credentialsPresent: true,
      command: `pnpm test:probes --token=${sentinel}`,
      versions: { dsh: '0.4.1-alpha.1', node: 'v24.21.0' },
      models: [{ provider: 'dsh', modelId: 'DeepSeek-V4.1-Flash', kind: 'real' }],
      expected: { recalled: true },
      actual: { recalled: true, apiKey: 'sk-ant-secretvalue1234567890' },
      logs: [
        `Authorization: Bearer ${sentinel}`,
        'loaded from /Users/example/secret/config.json',
      ],
      trace: [
        { event: 'turn', token: sentinel, path: '/Volumes/disk/worktree/file.ts' },
      ],
      redaction: { secrets: [{ value: sentinel, label: 'BINDING' }] },
      rootDir: root,
      now: () => new Date('2027-01-01T00:00:00.000Z'),
      gitCommit: 'abc1234',
    })

    expect(res.dir).toBe(join(root, 'PROV-01', '2027-01-01T00-00-00-000Z'))
    expect(res.manifest.status).toBe('PASS')
    expect(res.manifest.mode).toBe('real')
    expect(res.manifest.models).toEqual([
      { provider: 'dsh', modelId: 'DeepSeek-V4.1-Flash', kind: 'real' },
    ])
    expect(res.manifest.logFile).toBe('redacted.log')
    expect(res.manifest.traceFile).toBe('trace.jsonl')
    expect(res.manifest.traceCount).toBe(1)

    const manifestRaw = readFileSync(res.manifestPath, 'utf8')
    const logRaw = readFileSync(res.logPath ?? '', 'utf8')
    const traceRaw = readFileSync(res.tracePath ?? '', 'utf8')

    for (const content of [manifestRaw, logRaw, traceRaw]) {
      expect(content).not.toContain(sentinel)
      expect(content).not.toContain('sk-ant-secretvalue')
      expect(content).not.toContain('/Users/example')
      expect(content).not.toContain('/Volumes/disk')
    }
    expect(logRaw).toContain('<REDACTED_BINDING>')
    expect(logRaw).toContain('<REDACTED_PATH>')
  })

  it('forbids labelling a scripted model as mode="real"', () => {
    const root = makeTempDir('conductable-ev-scripted-')

    expect(() =>
      writeProbeEvidence({
        requirement: 'R08',
        testId: 'REC-01',
        status: 'PASS',
        mode: 'real',
        credentialsPresent: true,
        command: 'pnpm test:host',
        versions: { dsh: '0.4.1-alpha.1' },
        models: [{ provider: 'dsh', modelId: 'probe-1', kind: 'scripted' }],
        rootDir: root,
      }),
    ).toThrow(EvidenceValidationError)

    expect(() =>
      writeProbeEvidence({
        requirement: 'R08',
        testId: 'REC-01',
        status: 'PASS',
        mode: 'real',
        credentialsPresent: true,
        command: 'pnpm test:host',
        versions: { dsh: '0.4.1-alpha.1' },
        models: [{ provider: 'dsh', modelId: 'scripted-adapter', kind: 'real' }],
        rootDir: root,
      }),
    ).toThrow(EvidenceValidationError)

    expect(() =>
      writeProbeEvidence({
        requirement: 'R08',
        testId: 'REC-01',
        status: 'PASS',
        mode: 'real',
        credentialsPresent: true,
        command: 'pnpm test:host',
        versions: { dsh: '0.4.1-alpha.1' },
        models: [{ provider: 'dsh', modelId: 'rec-scripted-1', kind: 'real' }],
        rootDir: root,
      }),
    ).toThrow(EvidenceValidationError)
  })

  it('requires affirmative credentialsPresent=true for real-mode PASS (rejects omitted credentialsPresent)', () => {
    const root = makeTempDir('conductable-ev-omit-creds-')
    expect(() =>
      writeProbeEvidence({
        requirement: 'R01',
        testId: 'PROV-01',
        status: 'PASS',
        mode: 'real',
        command: 'pnpm test:probes',
        versions: { dsh: '0.4.1-alpha.1' },
        models: [{ provider: 'dsh', modelId: 'DeepSeek-V4.1-Flash', kind: 'real' }],
        rootDir: root,
      }),
    ).toThrow(EvidenceValidationError)
  })

  it('redacts env-style KEY=value, JSON-in-log secrets, and Basic/Bearer authorization headers in text logs', () => {
    const root = makeTempDir('conductable-ev-text-redact-')
    const hex64 = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90'
    const res = writeProbeEvidence({
      requirement: 'R01',
      testId: 'PROV-01',
      status: 'PASS',
      mode: 'real',
      credentialsPresent: true,
      command: 'pnpm test:probes',
      versions: { dsh: '0.4.1-alpha.1' },
      models: [{ provider: 'dsh', modelId: 'DeepSeek-V4.1-Flash', kind: 'real' }],
      logs: [
        `CONDUCTABLE_BINDING_TOKEN=${hex64}`,
        `env: {"CONDUCTABLE_BINDING_TOKEN":"${hex64}"}`,
        'ANTHROPIC_AUTH_TOKEN=plainvalue123456',
        'authorization: Basic dXNlcjpwYXNz',
      ],
      rootDir: root,
      gitCommit: 'abc1234',
    })
    const logRaw = readFileSync(res.logPath ?? '', 'utf8')
    expect(logRaw).not.toContain(hex64)
    expect(logRaw).not.toContain('plainvalue123456')
    expect(logRaw).not.toContain('dXNlcjpwYXNz')
    expect(logRaw).toContain('<REDACTED_SECRET>')
    expect(logRaw).toContain('<REDACTED_AUTH>')
  })

  it('allows scripted models when mode="scripted" is explicitly declared', () => {
    const root = makeTempDir('conductable-ev-scripted-ok-')
    const res = writeProbeEvidence({
      requirement: 'R08',
      testId: 'REC-01',
      status: 'PASS',
      mode: 'scripted',
      command: 'pnpm test:host tests/host/recovery/rec-01.test.ts',
      versions: { dsh: '0.4.1-alpha.1' },
      models: [{ provider: 'dsh', modelId: 'probe-scripted', kind: 'scripted' }],
      rootDir: root,
      gitCommit: 'abc1234',
    })
    expect(res.manifest.mode).toBe('scripted')
    expect(res.manifest.status).toBe('PASS')
    expect(typeof res.manifest.gitDirty).toBe('boolean')
  })

  it('records explicit gitDirty attestation and reads SDK-bundled Claude Code version', () => {
    const root = makeTempDir('conductable-ev-dirty-')
    const clean = writeProbeEvidence({
      requirement: 'R03',
      testId: 'MSG-03',
      status: 'PASS',
      mode: 'deterministic',
      command: 'pnpm test:probes',
      versions: { node: process.version },
      rootDir: root,
      gitCommit: 'abc1234',
      gitDirty: false,
    })
    expect(clean.manifest.gitDirty).toBe(false)

    const dirty = writeProbeEvidence({
      requirement: 'R03',
      testId: 'MSG-03',
      status: 'PASS',
      mode: 'deterministic',
      command: 'pnpm test:probes',
      versions: { node: process.version },
      rootDir: root,
      gitCommit: 'abc1234',
      gitDirty: true,
    })
    expect(dirty.manifest.gitDirty).toBe(true)

    const bundledVersion = readBundledClaudeSdkVersion()
    expect(bundledVersion).toMatch(/^\d+\.\d+\.\d+ \(Claude Code; SDK \d+\.\d+\.\d+\)$/)
    expect(bundledVersion).toContain('2.1.358')
  })

  it('rejects PASS when credentialsPresent is false and writes NOT_VERIFIED via helper', () => {
    const root = makeTempDir('conductable-ev-creds-')

    expect(() =>
      writeProbeEvidence({
        requirement: 'R01',
        testId: 'PROV-02',
        status: 'PASS',
        mode: 'real',
        credentialsPresent: false,
        command: 'pnpm test:probes',
        versions: { codex: '0.180.0' },
        models: [{ provider: 'codex', modelId: 'gpt-5.4', kind: 'real' }],
        rootDir: root,
      }),
    ).toThrow(EvidenceValidationError)

    const notVerified = writeMissingCredentialsEvidence({
      requirement: 'R01',
      testId: 'PROV-02',
      command: 'pnpm test:probes',
      versions: { codex: '0.180.0' },
      reason: 'CONDUCTABLE_TEST_CODEX_HOME is not logged in',
      rootDir: root,
      gitCommit: 'abc1234',
    })
    expect(notVerified.manifest.status).toBe('NOT_VERIFIED')
    expect(notVerified.manifest.credentialsPresent).toBe(false)
    expect(notVerified.manifest.notes).toContain('not logged in')
  })

  it('rejects real-mode PASS when no model identity is declared', () => {
    const root = makeTempDir('conductable-ev-nomodel-')
    expect(() =>
      writeProbeEvidence({
        requirement: 'R03',
        testId: 'MSG-03',
        status: 'PASS',
        mode: 'real',
        credentialsPresent: true,
        command: 'pnpm test:probes',
        versions: {},
        rootDir: root,
      }),
    ).toThrow(EvidenceValidationError)
  })
})

describe('tests/probes/support harness home isolation', () => {
  it('rejects ~/.dsh, ~/.codex, ~/.claude and symlinks targeting them', () => {
    const fakeOwnerHome = makeTempDir('conductable-owner-home-')
    const safeDir = makeTempDir('conductable-safe-home-')
    const symlinkToCodex = join(safeDir, 'sneaky-codex')
    symlinkSync(join(fakeOwnerHome, '.codex'), symlinkToCodex)

    expect(() =>
      assertNotOwnerHarnessHome(join(fakeOwnerHome, '.dsh'), 'dsh', fakeOwnerHome),
    ).toThrow(HarnessIsolationError)
    expect(() =>
      assertNotOwnerHarnessHome(join(fakeOwnerHome, '.codex', 'sub'), 'codex', fakeOwnerHome),
    ).toThrow(HarnessIsolationError)
    expect(() =>
      assertNotOwnerHarnessHome(join(fakeOwnerHome, '.claude'), 'claude', fakeOwnerHome),
    ).toThrow(HarnessIsolationError)
    expect(() => assertNotOwnerHarnessHome(symlinkToCodex, 'codex', fakeOwnerHome)).toThrow(
      HarnessIsolationError,
    )

    const ok = resolveIsolatedHarnessHome(
      'CONDUCTABLE_TEST_CODEX_HOME',
      'codex',
      { CONDUCTABLE_TEST_CODEX_HOME: safeDir },
      fakeOwnerHome,
    )
    expect(ok.ok).toBe(true)

    const missing = resolveIsolatedHarnessHome('CONDUCTABLE_TEST_CODEX_HOME', 'codex', {}, fakeOwnerHome)
    expect(missing.ok).toBe(false)
  })
})
