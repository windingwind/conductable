/**
 * Real-host P0-D storage probe integration test (ADR-0005, R08).
 *
 * Spawns the pinned official DSH 0.4.1-alpha.1 CLI (`DSH_CLI`) with a scrubbed
 * environment in an isolated `DSH_HOME` under `artifacts/tmp/` to verify
 * profile-scoped `node:sqlite` atomicity, same-initial-revision CAS across two
 * handles, consistent backup/restore, restart durability, and two-profile
 * isolation in one home.
 * Will migrate to L4's `tests/integration/support/` harness once PR #5 merges.
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '../../..')
const PINNED_DSH_VERSION = '0.4.1-alpha.1'
const DSH_CLI = process.env.DSH_CLI ?? '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
const PROBE_PLUGIN = resolve(import.meta.dirname, 'p0-d-probe-plugin.mjs')

interface ProbeRecord {
  readonly ts: string
  readonly phase: string
  readonly probe: string
  readonly status?: string
  readonly [key: string]: unknown
}

function scrubbedEnv(dshHome: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? dshHome,
    TMPDIR: process.env.TMPDIR ?? '/tmp',
    LANG: process.env.LANG ?? 'en_US.UTF-8',
    DSH_HOME: dshHome,
    DSH_TELEMETRY_DISABLED: '1',
    ...extra,
  }
  return env
}

function runDsh(dshHome: string, args: readonly string[], envExtra: Record<string, string> = {}) {
  return spawnSync(DSH_CLI, args, {
    cwd: dshHome,
    env: scrubbedEnv(dshHome, envExtra),
    encoding: 'utf8',
    timeout: 30_000,
  })
}

function writePatches(runDir: string, workspaceDir: string): { patchWithProbe: string; patchDisabledProbe: string } {
  const base = [
    '- id: headless-startup',
    '  disabled: true',
    '- id: headless-runner',
    '  disabled: true',
    '- id: sandbox-policy',
    '  inject: []',
    '  config:',
    '    mode: workspace-write',
    `    workspaceRoot: ${JSON.stringify(workspaceDir)}`,
    '    additionalWritableRoots: []',
  ]
  const patchWithProbe = join(runDir, 'probe-patch.yml')
  const patchDisabledProbe = join(runDir, 'disabled-patch.yml')
  writeFileSync(
    patchWithProbe,
    [...base, '- insert:', '    - id: conductable-p0-d-storage-probe', `      name: ${JSON.stringify(PROBE_PLUGIN)}`, ''].join('\n'),
    'utf8',
  )
  writeFileSync(patchDisabledProbe, [...base, ''].join('\n'), 'utf8')
  return { patchWithProbe, patchDisabledProbe }
}

function assertTraceRecords(traceFile: string): void {
  const records: ProbeRecord[] = readFileSync(traceFile, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as ProbeRecord)
  const byProbe = new Map(records.map(r => [`${r.phase}:${r.probe}`, r]))

  const nativeSurface = byProbe.get('write:dsh-native-storage-surface')
  expect(nativeSurface?.hostRuntimeVersion).toBe(PINNED_DSH_VERSION)
  expect(nativeSurface?.pathResolver).toBe('dshPath')
  expect(nativeSurface?.resolvedInsideProfileDataDir).toBe(true)
  expect(nativeSurface?.hasStorageService).toBe(true)
  expect(nativeSurface?.hasStorageDomainService).toBe(true)
  expect(nativeSurface?.hasJsonBackend).toBe(true)
  expect(nativeSurface?.hasSqliteBackend).toBe(false)
  expect(nativeSurface?.jsonBackendFacets).toEqual(['kv'])
  expect(nativeSurface?.domainFacilityMethods).toEqual(['closeAll', 'get', 'open'])
  expect(nativeSurface?.unknownSurfaceDetected).toBe(false)

  for (const key of [
    'write:fail-closed-profile-scope',
    'write:atomic-business-plus-outbox',
    'write:injected-exception-rollback',
    'write:unique-constraint-and-rollback',
    'write:cas-conflict',
    'write:consistent-backup-and-restore',
    'write:failure-cleanup-and-reopen',
    'verify:restart-durability',
    'write-marker:profile-isolation-p0d-alpha',
    'write-marker:profile-isolation-p0d-beta',
    'verify-isolation:profile-isolation-p0d-alpha',
    'verify-isolation:profile-isolation-p0d-beta',
  ]) {
    expect(byProbe.get(key)?.status, key).toBe('PASS')
  }
}

describe('P0-D real-host storage probe (DSH 0.4.1-alpha.1)', () => {
  it('proves native KV surface, profile isolation, CAS/UNIQUE conflicts, consistent backup/restore, and restart durability', () => {
    expect(existsSync(DSH_CLI), `pinned DSH CLI must exist at ${DSH_CLI}`).toBe(true)

    const runDir = join(ROOT, 'artifacts', 'tmp', `p0-d-storage-${Date.now()}`)
    const dshHome = join(runDir, 'dsh-home')
    const workspaceDir = join(runDir, 'workspace')
    const traceFile = join(runDir, 'trace.jsonl')
    mkdirSync(dshHome, { recursive: true })
    mkdirSync(workspaceDir, { recursive: true })
    const { patchWithProbe, patchDisabledProbe } = writePatches(runDir, workspaceDir)

    try {
      const versionCheck = runDsh(dshHome, ['--version'])
      expect(versionCheck.status).toBe(0)
      expect(versionCheck.stdout.trim()).toBe(PINNED_DSH_VERSION)

      const runAlphaWrite = runDsh(
        dshHome,
        ['--profile', 'p0d-alpha', '--from-default-profile', 'headless', '--patch', patchWithProbe],
        { P0_D_PHASE: 'write', P0_D_TRACE_FILE: traceFile },
      )
      expect(runAlphaWrite.status, `alpha write failed:\n${runAlphaWrite.stderr}`).toBe(0)

      // Disable plugin patch, verify DB file remains on disk, then re-enable and verify durability
      const dumpDisabled = runDsh(dshHome, ['--profile', 'p0d-alpha', '--patch', patchDisabledProbe, '--dump-config'])
      expect(dumpDisabled.status).toBe(0)
      expect(dumpDisabled.stdout).not.toContain('conductable-p0-d-storage-probe')
      const alphaDb = join(dshHome, 'data', 'profiles', 'p0d-alpha', 'conductable-p0-d', 'probe.sqlite')
      expect(existsSync(alphaDb)).toBe(true)

      const runAlphaVerify = runDsh(dshHome, ['--profile', 'p0d-alpha', '--patch', patchWithProbe], {
        P0_D_PHASE: 'verify',
        P0_D_TRACE_FILE: traceFile,
      })
      expect(runAlphaVerify.status, `alpha verify failed:\n${runAlphaVerify.stderr}`).toBe(0)

      // Two-profile isolation in the same DSH_HOME: alpha and beta cannot see each other's rows
      expect(
        runDsh(dshHome, ['--profile', 'p0d-alpha', '--patch', patchWithProbe], {
          P0_D_PHASE: 'write-marker',
          P0_D_FOREIGN_MARKER: 'marker-p0d-beta',
          P0_D_TRACE_FILE: traceFile,
        }).status,
      ).toBe(0)
      expect(
        runDsh(dshHome, ['--profile', 'p0d-beta', '--from-default-profile', 'headless', '--patch', patchWithProbe], {
          P0_D_PHASE: 'write-marker',
          P0_D_FOREIGN_MARKER: 'marker-p0d-alpha',
          P0_D_TRACE_FILE: traceFile,
        }).status,
      ).toBe(0)
      expect(
        runDsh(dshHome, ['--profile', 'p0d-alpha', '--patch', patchWithProbe], {
          P0_D_PHASE: 'verify-isolation',
          P0_D_FOREIGN_MARKER: 'marker-p0d-beta',
          P0_D_TRACE_FILE: traceFile,
        }).status,
      ).toBe(0)
      expect(
        runDsh(dshHome, ['--profile', 'p0d-beta', '--patch', patchWithProbe], {
          P0_D_PHASE: 'verify-isolation',
          P0_D_FOREIGN_MARKER: 'marker-p0d-alpha',
          P0_D_TRACE_FILE: traceFile,
        }).status,
      ).toBe(0)

      assertTraceRecords(traceFile)
      if (process.env.P0_D_SAVE_TRACE) {
        const dest = resolve(ROOT, process.env.P0_D_SAVE_TRACE)
        mkdirSync(dirname(dest), { recursive: true })
        copyFileSync(traceFile, dest)
      }
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  }, 90_000)
})
