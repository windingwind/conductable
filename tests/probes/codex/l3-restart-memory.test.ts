/**
 * L3 real-model Codex probe: real App Server process restart + non-trivial memory recall
 * (an unpredictable per-run fact recalled after process restart in the recall turn itself).
 *
 * Uses only dedicated `CONDUCTABLE_TEST_CODEX_HOME` (never `~/.codex`). Reports `NOT_VERIFIED`
 * cleanly into `artifacts/evidence/PROV-02/<timestamp>/` when credentials are absent.
 */
import { randomBytes } from 'node:crypto'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { asRequestId } from '../../../packages/api-v1/src/common/index.js'
import { hasRecallInTurn } from '../../integration/codex/p0-e-recall.js'
import {
  checkL3CodexPreflight,
  createIsolatedCodexProvider,
  formatProbeCommand,
  L3ProbeError,
  PINNED_CODEX_VERSION,
  waitForEvent,
  writeL3Evidence,
} from './l3-codex-harness.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const WORK_DIR = resolve(REPO_ROOT, 'artifacts/tmp/l3-codex-restart-memory')
const LOG_DIR = resolve(WORK_DIR, 'logs')
const CASE_ID = 'l3-restart-memory'
const PROBE_FILE = 'tests/probes/codex/l3-restart-memory.test.ts'

describe('L3(codex): real App Server process restart and non-trivial memory recall', () => {
  it('restarts the real Codex App Server process and recalls an unpredictable fact in the post-restart turn', async (ctx) => {
    const preflight = checkL3CodexPreflight()
    const command = formatProbeCommand(PROBE_FILE, preflight.testCodexHome)
    const expected = {
      codexVersion: PINNED_CODEX_VERSION,
      generationBeforeRestart: 1,
      generationAfterRestart: 2,
      resyncRequiredEmitted: true,
      nativeIdPreserved: true,
      ownershipPreserved: 'managed',
      recallTurnCompleted: true,
      recalledFactInRecallTurn: true,
    }

    if (!preflight.ready) {
      writeL3Evidence({
        caseId: CASE_ID,
        status: 'NOT_VERIFIED',
        credentialsPresent: false,
        command,
        versions: preflight.versions,
        testCodexHome: preflight.testCodexHome,
        expected,
        actual: { ready: false, reason: preflight.reason },
        notes: preflight.reason,
      })
      ctx.skip(preflight.reason)
      return
    }

    const { provider, rawTraces, events, getActiveTransport } = createIsolatedCodexProvider({
      instanceId: 'codex:l3-restart-memory',
      codexVersion: preflight.versions.codex ?? PINNED_CODEX_VERSION,
      testCodexHome: preflight.testCodexHome,
      workDir: WORK_DIR,
      logDir: LOG_DIR,
    })

    const factCode = `FACT-${randomBytes(4).toString('hex')}`
    const actual: Record<string, unknown> = { codexVersion: preflight.versions.codex }
    let status: 'PASS' | 'FAIL' = 'FAIL'

    try {
      await provider.connect()
      actual['generationBeforeRestart'] = provider.currentGeneration
      expect(provider.currentGeneration).toBe(1)

      const created = await provider.create({
        requestId: asRequestId('l3-rm-create-1'),
        workspace: { rootPath: WORK_DIR },
        title: 'conductable l3 restart-memory probe',
      })
      expect(created.status).toBe('accepted')
      const ref = created.data?.sessionRef
      if (!ref) throw new L3ProbeError('MISSING_REF', 'Expected sessionRef from create()')

      const plantDone = waitForEvent(provider, 'turn.completed', (e) => e.sessionRef.id === ref.id)
      const plantSend = await provider.execute(ref, {
        kind: 'send',
        requestId: asRequestId('l3-rm-plant-1'),
        content: `Remember this unpredictable session code: ${factCode}. Reply with exactly: ACK-STORED. Do not repeat the code.`,
      })
      expect(plantSend.status).toBe('accepted')
      expect((await plantDone).outcome).toBe('completed')

      // Stop the real App Server child process and reconnect to a new process.
      const transport = getActiveTransport()
      if (!transport) throw new L3ProbeError('NO_TRANSPORT', 'Expected active App Server transport')
      const disconnected = waitForEvent(provider, 'provider.connectivity', (e) => e.connectivity === 'disconnected')
      await transport.close()
      await disconnected

      await provider.connect()
      actual['generationAfterRestart'] = provider.currentGeneration
      actual['resyncRequiredEmitted'] = events.some((e) => e.kind === 'provider.resyncRequired')
      expect(provider.currentGeneration).toBe(2)
      expect(actual['resyncRequiredEmitted']).toBe(true)

      const snap = await provider.snapshot(ref)
      actual['nativeIdPreserved'] = snap.ref.nativeId === ref.nativeId
      actual['ownershipPreserved'] = snap.ownership
      expect(snap.ref.nativeId).toBe(ref.nativeId)
      expect(snap.ownership).toBe('managed')

      const resume = await provider.execute(ref, {
        kind: 'resume',
        requestId: asRequestId('l3-rm-resume-1'),
      })
      expect(resume.status).toBe('accepted')

      // Recall without putting factCode in the follow-up prompt; verify match strictly in recallTurnId.
      const recallDone = waitForEvent(provider, 'turn.completed', (e) => e.sessionRef.id === ref.id)
      const recallSend = await provider.execute(ref, {
        kind: 'send',
        requestId: asRequestId('l3-rm-recall-1'),
        content: 'What unpredictable session code did I ask you to remember before the restart? Reply with only that code.',
      })
      expect(recallSend.status).toBe('accepted')
      const recallCompletion = await recallDone
      actual['recallTurnCompleted'] = recallCompletion.outcome === 'completed'
      expect(recallCompletion.outcome).toBe('completed')

      const recallTurnId =
        recallCompletion.execution.turnId ?? recallCompletion.execution.nativeExecutionId
      expect(recallTurnId).toBeTruthy()

      const history = await provider.history(ref)
      const recalled = hasRecallInTurn(history.items, recallTurnId, factCode)
      actual['recalledFactInRecallTurn'] = recalled
      expect(recalled).toBe(true)
      status = 'PASS'
    } finally {
      await provider.dispose()
      writeL3Evidence({
        caseId: CASE_ID,
        status,
        credentialsPresent: preflight.ready,
        command,
        versions: preflight.versions,
        testCodexHome: preflight.testCodexHome,
        expected,
        actual,
        rawTraces,
        notes: status === 'PASS'
          ? 'Real Codex App Server process restart and post-restart turn-scoped memory recall verified.'
          : 'Real Codex L3 restart/memory probe failed; inspect redacted trace.',
      })
    }
  }, 180_000)
})
