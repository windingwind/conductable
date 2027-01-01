/**
 * L2 real-DSH-host integration tests for `@conductable/provider-codex` (directive §9).
 *
 * Mounts the built `@conductable/session` and `@conductable/provider-codex` Cordis plugins inside
 * the pinned official DSH CLI (`0.4.1-alpha.1`) in an isolated `DSH_HOME` under `artifacts/tmp/`,
 * pointing `provider-codex` at the clearly labelled scripted fake `codex app-server` executable
 * (`fake-codex-app-server.mjs`). No real Codex binary, no credentials, never `~/.codex`.
 *
 * Covers through `BoundClientV1.session` public api-v1 entry points only:
 *   (1) Provider registration and capability set match
 *   (2) Managed create -> send -> native approval -> bound approve -> turn completes + ledger retry
 *   (4) Scripted fake server RPC error and mid-turn crash map to structured errors without raw text
 *
 * Note: Scenario (3) (host restart restoring managed ownership + in-flight command -> IN_DOUBT)
 * depends on L1's durable `SqliteSessionRepository` (#60) and will be added once #60 merges.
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
const DRIVER_PLUGIN = resolve(import.meta.dirname, 'codex-host-driver-plugin.mjs')
const FAKE_CODEX_BIN = resolve(import.meta.dirname, 'fake-codex-app-server.mjs')

interface HostTraceRecord {
  readonly ts: string
  readonly event: string
  readonly [key: string]: unknown
}

function writeCodexHostPatch(homeDir: string): string {
  const patchPath = join(homeDir, 'codex-host-patch.yml')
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
    '    - id: conductable-codex-host-driver',
    `      name: ${JSON.stringify(DRIVER_PLUGIN)}`,
    '',
  ].join('\n')
  writeFileSync(patchPath, content, 'utf8')
  return patchPath
}

async function waitForDriverTrace(tracePath: string, timeoutMs = 30_000): Promise<HostTraceRecord[]> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(tracePath)) {
      const records = readFileSync(tracePath, 'utf8')
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as HostTraceRecord)
      if (records.some((r) => r.event === 'codex-host/done' || r.event === 'codex-host/error')) {
        return records
      }
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`Timed out waiting for codex-host driver completion in ${tracePath}`)
}

describe('L2(codex): @conductable/provider-codex inside real DSH host (scripted fake codex app-server)', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
  }, 30_000)

  it('registers provider-codex, completes bound approval flow with stable ledger retries, and maps mid-turn crashes safely', async () => {
    const host = await createIsolatedDshHost({ prefix: 'codex-host-l2', profile: 'web' })
    hosts.push(host)

    const patchFile = writeCodexHostPatch(host.homeDir)
    const tracePath = join(host.homeDir, 'codex-host-trace.jsonl')

    const booted = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: {
        CONDUCTABLE_CODEX_HOST_TRACE: tracePath,
      },
    })

    try {
      const records = await waitForDriverTrace(tracePath)
      const errRec = records.find((r) => r.event === 'codex-host/error')
      expect(errRec, `Unexpected driver error: ${JSON.stringify(errRec)}`).toBeUndefined()
      expect(records.some((r) => r.event === 'codex-host/done')).toBe(true)

      // (1) Provider registration and capability set match.
      const capsRec = records.find((r) => r.event === 'codex-host/capabilities')
      expect(capsRec?.['providerInstanceId']).toBe('codex:host-scripted')
      const caps = capsRec?.['capabilities'] as Record<string, Record<string, unknown>> | undefined
      for (const key of [
        'session.discover',
        'session.create',
        'session.createEmpty',
        'session.resume',
        'session.send',
        'session.detach',
        'session.adopt',
        'session.history',
        'session.toolAttachment',
        'request.approval',
        'request.question',
      ]) {
        expect(caps?.[key]).toMatchObject({ supported: true, available: true, authorized: true })
      }
      // steer and interrupt are supported + authorized globally, and available only while a turn is running.
      for (const key of ['session.steer', 'session.interrupt']) {
        expect(caps?.[key]).toMatchObject({ supported: true, available: false, authorized: true })
      }
      expect(caps?.['request.replay']).toMatchObject({ supported: false })

      // (2) Managed create -> send -> native approval -> bound approve -> turn completes + ledger retry.
      const approvalRec = records.find((r) => r.event === 'codex-host/approval-flow')
      expect(approvalRec).toMatchObject({
        createReplayedFirst: false,
        createReplayedSecond: true,
        sendReplayedFirst: false,
        sendReplayedSecond: true,
        closedStatus: 'resolved',
        turnOutcome: 'completed',
        ownership: 'managed',
        activity: 'idle',
        pendingCount: 0,
        approvedAssistantReply: 'APPROVED-DONE',
        approvedToolEntry: 'conductable.conductable_send_message (completed)',
      })
      expect(approvalRec?.['createStableFirst']).toMatchObject({
        requestId: 'codex-host-create-1',
        operation: 'create',
        created: { nativeState: 'created' },
      })
      expect(approvalRec?.['createStableRetry']).toEqual(approvalRec?.['createStableFirst'])
      expect(approvalRec?.['sendStableFirst']).toMatchObject({
        requestId: 'codex-host-send-1',
        operation: 'send',
      })
      expect(approvalRec?.['sendStableRetry']).toEqual(approvalRec?.['sendStableFirst'])
      expect(['dispatched', 'completed']).toContain(approvalRec?.['approveLedgerState'])

      // (4) Fake server RPC error, crash after turn acceptance, and crash before reply map cleanly without raw text.
      const errFlow = records.find((r) => r.event === 'codex-host/crash-and-errors')
      const serialized = String(errFlow?.['serialized'] ?? '')
      expect(serialized).not.toContain('RAW_UPSTREAM_RPC_SENTINEL_SECRET')
      expect(serialized).not.toContain('RAW_UPSTREAM_MID_TURN_CRASH_SENTINEL')
      expect(serialized).not.toContain('RAW_UPSTREAM_CRASH_SENTINEL')
      expect(serialized).not.toContain('RAW_UPSTREAM_NOT_FOUND_SENTINEL')
      expect(errFlow?.['rpcErrRes']).toMatchObject({
        ok: true,
        value: { state: 'failed', error: { code: 'UNAVAILABLE' } },
      })
      expect(errFlow?.['midTurnObservedActivity']).toBe('running')
      expect(['dispatched', 'completed']).toContain(errFlow?.['midTurnSendState'])
      expect(errFlow?.['afterMidCrashConnectivity']).toBe('disconnected')
      expect(errFlow?.['afterMidCrashActivity']).toBe('unknown')
      expect(errFlow?.['afterMidCrashHasExecution']).toBe(false)
      expect(errFlow?.['crashLedgerState']).toBe('in-doubt')
      expect(errFlow?.['crashLedgerError']).toMatchObject({ code: 'IN_DOUBT' })
    } finally {
      await booted.shutdown()
    }
  }, 90_000)
})
