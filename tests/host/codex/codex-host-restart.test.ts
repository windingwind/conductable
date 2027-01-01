/**
 * L2 real-DSH-host restart recovery test for `@conductable/provider-codex` (Part 3).
 *
 * Boots two sequential pinned DSH host processes (`0.4.1-alpha.1`) against the same isolated
 * `DSH_HOME` under `artifacts/tmp/` with durable `SqliteSessionRepository` (#60) and the clearly
 * labelled scripted fake `codex app-server` executable (`fake-codex-app-server.mjs`).
 *
 * Verifies through `BoundClientV1.session` public api-v1 entry points only:
 *   - Host restart (shutdown + boot on the same `DSH_HOME`) restores `managed` ownership and
 *     original `nativeId` (never downgraded to `observed`).
 *   - A command still in-flight at host shutdown transitions to `in-doubt`, and retrying the same
 *     `requestId` replays `in-doubt` with zero blind resends to the provider.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createIsolatedDshHost,
  type IsolatedDshHost,
} from '../../integration/support/index.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const SESSION_PLUGIN = resolve(REPO_ROOT, 'packages/session/lib/index.js')
const CODEX_PLUGIN = resolve(REPO_ROOT, 'packages/provider-codex/lib/index.js')
const RESTART_DRIVER_PLUGIN = resolve(import.meta.dirname, 'codex-host-restart-plugin.mjs')
const FAKE_CODEX_BIN = resolve(import.meta.dirname, 'fake-codex-app-server.mjs')

interface RestartTraceRecord {
  readonly ts: string
  readonly event: string
  readonly [key: string]: unknown
}

function writeRestartPatch(homeDir: string): string {
  const patchPath = join(homeDir, 'codex-restart-patch.yml')
  const content = [
    '- insert:',
    '    - id: conductable-session',
    `      name: ${JSON.stringify(SESSION_PLUGIN)}`,
    '    - id: conductable-provider-codex',
    `      name: ${JSON.stringify(CODEX_PLUGIN)}`,
    '      config:',
    '        providerInstanceId: "codex:host-scripted"',
    `        codexBin: ${JSON.stringify(FAKE_CODEX_BIN)}`,
    `        defaultCwd: ${JSON.stringify(homeDir)}`,
    '    - id: conductable-codex-restart-driver',
    `      name: ${JSON.stringify(RESTART_DRIVER_PLUGIN)}`,
    '',
  ].join('\n')
  writeFileSync(patchPath, content, 'utf8')
  return patchPath
}

async function waitForEventRecord(
  tracePath: string,
  targetEvent: string,
  timeoutMs = 30_000,
): Promise<RestartTraceRecord[]> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(tracePath)) {
      const records = readFileSync(tracePath, 'utf8')
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as RestartTraceRecord)
      if (records.some((r) => r.event === targetEvent || r.event === 'codex-restart/error')) {
        return records
      }
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`Timed out waiting for ${targetEvent} in ${tracePath}`)
}

describe('L2(codex): real-DSH-host restart restores managed ownership and settles in-flight commands IN_DOUBT', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
  }, 30_000)

  it('restores managed ownership + nativeId and marks in-flight command IN_DOUBT without blind resend across host restart', async () => {
    const host = await createIsolatedDshHost({ prefix: 'codex-host-restart', profile: 'web' })
    hosts.push(host)

    const patchFile = writeRestartPatch(host.homeDir)
    const handoffPath = join(host.homeDir, 'restart-handoff.json')
    const fakeStatePath = join(host.homeDir, 'fake-codex-state.json')
    const trace1Path = join(host.homeDir, 'restart-boot1.jsonl')
    const trace2Path = join(host.homeDir, 'restart-boot2.jsonl')

    // Boot 1: create managed session and leave a send command in-flight across host shutdown.
    const boot1 = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: {
        CONDUCTABLE_CODEX_RESTART_PHASE: 'boot1',
        CONDUCTABLE_CODEX_RESTART_TRACE: trace1Path,
        CONDUCTABLE_CODEX_RESTART_HANDOFF: handoffPath,
        CONDUCTABLE_FAKE_CODEX_STATE: fakeStatePath,
      },
    })
    try {
      const boot1Records = await waitForEventRecord(trace1Path, 'codex-restart/boot1-ready')
      const err1 = boot1Records.find((r) => r.event === 'codex-restart/error')
      expect(err1, `Unexpected boot1 error: ${JSON.stringify(err1)}`).toBeUndefined()
      const ready = boot1Records.find((r) => r.event === 'codex-restart/boot1-ready')
      expect(ready?.['heldSendCount']).toBe(1)
      expect(ready?.['inflightState']).toBe('dispatched')
    } finally {
      await boot1.shutdown()
    }

    // Boot 2 on the same DSH_HOME: verify restored managed ownership, nativeId, and IN_DOUBT without resend.
    const boot2 = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: {
        CONDUCTABLE_CODEX_RESTART_PHASE: 'boot2',
        CONDUCTABLE_CODEX_RESTART_TRACE: trace2Path,
        CONDUCTABLE_CODEX_RESTART_HANDOFF: handoffPath,
        CONDUCTABLE_FAKE_CODEX_STATE: fakeStatePath,
      },
    })
    try {
      const boot2Records = await waitForEventRecord(trace2Path, 'codex-restart/boot2-done')
      const err2 = boot2Records.find((r) => r.event === 'codex-restart/error')
      expect(err2, `Unexpected boot2 error: ${JSON.stringify(err2)}`).toBeUndefined()

      const done = boot2Records.find((r) => r.event === 'codex-restart/boot2-done')
      expect(done).toBeDefined()
      expect(done?.['nativeId']).toBe(done?.['expectedNativeId'])
      expect(done?.['ownership']).toBe('managed')
      expect(done?.['listedOwnership']).toBe('managed')
      expect(done?.['sendAuthorized']).toBe(true)
      expect(done?.['detachAuthorized']).toBe(true)
      expect(done?.['resumeState']).toBe('completed')
      expect(done?.['postSendState']).toBe('completed')
      expect(done?.['inflightStateAfterRestart']).toBe('in-doubt')
      expect(done?.['retryReplayed']).toBe(true)
      expect(done?.['retryState']).toBe('in-doubt')
      expect(done?.['heldSendCountAfterSync']).toBe(1)
    } finally {
      await boot2.shutdown()
    }

    // Re-read persisted fake state after boot2 shutdown to rule out any delayed async resend.
    const finalFakeState = JSON.parse(readFileSync(fakeStatePath, 'utf8')) as {
      heldSendCount: number
    }
    expect(finalFakeState.heldSendCount).toBe(1)
  }, 120_000)
})
