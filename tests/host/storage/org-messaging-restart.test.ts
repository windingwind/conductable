/**
 * Real-host restart durability integration test for `@conductable/organization`
 * and `@conductable/messaging` (R02, R03, R08).
 *
 * Boots the pinned official DSH 0.4.1-alpha.1 CLI (`DSH_CLI`) with a scrubbed
 * environment in an isolated `DSH_HOME` under `artifacts/tmp/`, mounts the built
 * `@conductable/organization` and `@conductable/messaging` plugins across two
 * separate host processes, and verifies organization + inbox state survive restart.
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
const MSG_PLUGIN = resolve(ROOT, 'packages/messaging/lib/index.js')
const DRIVER_PLUGIN = resolve(import.meta.dirname, 'org-messaging-restart-plugin.mjs')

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

describe('Real-host restart durability (@conductable/organization + @conductable/messaging)', () => {
  it('persists org entities, binding epochs, grants, and durable messages across DSH host restarts', () => {
    expect(existsSync(DSH_CLI), `pinned DSH CLI must exist at ${DSH_CLI}`).toBe(true)
    expect(existsSync(SESSION_PLUGIN), 'build @conductable/session before running integration test').toBe(true)
    expect(existsSync(ORG_PLUGIN), 'build @conductable/organization before running integration test').toBe(true)
    expect(existsSync(MSG_PLUGIN), 'build @conductable/messaging before running integration test').toBe(true)

    const tmpBase = join(ROOT, 'artifacts', 'tmp')
    mkdirSync(tmpBase, { recursive: true })
    const runDir = mkdtempSync(join(tmpBase, 'org-msg-restart-'))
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
        '    - id: conductable-messaging',
        `      name: ${JSON.stringify(MSG_PLUGIN)}`,
        '    - id: conductable-org-msg-restart-driver',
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
        ['--profile', 'org-msg-test', '--from-default-profile', 'headless', '--patch', patchFile],
        { ORG_MSG_PHASE: 'seed', ORG_MSG_TRACE_FILE: traceFile },
      )
      expect(seed.status, `seed phase failed:\n${seed.stderr}`).toBe(0)
      expect(existsSync(traceFile), `seed phase exited 0 without writing trace:\nstdout=${seed.stdout}\nstderr=${seed.stderr}`).toBe(true)

      const verify = runDsh(
        dshHome,
        ['--profile', 'org-msg-test', '--patch', patchFile],
        { ORG_MSG_PHASE: 'verify', ORG_MSG_TRACE_FILE: traceFile },
      )
      expect(verify.status, `verify phase failed:\n${verify.stderr}`).toBe(0)

      const records = readFileSync(traceFile, 'utf8')
        .trim()
        .split('\n')
        .map(line => JSON.parse(line) as { phase: string; status: string })
      expect(records.find(r => r.phase === 'seed')?.status).toBe('PASS')
      expect(records.find(r => r.phase === 'verify')?.status).toBe('PASS')

      expect(existsSync(join(dshHome, 'data', 'profiles', 'org-msg-test', 'conductable-organization', 'organization.sqlite'))).toBe(true)
      expect(existsSync(join(dshHome, 'data', 'profiles', 'org-msg-test', 'conductable-messaging', 'messaging.sqlite'))).toBe(true)
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  }, 60_000)
})
