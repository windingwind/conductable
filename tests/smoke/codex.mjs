/**
 * Real PROV-02 smoke driver for `@conductable/provider-codex` (`codex-cli 0.180.0`).
 *
 * Drives the built `CodexRuntimeProvider` against the real `codex app-server --stdio`
 * child process in an isolated workspace under `artifacts/tmp/smoke-codex/`.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { asRequestId } from '../../packages/api-v1/lib/common/index.js'
import { asProviderInstanceId } from '../../packages/api-v1/lib/session/index.js'
import { CodexRuntimeProvider } from '../../packages/provider-codex/lib/index.js'

/** Requirement ID covered by this smoke driver. */
export const requirement = 'R01'

/** Acceptance test ID covered by this smoke driver. */
export const test = 'PROV-02'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const WORK_DIR = resolve(REPO_ROOT, 'artifacts/tmp/smoke-codex')
const LOG_DIR = resolve(WORK_DIR, 'logs')

function detectCodexCli() {
  try {
    const version = execFileSync('codex', ['--version'], { encoding: 'utf8' }).trim()
    const status = spawnSync('codex', ['login', 'status'], { encoding: 'utf8' })
    const login = `${status.stdout ?? ''} ${status.stderr ?? ''}`.trim()
    return { available: status.status === 0, version, login }
  } catch {
    // Missing CLI or unauthenticated environment reports BLOCKED rather than throwing.
    return { available: false, version: 'unavailable', login: 'unavailable' }
  }
}

function waitForTurnCompleted(provider, sessionId, timeoutMs = 90_000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      dispose()
      rejectPromise(new Error('Timed out waiting for Codex turn.completed'))
    }, timeoutMs)
    const dispose = provider.subscribe((ev) => {
      if (ev.kind === 'turn.completed' && ev.sessionRef.id === sessionId) {
        clearTimeout(timer)
        dispose()
        resolvePromise(ev)
      }
    })
  })
}

/** Runs the real PROV-02 Codex smoke test and returns a structured manifest result. */
export async function run() {
  const expected = {
    createAccepted: true,
    nativeIdPreserved: true,
    turnOutcome: 'completed',
    historyEntriesAtLeast: 1,
    ownership: 'managed',
  }

  const cli = detectCodexCli()
  if (!cli.available || !/logged in/i.test(cli.login)) {
    return {
      status: 'BLOCKED',
      expected,
      actual: { codexVersion: cli.version, loginStatus: cli.login },
      versions: { codexCli: cli.version, node: process.version },
      notes: 'Codex CLI missing or not logged in; real PROV-02 smoke cannot run',
    }
  }

  mkdirSync(LOG_DIR, { recursive: true })
  const provider = new CodexRuntimeProvider({
    providerInstanceId: asProviderInstanceId('codex:smoke-prov02'),
    runtimeVersion: cli.version,
    defaultCwd: WORK_DIR,
    spawnOptions: { cwd: WORK_DIR, args: ['--log-dir', LOG_DIR] },
  })

  try {
    await provider.connect()
    const created = await provider.create({
      requestId: asRequestId(`smoke-create-${Date.now()}`),
      workspace: { rootPath: WORK_DIR },
      title: 'conductable prov-02 smoke',
    })
    const ref = created.data?.sessionRef
    if (created.status !== 'accepted' || !ref) {
      return {
        status: 'FAIL',
        expected,
        actual: { createStatus: created.status, errorCode: created.error?.code ?? null },
        versions: { codexCli: cli.version, node: process.version },
        notes: 'create() did not return accepted with sessionRef',
      }
    }

    const donePromise = waitForTurnCompleted(provider, ref.id)
    const sent = await provider.execute(ref, {
      kind: 'send',
      requestId: asRequestId(`smoke-send-${Date.now()}`),
      content: 'Reply with exactly: PROV02-OK. Do not call any tool.',
    })
    const completed = await donePromise
    const snap = await provider.snapshot(ref)
    const hist = await provider.history(ref)

    const actual = {
      createAccepted: created.status === 'accepted',
      sendAccepted: sent.status === 'accepted',
      nativeIdPreserved: snap.ref.nativeId === ref.nativeId && ref.nativeId.length > 0,
      turnOutcome: completed.outcome,
      historyEntriesCount: hist.items.length,
      ownership: snap.ownership,
      generation: provider.currentGeneration,
    }
    const ok =
      actual.createAccepted &&
      actual.sendAccepted &&
      actual.nativeIdPreserved &&
      actual.turnOutcome === 'completed' &&
      actual.historyEntriesCount >= 1 &&
      actual.ownership === 'managed'

    return {
      status: ok ? 'PASS' : 'FAIL',
      expected,
      actual,
      versions: { codexCli: cli.version, node: process.version },
      environment: {
        platform: process.platform,
        arch: process.arch,
        isolatedWorkDir: 'artifacts/tmp/smoke-codex',
      },
      trace: [
        'fixtures/traces/codex/0.180.0/p0-a-active-comms.jsonl',
        'fixtures/traces/codex/0.180.0/p0-e-lifecycle.jsonl',
      ],
      notes: 'Real Codex App Server PROV-02 smoke via CodexRuntimeProvider',
    }
  } finally {
    await provider.dispose()
  }
}
