/**
 * Unit and real-host integration tests for the shared isolated DSH host harness.
 *
 * Verifies CLI resolution, credential stripping, YAML/warning parsing, plugin installation,
 * clean boot/shutdown, optional plugin failure detection, and fatal startup-*.log collection.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertHasPlugin,
  assertNoPlugin,
  buildIsolatedEnv,
  createIsolatedDshHost,
  DshActivationError,
  getDshVersion,
  parseDumpConfigYaml,
  parseInactiveWarnings,
  resolveDshCli,
  type IsolatedDshHost,
} from '../support/index.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const PROVIDER_DSH_DIR = join(REPO_ROOT, 'packages', 'provider-dsh')

function writeFixturePlugin(
  parentDir: string,
  opts: { dirName: string; pkgName: string; id: string; code: string },
): string {
  const dir = join(parentDir, opts.dirName)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify(
      {
        name: opts.pkgName,
        version: '0.0.0',
        type: 'module',
        main: 'index.js',
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      },
      null,
      2,
    ),
  )
  writeFileSync(
    join(dir, 'cordis.patch.yml'),
    `- insert:\n    - id: ${opts.id}\n      name: ${opts.pkgName}\n`,
  )
  writeFileSync(join(dir, 'index.js'), opts.code)
  return dir
}

describe('isolated DSH host support helpers (unit)', () => {
  it('resolves the pinned dsh CLI and honors explicit override', () => {
    const cli = resolveDshCli()
    expect(existsSync(cli)).toBe(true)
    expect(() => resolveDshCli({ cliPath: '/nonexistent/path/to/dsh' })).toThrow(/dsh CLI not found/i)
  })

  it('isolates DSH_HOME and strips implicit credentials unless opted in', () => {
    const fakeHome = join(REPO_ROOT, 'artifacts', 'tmp', 'env-check')
    const baseEnv = {
      PATH: process.env.PATH,
      DEEPSEEK_API_KEY: 'secret-should-not-leak',
      OPENAI_API_KEY: 'openai-secret',
      ANTHROPIC_API_KEY: 'anthropic-secret',
      DSH_API_KEY: 'dsh-secret',
    }
    const stripped = buildIsolatedEnv(fakeHome, { baseEnv })
    expect(stripped.DSH_HOME).toBe(fakeHome)
    expect(stripped.DEEPSEEK_API_KEY).toBeUndefined()
    expect(stripped.OPENAI_API_KEY).toBeUndefined()
    expect(stripped.ANTHROPIC_API_KEY).toBeUndefined()
    expect(stripped.DSH_API_KEY).toBeUndefined()

    const optedIn = buildIsolatedEnv(fakeHome, {
      baseEnv,
      credentialsEnv: { DEEPSEEK_API_KEY: 'explicit-test-key' },
    })
    expect(optedIn.DEEPSEEK_API_KEY).toBe('explicit-test-key')
    expect(optedIn.OPENAI_API_KEY).toBeUndefined()
  })

  it('parses --dump-config YAML with !!js tags without executing expressions', () => {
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
    expect(entries[0]?.id).toBe('hmr')
    expect(entries[0]?.disabled).toEqual({ __jsExpr: "!ctx.get('profileContext')" })
    expect(entries[1]).toMatchObject({
      id: 'conductable-provider-dsh',
      name: '@conductable/provider-dsh',
    })
  })

  it('parses optional plugin activation warnings from stderr', () => {
    const stderr = [
      'dsh: warning: 2 entries did not activate',
      'broken-a (pkg-a): Error: boom',
      '    at apply (file:///tmp/a.js:2:9)',
      'pending-b (pkg-b): pending (waiting for service: missingSvc)',
    ].join('\n')
    const inactive = parseInactiveWarnings(stderr)
    expect(inactive).toEqual([
      { id: 'broken-a', name: 'pkg-a', reason: 'Error: boom' },
      { id: 'pending-b', name: 'pkg-b', reason: 'pending (waiting for service: missingSvc)' },
    ])
  })
})

describe('isolated DSH host harness (real pinned dsh)', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
  })

  it('creates an isolated DSH_HOME under artifacts/tmp, adds @conductable/provider-dsh, dumps config, boots cleanly and shuts down', async () => {
    const version = getDshVersion()
    expect(version).toMatch(/^0\.4\./)

    const host = await createIsolatedDshHost({ prefix: 'harness-clean' })
    hosts.push(host)

    expect(host.homeDir.startsWith(join(REPO_ROOT, 'artifacts', 'tmp'))).toBe(true)
    expect(host.homeDir.startsWith(join(homedir(), '.dsh'))).toBe(false)

    await host.pluginAdd(PROVIDER_DSH_DIR)

    const dump = await host.dumpConfig()
    assertHasPlugin(dump, { id: 'conductable-provider-dsh', name: '@conductable/provider-dsh' })
    assertNoPlugin(dump, { id: 'does-not-exist' })

    const booted = await host.boot()
    expect(booted.activation.ok).toBe(true)
    expect(booted.activation.inactiveEntries).toEqual([])
    expect(booted.activation.startupLogs).toEqual([])
    expect(booted.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)

    const exit = await booted.shutdown()
    expect(exit.signal === 'SIGINT' || exit.exitCode === 0 || exit.exitCode === 130).toBe(true)
  }, 30_000)

  it('detects activation failure for a throwing plugin and rejects by default', async () => {
    const host = await createIsolatedDshHost({ prefix: 'harness-broken' })
    hosts.push(host)

    const brokenDir = writeFixturePlugin(host.homeDir, {
      dirName: 'fixture-broken',
      pkgName: 'test-fixture-broken',
      id: 'test-fixture-broken',
      code: "export const name = 'test-fixture-broken'\nexport function apply() { throw new Error('boom-from-test') }\n",
    })

    await host.pluginAdd(brokenDir)
    const dump = await host.dumpConfig()
    assertHasPlugin(dump, { id: 'test-fixture-broken', name: 'test-fixture-broken' })

    await expect(host.boot()).rejects.toBeInstanceOf(DshActivationError)

    const result = await host.boot({ allowActivationFailure: true })
    expect(result.activation.ok).toBe(false)
    expect(result.activation.inactiveEntries).toEqual([
      expect.objectContaining({
        id: 'test-fixture-broken',
        name: 'test-fixture-broken',
        reason: expect.stringContaining('boom-from-test'),
      }),
    ])
    await result.shutdown()
  }, 30_000)

  it('detects pending service activation failure', async () => {
    const host = await createIsolatedDshHost({ prefix: 'harness-pending' })
    hosts.push(host)

    const pendingDir = writeFixturePlugin(host.homeDir, {
      dirName: 'fixture-pending',
      pkgName: 'test-fixture-pending',
      id: 'test-fixture-pending',
      code: "export const name = 'test-fixture-pending'\nexport const inject = ['nonExistentServiceL4']\nexport function apply() {}\n",
    })

    await host.pluginAdd(pendingDir)
    const result = await host.boot({ allowActivationFailure: true })
    expect(result.activation.ok).toBe(false)
    expect(result.activation.inactiveEntries).toEqual([
      expect.objectContaining({
        id: 'test-fixture-pending',
        name: 'test-fixture-pending',
        reason: expect.stringContaining('nonExistentServiceL4'),
      }),
    ])
    await result.shutdown()
  }, 30_000)

  it('collects $DSH_HOME/logs/startup-*.log on fatal required-plugin startup failure', async () => {
    const host = await createIsolatedDshHost({ prefix: 'harness-fatal' })
    hosts.push(host)

    const patchPath = join(host.homeDir, 'break-required.yml')
    writeFileSync(patchPath, '- id: webserver\n  config:\n    port: "not-a-valid-port"\n')

    const result = await host.boot({
      patches: [patchPath],
      allowActivationFailure: true,
    })

    expect(result.activation.ok).toBe(false)
    expect(result.activation.exitCode).toBe(1)
    expect(result.activation.startupLogs.length).toBeGreaterThanOrEqual(1)
    expect(result.activation.startupLogs[0]?.name).toMatch(/^startup-.*\.log$/)
    expect(result.activation.startupLogs[0]?.content).toContain('webserver')
  }, 30_000)
})
