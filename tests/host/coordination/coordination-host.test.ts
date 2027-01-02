/**
 * Real-host integration & restart-durability test for `@conductable/coordination` (R04; ADR-0010).
 *
 * Boots the pinned official DSH 0.4.1-alpha.1 CLI (`DSH_CLI`) with a scrubbed environment in an
 * isolated `DSH_HOME` under `artifacts/tmp/`, mounts the built `@conductable/session`,
 * `@conductable/organization`, and `@conductable/coordination` plugins across two separate host
 * processes, and verifies bound-client `BoundClientV1.coordination`, synchronous terminal-task
 * authority fencing, command-ledger idempotency, and SQLite persistence across host restarts.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '../../..')
const PINNED_DSH_VERSION = '0.4.1-alpha.1'
const DSH_CLI = process.env.DSH_CLI ?? '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
const SESSION_PLUGIN = resolve(ROOT, 'packages/session/lib/index.js')
const ORG_PLUGIN = resolve(ROOT, 'packages/organization/lib/index.js')
const COORD_PLUGIN = resolve(ROOT, 'packages/coordination/lib/index.js')
const DRIVER_PLUGIN = resolve(import.meta.dirname, 'coordination-host-driver.mjs')

function scrubbedEnv(dshHome: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? dshHome,
    TMPDIR: process.env.TMPDIR ?? '/tmp',
    LANG: process.env.LANG ?? 'en_US.UTF-8',
    DSH_HOME: dshHome,
    DSH_TELEMETRY_DISABLED: '1',
    ...extra,
  }
}

function runDsh(dshHome: string, args: readonly string[], envExtra: Record<string, string> = {}) {
  return spawnSync(DSH_CLI, args, {
    cwd: dshHome,
    env: scrubbedEnv(dshHome, envExtra),
    encoding: 'utf8',
    timeout: 30_000,
  })
}

describe('Real-host integration and restart durability (@conductable/coordination)', () => {
  it('activates BoundClientV1.coordination, enforces terminal-task grant fence, persists tasks/ledger, and fences stale leases on Boot 2 recovery across DSH host restarts', () => {
    expect(existsSync(DSH_CLI), `pinned DSH CLI must exist at ${DSH_CLI}`).toBe(true)
    expect(existsSync(SESSION_PLUGIN), 'build @conductable/session before running host test').toBe(true)
    expect(existsSync(ORG_PLUGIN), 'build @conductable/organization before running host test').toBe(true)
    expect(existsSync(COORD_PLUGIN), 'build @conductable/coordination before running host test').toBe(true)

    const tmpBase = join(ROOT, 'artifacts', 'tmp')
    mkdirSync(tmpBase, { recursive: true })
    const runDir = mkdtempSync(join(tmpBase, 'coord-host-restart-'))
    const dshHome = join(runDir, 'dsh-home')
    const workspaceDir = join(runDir, 'workspace')
    const traceFile = join(runDir, 'trace.jsonl')
    const patchFile = join(runDir, 'patch.yml')
    mkdirSync(dshHome, { recursive: true })
    mkdirSync(workspaceDir, { recursive: true })

    writeFileSync(
      patchFile,
      [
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
        '- insert:',
        '    - id: conductable-session',
        `      name: ${JSON.stringify(SESSION_PLUGIN)}`,
        '    - id: conductable-organization',
        `      name: ${JSON.stringify(ORG_PLUGIN)}`,
        '    - id: conductable-coordination',
        `      name: ${JSON.stringify(COORD_PLUGIN)}`,
        '    - id: conductable-coordination-host-driver',
        `      name: ${JSON.stringify(DRIVER_PLUGIN)}`,
        '',
      ].join('\n'),
      'utf8',
    )

    try {
      const version = runDsh(dshHome, ['--version'])
      expect(version.status).toBe(0)
      expect(version.stdout.trim()).toBe(PINNED_DSH_VERSION)

      const seed = runDsh(
        dshHome,
        ['--profile', 'coord-host-test', '--from-default-profile', 'headless', '--patch', patchFile],
        { COORD_HOST_PHASE: 'seed', COORD_HOST_TRACE_FILE: traceFile },
      )
      expect(seed.status, `seed phase failed:\nstdout=${seed.stdout}\nstderr=${seed.stderr}`).toBe(0)
      expect(existsSync(traceFile), `seed phase exited 0 without writing trace:\nstdout=${seed.stdout}\nstderr=${seed.stderr}`).toBe(true)

      const verify = runDsh(
        dshHome,
        ['--profile', 'coord-host-test', '--patch', patchFile],
        { COORD_HOST_PHASE: 'verify', COORD_HOST_TRACE_FILE: traceFile },
      )
      const tracePreview = existsSync(traceFile) ? readFileSync(traceFile, 'utf8') : '(no trace)'
      expect(
        verify.status,
        `verify phase failed:\nstdout=${verify.stdout}\nstderr=${verify.stderr}\ntrace=${tracePreview}`,
      ).toBe(0)

      const records = readFileSync(traceFile, 'utf8')
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as {
              phase: string
              status: string
              t3LeaseId?: string
              stage1Status?: string
              stage5Status?: string
              staleLeaseFenced?: boolean
              t3RunStateAfterRestart?: string
            },
        )
      const seedRecord = records.find((r) => r.phase === 'seed')
      const verifyRecord = records.find((r) => r.phase === 'verify')
      expect(seedRecord?.status).toBe('PASS')
      expect(verifyRecord?.status).toBe('PASS')
      expect(typeof seedRecord?.t3LeaseId === 'string' && seedRecord.t3LeaseId.length > 0).toBe(true)
      expect(verifyRecord?.stage1Status).toBe('ready')
      expect(verifyRecord?.stage5Status).toBe('ready')
      expect(verifyRecord?.staleLeaseFenced).toBe(true)
      expect(verifyRecord?.t3RunStateAfterRestart).toBe('in-doubt')

      expect(existsSync(join(dshHome, 'data', 'profiles', 'coord-host-test', 'conductable-coordination', 'coordination.sqlite'))).toBe(true)
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  }, 60_000)
})
