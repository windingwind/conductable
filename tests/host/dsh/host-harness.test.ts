/**
 * Real-host integration tests for the shared isolated DSH host harness.
 *
 * Exercises the unmodified pinned DSH 0.4.1-alpha.1 CLI in isolated DSH_HOME directories under
 * artifacts/tmp/: exact version check, plugin installation, --dump-config, clean boot/shutdown,
 * optional activation failure detection, fatal startup-*.log collection, and failed-then-healthy
 * reboot in the same home. Deterministic helper tests live in `../support/dsh-host.test.ts`.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertHasPlugin,
  assertNoPlugin,
  createIsolatedDshHost,
  DshActivationError,
  getDshVersion,
  type IsolatedDshHost,
} from '../../integration/support/index.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const PROVIDER_DSH_DIR = join(REPO_ROOT, 'packages', 'provider-dsh')
const EXPECTED_DSH_VERSION = process.env.DSH_EXPECTED_VERSION ?? '0.4.1-alpha.1'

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

describe('isolated DSH host harness (real pinned dsh)', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
  }, 30_000)

  it('creates an isolated DSH_HOME under artifacts/tmp, adds @conductable/provider-dsh, dumps config, boots cleanly and shuts down', async () => {
    expect(getDshVersion()).toBe(EXPECTED_DSH_VERSION)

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
    expect(booted.activation.signal).toBeNull()
    expect(booted.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    const probeRes = await fetch(booted.baseUrl ?? '', { headers: { connection: 'close' } })
    expect(probeRes.status).toBeGreaterThanOrEqual(200)
    await probeRes.body?.cancel()

    const exit = await booted.shutdown()
    expect(booted.isRunning()).toBe(false)
    const stderrTail = booted.stderr().replace(/([?&]token=)[^&\s]+/g, '$1[REDACTED]').slice(-400)
    expect(
      exit.signal === 'SIGINT' ||
        exit.signal === 'SIGTERM' ||
        exit.exitCode === 0 ||
        exit.exitCode === 130 ||
        exit.exitCode === 143,
      `unexpected shutdown result: ${JSON.stringify(exit)} stderr=${JSON.stringify(stderrTail)}`,
    ).toBe(true)
  }, 60_000)

  it('detects activation failure for a throwing plugin and rejects by default without leaking error payloads', async () => {
    const host = await createIsolatedDshHost({ prefix: 'harness-broken' })
    hosts.push(host)

    const brokenDir = writeFixturePlugin(host.homeDir, {
      dirName: 'fixture-broken',
      pkgName: 'test-fixture-broken',
      id: 'test-fixture-broken',
      code: "export const name = 'test-fixture-broken'\nexport function apply() { throw new Error('boom-secret-sentinel-991') }\n",
    })

    await host.pluginAdd(brokenDir)
    const dump = await host.dumpConfig()
    assertHasPlugin(dump, { id: 'test-fixture-broken', name: 'test-fixture-broken' })

    let caught: unknown
    try {
      await host.boot()
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(DshActivationError)
    expect(String(caught)).not.toContain('boom-secret-sentinel-991')
    expect((caught as DshActivationError).summary.inactivePlugins).toEqual([
      { id: 'test-fixture-broken', name: 'test-fixture-broken' },
    ])

    const result = await host.boot({ allowActivationFailure: true })
    expect(result.activation.ok).toBe(false)
    expect(result.activation.inactiveEntries).toEqual([
      expect.objectContaining({
        id: 'test-fixture-broken',
        name: 'test-fixture-broken',
        reason: expect.stringContaining('boom-secret-sentinel-991'),
      }),
    ])
    await result.shutdown()
  }, 60_000)

  it('detects pending service activation failure', async () => {
    const host = await createIsolatedDshHost({ prefix: 'harness-pending' })
    hosts.push(host)

    const pendingDir = writeFixturePlugin(host.homeDir, {
      dirName: 'fixture-pending',
      pkgName: 'test-fixture-pending',
      id: 'test-fixture-pending',
      code: "export const name = 'test-fixture-pending'\nexport const inject = ['nonExistentServiceL4']\nexport function apply() {}\n",
    })
    const pendingPatch = join(host.homeDir, 'pending-plugin.yml')
    writeFileSync(
      pendingPatch,
      `- insert:\n    - id: test-fixture-pending\n      name: ${JSON.stringify(join(pendingDir, 'index.js'))}\n`,
    )

    const result = await host.boot({ patches: [pendingPatch], allowActivationFailure: true })
    expect(result.activation.ok).toBe(false)
    expect(result.activation.inactiveEntries).toEqual([
      expect.objectContaining({
        id: 'test-fixture-pending',
        reason: expect.stringContaining('nonExistentServiceL4'),
      }),
    ])
    await result.shutdown()
  }, 60_000)

  it('collects startup-*.log on fatal failure and still passes a subsequent healthy reboot in the same DSH_HOME', async () => {
    const host = await createIsolatedDshHost({ prefix: 'harness-fatal-reboot' })
    hosts.push(host)

    const patchPath = join(host.homeDir, 'break-required.yml')
    writeFileSync(patchPath, '- id: webserver\n  config:\n    port: "not-a-valid-port"\n')

    const failed = await host.boot({
      patches: [patchPath],
      allowActivationFailure: true,
      expectExit: true,
      timeoutMs: 60_000,
    })
    expect(failed.activation.ok).toBe(false)
    expect(failed.activation.exitCode).toBe(1)
    expect(failed.activation.startupLogs.length).toBeGreaterThanOrEqual(1)
    expect(failed.activation.startupLogs[0]?.name).toMatch(/^startup-.*\.log$/)
    expect(failed.activation.startupLogs[0]?.content).toContain('webserver')

    // Reboot the same DSH_HOME without the broken patch: prior startup log must not fail this boot.
    const healthy = await host.boot()
    expect(healthy.activation.ok).toBe(true)
    expect(healthy.activation.startupLogs).toEqual([])
    await healthy.shutdown()
  }, 120_000)
})
