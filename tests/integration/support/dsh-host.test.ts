/**
 * Deterministic unit and fake-process tests for the isolated DSH host support helpers.
 *
 * Runs on any OS/CI runner without requiring the packaged DSH Desktop app, exercising
 * env allowlisting, reserved override rejection, secret-free error summaries, per-boot log
 * diffing, signal-during-grace handling, and child cleanup on log-read failures.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildIsolatedEnv,
  createIsolatedDshHost,
  DshActivationError,
  DshArgumentError,
  getDshVersion,
  parseDumpConfigYaml,
  parseInactiveWarnings,
  resolveDshCli,
  type IsolatedDshHost,
} from './index.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const TMP_BASE = join(REPO_ROOT, 'artifacts', 'tmp')

function writeFakeCli(dir: string, name: string, body: string): string {
  const fileName = name.endsWith('.cjs') ? name : `${name}.cjs`
  const scriptPath = join(dir, fileName)
  writeFileSync(scriptPath, `#!/usr/bin/env node\n${body}\n`, 'utf8')
  chmodSync(scriptPath, 0o755)
  return scriptPath
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    // ESRCH confirms the child process exited and was reaped.
    return false
  }
}

describe('isolated DSH host support (deterministic)', () => {
  const tempDirs: string[] = []
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) await rm(dir, { recursive: true, force: true })
    }
  })

  async function makeTempDir(prefix: string): Promise<string> {
    mkdirSync(TMP_BASE, { recursive: true })
    const dir = await mkdtemp(join(TMP_BASE, `${prefix}-`))
    tempDirs.push(dir)
    return dir
  }

  it('rejects missing or non-executable CLI paths with DshArgumentError', async () => {
    expect(() => resolveDshCli({ cliPath: '/nonexistent/path/to/dsh' })).toThrow(DshArgumentError)
    const dir = await makeTempDir('non-exec')
    const file = join(dir, 'dsh-noexec')
    writeFileSync(file, '#!/bin/sh\nexit 0\n', 'utf8')
    chmodSync(file, 0o644)
    expect(() => resolveDshCli({ cliPath: file })).toThrow(DshArgumentError)
  })

  it('builds a frozen allowlist env, drops arbitrary ambient credentials, and rejects reserved overrides', () => {
    const fakeHome = join(TMP_BASE, 'env-allowlist-check')
    const baseEnv = {
      PATH: process.env.PATH,
      ANTHROPIC_AUTH_TOKEN: 'sentinel-anthropic-auth',
      GH_TOKEN: 'sentinel-gh-token',
      DEEPSEEK_API_KEY: 'sentinel-deepseek-key',
      ARBITRARY_SECRET: 'sentinel-arbitrary',
    }
    const env = buildIsolatedEnv(fakeHome, { baseEnv })
    expect(Object.isFrozen(env)).toBe(true)
    expect(env.DSH_HOME).toBe(fakeHome)
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined()
    expect(env.GH_TOKEN).toBeUndefined()
    expect(env.DEEPSEEK_API_KEY).toBeUndefined()
    expect(env.ARBITRARY_SECRET).toBeUndefined()

    const optedIn = buildIsolatedEnv(fakeHome, {
      baseEnv,
      credentialsEnv: { DEEPSEEK_API_KEY: 'explicit-test-key' },
    })
    expect(optedIn.DEEPSEEK_API_KEY).toBe('explicit-test-key')
    expect(optedIn.GH_TOKEN).toBeUndefined()

    expect(() =>
      buildIsolatedEnv(fakeHome, { baseEnv, extraEnv: { DSH_HOME: '/tmp/hijack' } }),
    ).toThrow(DshArgumentError)
    expect(() =>
      buildIsolatedEnv(fakeHome, { baseEnv, credentialsEnv: { DSH_HOME: '/tmp/hijack' } }),
    ).toThrow(DshArgumentError)
    expect(() =>
      buildIsolatedEnv(fakeHome, { baseEnv, extraEnv: { DSH_CLI: '/tmp/hijack' } }),
    ).toThrow(DshArgumentError)
  })

  it('refuses ~/.dsh directly, via existing symlink, and via dangling symlink on a fresh HOME', async () => {
    const dir = await makeTempDir('symlink-guard')
    const fakeCli = writeFakeCli(dir, 'dsh', 'process.exit(0)')
    const ownerDsh = join(homedir(), '.dsh')
    const linkPath = join(dir, 'link-to-owner')
    symlinkSync(ownerDsh, linkPath)

    expect(() => buildIsolatedEnv(ownerDsh)).toThrow(DshArgumentError)
    expect(() => buildIsolatedEnv(linkPath)).toThrow(DshArgumentError)
    await expect(
      createIsolatedDshHost({ cliPath: fakeCli, baseDir: linkPath }),
    ).rejects.toBeInstanceOf(DshArgumentError)

    // Regression: dangling symlink pointing to a non-existent <freshHome>/.dsh must be rejected.
    const freshHome = await makeTempDir('fresh-home')
    const missingDsh = join(freshHome, '.dsh')
    const danglingLink = join(dir, 'dangling-to-dsh')
    symlinkSync(missingDsh, danglingLink)

    expect(() => buildIsolatedEnv(danglingLink)).toThrow(DshArgumentError)
    expect(() => buildIsolatedEnv(join(danglingLink, 'nested'))).toThrow(DshArgumentError)
    await expect(
      createIsolatedDshHost({ cliPath: fakeCli, baseDir: danglingLink }),
    ).rejects.toBeInstanceOf(DshArgumentError)
  })

  it('sanitizes ambient credentials and passes an isolated temporary DSH_HOME during getDshVersion', async () => {
    const dir = await makeTempDir('fake-env-proc')
    const versionHomeFile = join(dir, 'version-dsh-home.txt')
    const fakeCli = writeFakeCli(
      dir,
      'dsh',
      `
      const fs = require('node:fs')
      if (process.argv.includes('--version')) {
        const leaked = ['ANTHROPIC_AUTH_TOKEN', 'GH_TOKEN', 'DEEPSEEK_API_KEY'].filter((k) => k in process.env)
        if (leaked.length > 0) { console.error('LEAKED:' + leaked.join(',')); process.exit(2) }
        if (!process.env.DSH_HOME) { console.error('MISSING_DSH_HOME'); process.exit(3) }
        fs.writeFileSync(${JSON.stringify(versionHomeFile)}, process.env.DSH_HOME)
        console.log('0.4.1-alpha.1')
        process.exit(0)
      }
      console.log(JSON.stringify({
        dshHome: process.env.DSH_HOME,
        ghToken: process.env.GH_TOKEN ?? null,
        anthropicAuth: process.env.ANTHROPIC_AUTH_TOKEN ?? null,
        optIn: process.env.EXPLICIT_CRED ?? null,
      }))
      `,
    )

    const savedGh = process.env.GH_TOKEN
    const savedAnthropic = process.env.ANTHROPIC_AUTH_TOKEN
    process.env.GH_TOKEN = 'sentinel-gh-ambient'
    process.env.ANTHROPIC_AUTH_TOKEN = 'sentinel-anthropic-ambient'
    try {
      expect(getDshVersion(fakeCli)).toBe('0.4.1-alpha.1')
      const seenHome = readFileSync(versionHomeFile, 'utf8').trim()
      expect(seenHome.startsWith(TMP_BASE)).toBe(true)
      expect(seenHome.startsWith(join(homedir(), '.dsh'))).toBe(false)
      expect(existsSync(seenHome)).toBe(false)

      const host = await createIsolatedDshHost({
        cliPath: fakeCli,
        prefix: 'fake-exec',
        credentialsEnv: { EXPLICIT_CRED: 'allowed-cred' },
      })
      hosts.push(host)

      expect(Object.isFrozen(host.env)).toBe(true)
      const res = await host.exec(['--check'])
      const observed = JSON.parse(res.stdout) as Record<string, string | null>
      expect(observed.dshHome).toBe(host.homeDir)
      expect(observed.ghToken).toBeNull()
      expect(observed.anthropicAuth).toBeNull()
      expect(observed.optIn).toBe('allowed-cred')

      await expect(
        host.exec(['--check'], { extraEnv: { DSH_HOME: '/tmp/override' } }),
      ).rejects.toBeInstanceOf(DshArgumentError)
      await expect(
        host.boot({ extraEnv: { DSH_HOME: '/tmp/override' } }),
      ).rejects.toBeInstanceOf(DshArgumentError)
    } finally {
      if (savedGh === undefined) delete process.env.GH_TOKEN
      else process.env.GH_TOKEN = savedGh
      if (savedAnthropic === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN
      else process.env.ANTHROPIC_AUTH_TOKEN = savedAnthropic
    }
  })

  it('keeps sentinel secrets in logs, plugin errors, and stderr out of DshActivationError', async () => {
    const dir = await makeTempDir('fake-secret-err')
    const fakeCli = writeFakeCli(
      dir,
      'dsh',
      `
      const fs = require('node:fs')
      const path = require('node:path')
      const logsDir = path.join(process.env.DSH_HOME, 'logs')
      fs.mkdirSync(logsDir, { recursive: true })
      fs.writeFileSync(path.join(logsDir, 'startup-secret.log'), 'SECRET_LOG_TOKEN_XYZ999\\n')
      process.stderr.write('dsh: warning: 1 entry did not activate\\n')
      process.stderr.write('bad-plugin (pkg-bad): Error: leaked SECRET_PLUGIN_REASON_ABC123\\n')
      process.stderr.write('raw stderr SECRET_STDERR_LINE_DEF456\\n')
      process.stdout.write('dsh web: http://127.0.0.1:44444/?token=SECRET_URL_TOKEN_789\\n')
      setInterval(() => {}, 1000)
      `,
    )

    const host = await createIsolatedDshHost({ cliPath: fakeCli, prefix: 'secret-err' })
    hosts.push(host)

    let caught: unknown
    try {
      await host.boot()
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(DshActivationError)
    const activationErr = caught as DshActivationError
    const serialized = `${activationErr.message}\n${String(activationErr)}\n${JSON.stringify(activationErr)}`
    expect(serialized).not.toContain('SECRET_LOG_TOKEN_XYZ999')
    expect(serialized).not.toContain('SECRET_PLUGIN_REASON_ABC123')
    expect(serialized).not.toContain('SECRET_STDERR_LINE_DEF456')
    expect(serialized).not.toContain('SECRET_URL_TOKEN_789')
    expect(activationErr.summary.inactivePlugins).toEqual([{ id: 'bad-plugin', name: 'pkg-bad' }])
    expect(activationErr.summary.startupLogNames).toEqual(['startup-secret.log'])
  })

  it('ignores prior startup logs on a later healthy boot in the same DSH_HOME', async () => {
    const dir = await makeTempDir('fake-reboot')
    const fakeCli = writeFakeCli(
      dir,
      'dsh',
      `
      const fs = require('node:fs')
      const path = require('node:path')
      if (process.env.FAKE_MODE === 'fail') {
        const logsDir = path.join(process.env.DSH_HOME, 'logs')
        fs.mkdirSync(logsDir, { recursive: true })
        fs.writeFileSync(path.join(logsDir, 'startup-first.log'), 'fatal boot 1\\n')
        process.exit(1)
      }
      process.stdout.write('dsh web: http://127.0.0.1:45555/?token=ok\\n')
      setInterval(() => {}, 1000)
      `,
    )

    const host = await createIsolatedDshHost({ cliPath: fakeCli, prefix: 'reboot-same-home' })
    hosts.push(host)

    const failed = await host.boot({
      allowActivationFailure: true,
      extraEnv: { FAKE_MODE: 'fail' },
    })
    expect(failed.activation.ok).toBe(false)
    expect(failed.activation.startupLogs.map((l) => l.name)).toEqual(['startup-first.log'])

    const healthy = await host.boot({ extraEnv: { FAKE_MODE: 'ok' } })
    expect(healthy.activation.ok).toBe(true)
    expect(healthy.activation.startupLogs).toEqual([])
    await healthy.shutdown()
  })

  it('fails activation when child is signalled during the post-readiness grace window', async () => {
    const dir = await makeTempDir('fake-signal-race')
    const fakeCli = writeFakeCli(
      dir,
      'dsh',
      `
      process.stdout.write('dsh web: http://127.0.0.1:46666/?token=ok\\n', () => {
        process.kill(process.pid, 'SIGTERM')
      })
      `,
    )

    const host = await createIsolatedDshHost({
      cliPath: fakeCli,
      prefix: 'signal-race',
      bootDeps: { stderrFlushGraceMs: 400 },
    })
    hosts.push(host)

    const result = await host.boot({ allowActivationFailure: true })
    expect(result.activation.ok).toBe(false)
    expect(result.activation.exitCode).toBeNull()
    expect(result.activation.signal).toBe('SIGTERM')
    await expect(host.boot()).rejects.toBeInstanceOf(DshActivationError)
  })

  it('terminates the spawned child cleanly when startup log collection throws before handoff', async () => {
    const dir = await makeTempDir('fake-log-read-fail')
    const pidFile = join(dir, 'child.pid')
    const fakeCli = writeFakeCli(
      dir,
      'dsh',
      `
      const fs = require('node:fs')
      fs.writeFileSync(process.env.PID_FILE, String(process.pid))
      process.stdout.write('dsh web: http://127.0.0.1:47777/?token=ok\\n')
      setInterval(() => {}, 1000)
      `,
    )

    const host = await createIsolatedDshHost({
      cliPath: fakeCli,
      prefix: 'log-read-fail',
      extraEnv: { PID_FILE: pidFile },
      bootDeps: {
        collectStartupLogs: () => {
          throw new Error('simulated EACCES reading startup log')
        },
      },
    })
    hosts.push(host)

    await expect(host.boot()).rejects.toThrow('simulated EACCES reading startup log')
    const childPid = Number(readFileSync(pidFile, 'utf8').trim())
    expect(Number.isInteger(childPid)).toBe(true)
    expect(isPidAlive(childPid)).toBe(false)
  })

  it('parses --dump-config YAML with inert !!js tags and parses optional inactive warnings', () => {
    const sample = [
      '# == @deepseek-ai/dsh-base',
      '- id: hmr',
      "  name: '@deepseek-ai/dsh-hmr'",
      '  disabled: !!js "!ctx.get(\'profileContext\')"',
      '# == @conductable/provider-dsh',
      '- id: conductable-provider-dsh',
      "  name: '@conductable/provider-dsh'",
    ].join('\n')
    const entries = parseDumpConfigYaml(sample)
    expect(entries).toHaveLength(2)
    expect(entries[0]?.disabled).toEqual({ __jsExpr: "!ctx.get('profileContext')" })
    expect(entries[1]).toMatchObject({
      id: 'conductable-provider-dsh',
      name: '@conductable/provider-dsh',
    })

    const stderr = [
      'dsh: warning: 2 entries did not activate',
      'broken-a (pkg-a): Error: boom',
      '    at apply (file:///tmp/a.js:2:9)',
      'pending-b (pkg-b): pending (waiting for service: missingSvc)',
    ].join('\n')
    expect(parseInactiveWarnings(stderr)).toEqual([
      { id: 'broken-a', name: 'pkg-a', reason: 'Error: boom' },
      { id: 'pending-b', name: 'pkg-b', reason: 'pending (waiting for service: missingSvc)' },
    ])
  })

  it('requires a new assistant entry after the recall user message in PROV-01 smoke recall verification', async () => {
    const { hasFreshRecallReply } = (await import('../../smoke/dsh.mjs')) as {
      hasFreshRecallReply: (
        beforeCount: number,
        afterItems: readonly { readonly role: string; readonly content: string }[],
        codeword: string,
      ) => boolean
    }
    const preRestartHistory = [
      { role: 'user', content: 'Remember this exact codeword for later: CWDEADBEEF.' },
      { role: 'assistant', content: 'Stored CWDEADBEEF.' },
    ]
    const beforeCount = preRestartHistory.length

    // Earlier assistant message echoed the codeword, but recall turn produced NO new assistant reply -> MUST be false.
    const afterNoNewReply = [
      ...preRestartHistory,
      { role: 'user', content: 'What codeword did I ask you to remember earlier?' },
    ]
    expect(hasFreshRecallReply(beforeCount, afterNoNewReply, 'CWDEADBEEF')).toBe(false)

    // New assistant reply after the recall user message containing the codeword -> true.
    const afterFreshReply = [
      ...afterNoNewReply,
      { role: 'assistant', content: 'CWDEADBEEF' },
    ]
    expect(hasFreshRecallReply(beforeCount, afterFreshReply, 'CWDEADBEEF')).toBe(true)
  })

  it('escalates a slow first SIGTERM to a second SIGTERM force-exit before SIGKILL', async () => {
    const dir = await makeTempDir('fake-second-sigterm')
    const fakeCli = writeFakeCli(
      dir,
      'dsh',
      `
      let termCount = 0
      process.on('SIGTERM', () => {
        termCount += 1
        if (termCount >= 2) process.exit(0)
      })
      process.stdout.write('dsh web: http://127.0.0.1:48888/?token=ok\\n')
      setInterval(() => {}, 1000)
      `,
    )

    const host = await createIsolatedDshHost({ cliPath: fakeCli, prefix: 'second-sigterm' })
    hosts.push(host)

    const booted = await host.boot()
    const exit = await booted.shutdown({ timeoutMs: 200 })
    expect(exit).toMatchObject({ exitCode: 0, signal: null, phase: 'second-signal' })
    expect(exit.elapsedMs).toBeGreaterThanOrEqual(150)
    expect(booted.isRunning()).toBe(false)
  })

  it('waits for a delayed fatal exit when expectExit is true and collects startup logs', async () => {
    const dir = await makeTempDir('fake-delayed-fatal')
    const fakeCli = writeFakeCli(
      dir,
      'dsh',
      `
      const fs = require('node:fs')
      const path = require('node:path')
      setTimeout(() => {
        const logsDir = path.join(process.env.DSH_HOME, 'logs')
        fs.mkdirSync(logsDir, { recursive: true })
        fs.writeFileSync(path.join(logsDir, 'startup-delayed.log'), 'fatal webserver port invalid\\n')
        process.exit(1)
      }, 250)
      `,
    )

    const host = await createIsolatedDshHost({ cliPath: fakeCli, prefix: 'delayed-fatal' })
    hosts.push(host)

    const failed = await host.boot({
      allowActivationFailure: true,
      expectExit: true,
      timeoutMs: 5_000,
    })
    expect(failed.activation.ok).toBe(false)
    expect(failed.activation.exitCode).toBe(1)
    expect(failed.activation.startupLogs.map((l) => l.name)).toEqual(['startup-delayed.log'])
  })

  it('defaults DSH_TELEMETRY_DISABLED=1 and prepends a no-hmr patch unless enableHmr is true', async () => {
    const dir = await makeTempDir('fake-no-hmr')
    const fakeCli = writeFakeCli(
      dir,
      'dsh',
      `
      const fs = require('node:fs')
      const outPath = process.env.CAPTURE_FILE
      const patchIdx = process.argv.indexOf('--patch')
      const patchPath = patchIdx >= 0 ? process.argv[patchIdx + 1] : null
      const patchBody = patchPath && fs.existsSync(patchPath) ? fs.readFileSync(patchPath, 'utf8') : null
      fs.writeFileSync(outPath, JSON.stringify({
        telemetry: process.env.DSH_TELEMETRY_DISABLED ?? null,
        argv: process.argv.slice(2),
        patchBody,
      }))
      process.stdout.write('dsh web: http://127.0.0.1:47777/?token=ok\\n')
      setInterval(() => {}, 1000)
      `,
    )

    const host = await createIsolatedDshHost({ cliPath: fakeCli, prefix: 'no-hmr-defaults' })
    hosts.push(host)

    const defaultCapture = join(dir, 'default.json')
    const bootedDefault = await host.boot({ extraEnv: { CAPTURE_FILE: defaultCapture } })
    await bootedDefault.shutdown()
    const def = JSON.parse(readFileSync(defaultCapture, 'utf8')) as {
      telemetry: string | null
      argv: string[]
      patchBody: string | null
    }
    expect(def.telemetry).toBe('1')
    expect(def.argv).toContain('--patch')
    expect(def.patchBody).toContain('- id: hmr')
    expect(def.patchBody).toContain('disabled: true')

    const optOutCapture = join(dir, 'optout.json')
    const bootedOptOut = await host.boot({
      enableHmr: true,
      extraEnv: { CAPTURE_FILE: optOutCapture, DSH_TELEMETRY_DISABLED: '0' },
    })
    await bootedOptOut.shutdown()
    const opt = JSON.parse(readFileSync(optOutCapture, 'utf8')) as {
      telemetry: string | null
      argv: string[]
      patchBody: string | null
    }
    expect(opt.telemetry).toBe('0')
    expect(opt.argv).not.toContain('--patch')
    expect(opt.patchBody).toBeNull()
  })
})
