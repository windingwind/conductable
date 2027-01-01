/**
 * Real-DSH-host integration test for `@conductable/provider-claude` with a clearly labelled
 * scripted fake of the Claude upstream (`mode: 'scripted'`, no real Claude, no credentials,
 * never touches `~/.claude` or `~/.dsh`).
 *
 * Covers:
 * 1. Provider registration and capabilities inside pinned DSH 0.4.1-alpha.1.
 * 2. Managed create -> send -> parameter-bound approval (mismatch rejected, exact approved) ->
 *    completion, with stable ledger receipt and zero duplicate execution on retry.
 * 3. Upstream crash mapped to a structured `ConductableErrorV1` without leaking raw error text.
 * 4. Real DSH host restart restoring `managed` ownership from SQLite (#60) with in-flight
 *    commands transitioning to `in-doubt` and completed commands surviving intact.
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
const PROVIDER_CLAUDE_MODULE = resolve(REPO_ROOT, 'packages/provider-claude/lib/index.js')
const DRIVER_PLUGIN = resolve(import.meta.dirname, 'claude-host-driver.mjs')

interface HostTraceEvent {
  readonly ts: string
  readonly event: string
  readonly [key: string]: unknown
}

function writeClaudeHostPatch(homeDir: string): string {
  const patchPath = join(homeDir, 'claude-host-patch.yml')
  const content = [
    '- insert:',
    '    - id: conductable-session',
    `      name: ${JSON.stringify(SESSION_PLUGIN)}`,
    '    - id: conductable-claude-host-driver',
    `      name: ${JSON.stringify(DRIVER_PLUGIN)}`,
    '',
  ].join('\n')
  writeFileSync(patchPath, content, 'utf8')
  return patchPath
}

async function waitForTraceEvent(
  tracePath: string,
  targetEvent: string,
  timeoutMs = 25_000,
): Promise<HostTraceEvent[]> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(tracePath)) {
      const events = readFileSync(tracePath, 'utf8')
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as HostTraceEvent)
      if (events.some((e) => e.event === targetEvent || e.event === 'probe/error')) {
        return events
      }
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for "${targetEvent}" in ${tracePath}`)
}

describe('@conductable/provider-claude inside real DSH host (scripted upstream, no real Claude)', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
  }, 30_000)

  it('registers capabilities, completes bound approval + ledger retry, maps upstream crash, and restores managed ownership + IN_DOUBT across host restart', async () => {
    const host = await createIsolatedDshHost({ prefix: 'claude-host', profile: 'web' })
    hosts.push(host)

    const patchFile = writeClaudeHostPatch(host.homeDir)
    const statePath = join(host.homeDir, 'claude-host-state.json')
    const storePath = join(host.homeDir, 'scripted-claude-sessions.json')
    const workspace = join(host.homeDir, 'workspace')
    const isolatedConfigDir = join(host.homeDir, 'isolated-claude-config')
    const trace1Path = join(host.homeDir, 'boot1.jsonl')
    const trace2Path = join(host.homeDir, 'boot2.jsonl')

    const commonEnv = {
      CONDUCTABLE_CLAUDE_HOST_STATE: statePath,
      CONDUCTABLE_CLAUDE_HOST_STORE: storePath,
      CONDUCTABLE_CLAUDE_HOST_WORKSPACE: workspace,
      CONDUCTABLE_CLAUDE_HOST_CONFIG_DIR: isolatedConfigDir,
      CONDUCTABLE_PROVIDER_CLAUDE_MODULE: PROVIDER_CLAUDE_MODULE,
    }

    // Boot 1: registration, bound approval + retry, crash mapping, held in-flight command.
    const boot1 = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: { ...commonEnv, CONDUCTABLE_CLAUDE_HOST_PHASE: 'boot1', CONDUCTABLE_CLAUDE_HOST_TRACE: trace1Path },
    })
    const boot1Events = await waitForTraceEvent(trace1Path, 'boot1/ready-for-restart', 25_000)
    await boot1.shutdown()

    expect(boot1Events.find((e) => e.event === 'probe/error')).toBeUndefined()
    const b1 = boot1Events.find((e) => e.event === 'boot1/summary')
    expect(b1).toBeDefined()
    expect(b1?.['caps']).toEqual({ createEmpty: true, toolAttachment: true, approval: true, send: true })
    expect(b1?.['createNativeState']).toBe('reserved')
    expect(b1?.['sendState']).toBe('dispatched')
    expect(b1?.['openedDigestMatchesExpected']).toBe(true)
    expect(b1?.['tamperedContentDigestDistinct']).toBe(true)
    expect(b1?.['wrongDigestRejected']).toBe(true)
    expect(['dispatched', 'completed']).toContain(b1?.['approveState'])
    expect(b1?.['completedState']).toBe('completed')
    expect(b1?.['retryStableReceipt']).toBe(true)
    expect(b1?.['turnsAfterFirst']).toBe(1)
    expect(b1?.['turnsAfterRetry']).toBe(1)
    expect(b1?.['crashState']).toBe('in-doubt')
    expect(b1?.['crashErrorCode']).toBe('UNAVAILABLE')
    expect(b1?.['crashLeakedRawText']).toBe(false)
    expect(b1?.['inFlightDispatched']).toBe(true)

    // Boot 2: fresh real DSH host process on the same isolated DSH_HOME restores managed ownership + IN_DOUBT.
    const boot2 = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: { ...commonEnv, CONDUCTABLE_CLAUDE_HOST_PHASE: 'boot2', CONDUCTABLE_CLAUDE_HOST_TRACE: trace2Path },
    })
    const boot2Events = await waitForTraceEvent(trace2Path, 'probe/done', 25_000)
    await boot2.shutdown()

    expect(boot2Events.find((e) => e.event === 'probe/error')).toBeUndefined()
    const b2 = boot2Events.find((e) => e.event === 'boot2/summary')
    expect(b2).toBeDefined()
    expect(b2?.['ownership']).toBe('managed')
    expect(b2?.['lifecycle']).toBe('cold')
    expect(b2?.['activity']).toBe('idle')
    expect(b2?.['inFlightStateAfterRestart']).toBe('in-doubt')
    expect(b2?.['completedStateAfterRestart']).toBe('completed')
  }, 90_000)
})
