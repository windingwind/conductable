/**
 * Deterministic L1 integration tests for the local L3 Codex probe harness:
 * verifies `~/.codex` rejection independent of ambient env, `NOT_VERIFIED` preflight semantics,
 * native approval payload/digest sensitivity verification, and redacted evidence output.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildIsolatedCodexEnv,
  checkL3CodexPreflight,
  formatProbeCommand,
  resolveDedicatedCodexHome,
  verifyNativeApprovalPayloadAndDigest,
  writeL3Evidence,
} from '../../probes/codex/l3-codex-harness.js'
import { EvidenceValidationError } from '../../probes/support/index.js'
import {
  buildIsolatedSmokeCodexEnv,
  preflightChecks as smokePreflightChecks,
  resolveDedicatedTestCodexHome as resolveSmokeCodexHome,
} from '../../smoke/codex.mjs'

describe('L3(codex) harness preflight, approval binding check, and evidence redaction', () => {
  it('rejects unset or ~/.codex home independent of ambient CONDUCTABLE_TEST_CODEX_HOME and strips ambient API keys', () => {
    const prevHome = process.env['CONDUCTABLE_TEST_CODEX_HOME']
    const prevOpenAi = process.env['OPENAI_API_KEY']
    try {
      delete process.env['CONDUCTABLE_TEST_CODEX_HOME']
      process.env['OPENAI_API_KEY'] = 'SENTINEL_AMBIENT_KEY'

      expect(resolveDedicatedCodexHome(undefined)).toBeNull()
      expect(resolveDedicatedCodexHome(null)).toBeNull()
      expect(resolveDedicatedCodexHome('')).toBeNull()
      expect(resolveDedicatedCodexHome(join(homedir(), '.codex'))).toBeNull()

      const preflightUnset = checkL3CodexPreflight(undefined)
      expect(preflightUnset.ready).toBe(false)
      if (!preflightUnset.ready) expect(preflightUnset.status).toBe('NOT_VERIFIED')

      const preflightUserHome = checkL3CodexPreflight(join(homedir(), '.codex'))
      expect(preflightUserHome.ready).toBe(false)
      if (!preflightUserHome.ready) expect(preflightUserHome.status).toBe('NOT_VERIFIED')

      const childEnv = buildIsolatedCodexEnv('/tmp/conductable-test-homes/codex')
      expect(childEnv['CODEX_HOME']).toBe('/tmp/conductable-test-homes/codex')
      expect(childEnv['OPENAI_API_KEY']).toBeUndefined()
      expect(formatProbeCommand('tests/probes/codex/l3-interrupt-resume.test.ts', null)).toBe(
        'pnpm test:probes tests/probes/codex/l3-interrupt-resume.test.ts',
      )
      expect(formatProbeCommand('tests/probes/codex/l3-interrupt-resume.test.ts', '/tmp/custom')).toBe(
        'CONDUCTABLE_TEST_CODEX_HOME=<TEST_CODEX_HOME> pnpm test:probes tests/probes/codex/l3-interrupt-resume.test.ts',
      )
    } finally {
      if (prevHome === undefined) delete process.env['CONDUCTABLE_TEST_CODEX_HOME']
      else process.env['CONDUCTABLE_TEST_CODEX_HOME'] = prevHome
      if (prevOpenAi === undefined) delete process.env['OPENAI_API_KEY']
      else process.env['OPENAI_API_KEY'] = prevOpenAi
    }
  })

  it('ambient-only CODEX_HOME/OPENAI_API_KEY yields NOT_VERIFIED, while ambient + designated selects designated with zero ambient credentials in child env', () => {
    const canonicalTmp = realpathSync(tmpdir())
    const ambientHome = join(canonicalTmp, 'ambient-codex-home-forbidden')
    const designatedHome = join(canonicalTmp, 'designated-codex-test-home')
    const ambientOnlyEnv: NodeJS.ProcessEnv = {
      PATH: process.env['PATH'],
      CODEX_HOME: ambientHome,
      OPENAI_API_KEY: 'SENTINEL_AMBIENT_OPENAI_KEY',
      CODEX_API_KEY: 'SENTINEL_AMBIENT_CODEX_KEY',
    }

    // Ambient-only (CONDUCTABLE_TEST_CODEX_HOME unset): both probe harness and smoke preflight report NOT_VERIFIED.
    const probeAmbientOnly = checkL3CodexPreflight(ambientOnlyEnv['CONDUCTABLE_TEST_CODEX_HOME'], ambientOnlyEnv)
    expect(probeAmbientOnly.ready).toBe(false)
    if (!probeAmbientOnly.ready) expect(probeAmbientOnly.status).toBe('NOT_VERIFIED')

    expect(resolveSmokeCodexHome(ambientOnlyEnv)).toBeNull()
    const smokeAmbientOnly = smokePreflightChecks({ ok: true }, ambientOnlyEnv)
    expect(smokeAmbientOnly.blocked?.status).toBe('NOT_VERIFIED')

    // Smoke helper also rejects ~/.codex and subdirectories under ~/.codex.
    expect(resolveSmokeCodexHome({ CONDUCTABLE_TEST_CODEX_HOME: join(homedir(), '.codex') })).toBeNull()
    expect(resolveSmokeCodexHome({ CONDUCTABLE_TEST_CODEX_HOME: join(homedir(), '.codex', 'nested') })).toBeNull()

    // Ambient + designated: both child env builders select designated home and strip ambient keys.
    const ambientPlusDesignated: NodeJS.ProcessEnv = {
      ...ambientOnlyEnv,
      CONDUCTABLE_TEST_CODEX_HOME: designatedHome,
    }
    expect(resolveDedicatedCodexHome(ambientPlusDesignated['CONDUCTABLE_TEST_CODEX_HOME'])).toBe(designatedHome)
    expect(resolveSmokeCodexHome(ambientPlusDesignated)).toBe(designatedHome)

    const probeChildEnv = buildIsolatedCodexEnv(designatedHome, ambientPlusDesignated)
    expect(probeChildEnv['CODEX_HOME']).toBe(designatedHome)
    expect(probeChildEnv['CODEX_HOME']).not.toBe(ambientHome)
    expect(probeChildEnv['OPENAI_API_KEY']).toBeUndefined()
    expect(probeChildEnv['CODEX_API_KEY']).toBeUndefined()

    const smokeChildEnv = buildIsolatedSmokeCodexEnv(designatedHome, ambientPlusDesignated)
    expect(smokeChildEnv['CODEX_HOME']).toBe(designatedHome)
    expect(smokeChildEnv['CODEX_HOME']).not.toBe(ambientHome)
    expect(smokeChildEnv['OPENAI_API_KEY']).toBeUndefined()
    expect(smokeChildEnv['CODEX_API_KEY']).toBeUndefined()
  })

  it('launches zero codex processes on absent/invalid designation even when parent process.env has CONDUCTABLE_TEST_CODEX_HOME set', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'conductable-codex-stub-'))
    const stubBin = join(tmpDir, 'codex')
    const markerFile = join(tmpDir, 'codex-invoked.log')
    const prevParent = process.env['CONDUCTABLE_TEST_CODEX_HOME']
    try {
      const parentDesignated = mkdtempSync(join(tmpDir, 'parent-home-'))
      writeFileSync(
        stubBin,
        `#!/bin/sh\necho "$*|$CODEX_HOME" >> "${markerFile}"\necho "codex-cli 0.180.0"\necho "Logged in"\n`,
        'utf8',
      )
      chmodSync(stubBin, 0o755)
      process.env['CONDUCTABLE_TEST_CODEX_HOME'] = parentDesignated

      const undesignatedSourceEnv: NodeJS.ProcessEnv = {
        PATH: `${tmpDir}:${process.env['PATH'] ?? ''}`,
        CODEX_HOME: join(tmpDir, 'ambient-home'),
        OPENAI_API_KEY: 'SENTINEL_AMBIENT_OPENAI_KEY',
      }

      // Omitted rawEnv must read undesignatedSourceEnv (NOT parent process.env) and launch nothing.
      const resOmitted = checkL3CodexPreflight(undefined, undesignatedSourceEnv)
      expect(resOmitted.ready).toBe(false)
      if (!resOmitted.ready) expect(resOmitted.status).toBe('NOT_VERIFIED')
      expect(resOmitted.versions.codex).toBeNull()

      // Invalid ~/.codex designation must also launch nothing.
      const resOwnerHome = checkL3CodexPreflight(join(homedir(), '.codex'), undesignatedSourceEnv)
      expect(resOwnerHome.ready).toBe(false)
      if (!resOwnerHome.ready) expect(resOwnerHome.status).toBe('NOT_VERIFIED')
      expect(resOwnerHome.versions.codex).toBeNull()

      // Smoke preflight on undesignated sourceEnv must also return NOT_VERIFIED and launch nothing.
      const smokeRes = smokePreflightChecks({ ok: true }, undesignatedSourceEnv)
      expect(smokeRes.blocked?.status).toBe('NOT_VERIFIED')

      expect(existsSync(markerFile)).toBe(false)
    } finally {
      if (prevParent === undefined) delete process.env['CONDUCTABLE_TEST_CODEX_HOME']
      else process.env['CONDUCTABLE_TEST_CODEX_HOME'] = prevParent
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('verifies native MCP approval payload carries to/body and digest changes when mutating either argument', () => {
    const validTraces = [
      {
        ts: '2027-01-01T00:00:00.000Z',
        dir: 'in' as const,
        generation: 1,
        frame: {
          id: 0,
          method: 'mcpServer/elicitation/request',
          params: {
            threadId: 't-1',
            turnId: 'u-1',
            serverName: 'conductable',
            _meta: {
              tool_name: 'conductable_send_message',
              tool_params: { to: 'l3-approval-target', body: 'L3-BOUND-APPROVAL' },
            },
          },
        },
      },
    ]

    const ok = verifyNativeApprovalPayloadAndDigest(validTraces, '0', 'l3-approval-target', 'L3-BOUND-APPROVAL')
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.mapperDigestSensitiveToTo).toBe(true)
      expect(ok.mapperDigestSensitiveToBody).toBe(true)
    }

    const missingArgsTraces = [
      {
        ts: '2027-01-01T00:00:00.000Z',
        dir: 'in' as const,
        generation: 1,
        frame: {
          id: 1,
          method: 'mcpServer/elicitation/request',
          params: { threadId: 't-1', turnId: 'u-1', serverName: 'conductable', _meta: { tool_name: 'conductable_send_message' } },
        },
      },
    ]
    const missing = verifyNativeApprovalPayloadAndDigest(missingArgsTraces, '1', 'l3-approval-target', 'L3-BOUND-APPROVAL')
    expect(missing.ok).toBe(false)
  })

  it('writes manifest.json with versions/command and scrubs secrets from trace.jsonl', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'conductable-l3-evidence-'))
    const secret = 'SENTINEL_L3_EVIDENCE_SECRET'
    try {
      const { manifestPath, tracePath } = writeL3Evidence({
        caseId: 'l3-unit-check',
        status: 'NOT_VERIFIED',
        credentialsPresent: false,
        command: 'pnpm test:probes',
        versions: { node: process.version, codex: 'codex-cli 0.180.0', conductableCommit: 'abc1234' },
        testCodexHome: '/tmp/conductable-test-homes/codex',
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
        rootDir: tmp,
      })

      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
      expect(manifest['status']).toBe('NOT_VERIFIED')
      expect(manifest['test']).toBe('PROV-02')
      expect(manifest['mode']).toBe('real')
      expect(manifest['credentialsPresent']).toBe(false)
      expect(manifest['command']).toBe('pnpm test:probes')
      expect(manifest['conductableCommit']).toBe('abc1234')
      expect(manifest['versions']).toMatchObject({ codex: 'codex-cli 0.180.0' })

      expect(tracePath).not.toBeNull()
      if (!tracePath) throw new Error('expected tracePath')
      const traceRaw = readFileSync(tracePath, 'utf8')
      expect(traceRaw).not.toContain(secret)
      expect(traceRaw).toContain('<REDACTED_L3_SECRET>')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('rejects real PASS without affirmative credentials or reported model ID, and records reported model ID when present', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'conductable-l3-pass-guard-'))
    try {
      // Negative control 1: null testCodexHome / missing credentials cannot write PASS.
      expect(() =>
        writeL3Evidence({
          caseId: 'l3-no-creds-pass',
          status: 'PASS',
          credentialsPresent: true,
          command: 'pnpm test:probes',
          versions: { node: process.version, codex: null, conductableCommit: 'abc1234' },
          testCodexHome: null,
          expected: {},
          actual: {},
          notes: 'should reject',
          rootDir: tmp,
        }),
      ).toThrowError(EvidenceValidationError)

      // Negative control 2: credentials present but no reported model ID cannot write PASS.
      expect(() =>
        writeL3Evidence({
          caseId: 'l3-no-model-pass',
          status: 'PASS',
          credentialsPresent: true,
          command: 'pnpm test:probes',
          versions: { node: process.version, codex: 'codex-cli 0.180.0', conductableCommit: 'abc1234' },
          testCodexHome: '/tmp/conductable-test-homes/codex',
          expected: { ok: true },
          actual: { ok: true },
          notes: 'should reject without model',
          rootDir: tmp,
        }),
      ).toThrowError(EvidenceValidationError)

      // Positive control: reported model from thread/start response + affirmative credentials succeeds.
      const { manifestPath } = writeL3Evidence({
        caseId: 'l3-valid-pass',
        status: 'PASS',
        credentialsPresent: true,
        command: 'CONDUCTABLE_TEST_CODEX_HOME=<TEST_CODEX_HOME> pnpm test:probes',
        versions: { node: process.version, codex: 'codex-cli 0.180.0', conductableCommit: 'abc1234' },
        testCodexHome: '/tmp/conductable-test-homes/codex',
        expected: { ok: true },
        actual: { ok: true },
        notes: 'verified',
        rawTraces: [
          {
            dir: 'in',
            generation: 1,
            ts: '2027-01-01T00:00:00.000Z',
            frame: { id: 1, result: { model: 'gpt-5.4', thread: { id: 't-1' } } },
          },
        ],
        rootDir: tmp,
      })

      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
      expect(manifest['status']).toBe('PASS')
      expect(manifest['credentialsPresent']).toBe(true)
      expect(manifest['models']).toEqual([{ provider: 'codex', modelId: 'gpt-5.4', kind: 'real' }])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
