/**
 * L3 real-model Codex probe: `interrupt` (verifying `interrupted` turn outcome) and
 * `detach` + `resume` (preserving native thread identity and completing a follow-up turn).
 *
 * Uses only dedicated `CONDUCTABLE_TEST_CODEX_HOME` (never `~/.codex`). Reports `NOT_VERIFIED`
 * cleanly into `artifacts/evidence/PROV-02/<timestamp>/` when credentials are absent.
 */
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { asRequestId } from '../../../packages/api-v1/src/common/index.js'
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
const WORK_DIR = resolve(REPO_ROOT, 'artifacts/tmp/l3-codex-interrupt-resume')
const LOG_DIR = resolve(WORK_DIR, 'logs')
const CASE_ID = 'l3-interrupt-resume'
const PROBE_FILE = 'tests/probes/codex/l3-interrupt-resume.test.ts'

describe('L3(codex): real-model interrupt and detach/resume', () => {
  it('interrupts an in-flight turn with interrupted outcome and resumes a detached thread', async (ctx) => {
    const preflight = checkL3CodexPreflight()
    const command = formatProbeCommand(PROBE_FILE, preflight.testCodexHome)
    const expected = {
      codexVersion: PINNED_CODEX_VERSION,
      createAccepted: true,
      detachAccepted: true,
      resumeAccepted: true,
      postResumeTurnOutcome: 'completed',
      longSendAccepted: true,
      interruptAccepted: true,
      interruptOutcome: 'interrupted',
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

    const { provider, rawTraces } = createIsolatedCodexProvider({
      instanceId: 'codex:l3-interrupt-resume',
      codexVersion: preflight.versions.codex ?? PINNED_CODEX_VERSION,
      testCodexHome: preflight.testCodexHome,
      workDir: WORK_DIR,
      logDir: LOG_DIR,
    })

    const actual: Record<string, unknown> = { codexVersion: preflight.versions.codex }
    let status: 'PASS' | 'FAIL' = 'FAIL'

    try {
      await provider.connect()

      const created = await provider.create({
        requestId: asRequestId('l3-ir-create-1'),
        workspace: { rootPath: WORK_DIR },
        title: 'conductable l3 interrupt-resume probe',
      })
      actual['createAccepted'] = created.status === 'accepted'
      expect(created.status).toBe('accepted')
      const ref = created.data?.sessionRef
      if (!ref) throw new L3ProbeError('MISSING_REF', 'Expected sessionRef from create()')

      // Complete one turn before detaching so Codex App Server persists a rollout file for thread/resume.
      const seedDone = waitForEvent(provider, 'turn.completed', (e) => e.sessionRef.id === ref.id)
      const seedSend = await provider.execute(ref, {
        kind: 'send',
        requestId: asRequestId('l3-ir-seed-1'),
        content: 'Reply with exactly: SEED-OK. Do not call any tool.',
      })
      expect(seedSend.status).toBe('accepted')
      expect((await seedDone).outcome).toBe('completed')

      const detach = await provider.execute(ref, {
        kind: 'detach',
        requestId: asRequestId('l3-ir-detach-1'),
      })
      actual['detachAccepted'] = detach.status === 'accepted'
      expect(detach.status).toBe('accepted')

      const resume = await provider.execute(ref, {
        kind: 'resume',
        requestId: asRequestId('l3-ir-resume-1'),
      })
      actual['resumeAccepted'] = resume.status === 'accepted'
      expect(resume.status).toBe('accepted')

      const resumedTurnDone = waitForEvent(provider, 'turn.completed', (e) => e.sessionRef.id === ref.id)
      const resumedSend = await provider.execute(ref, {
        kind: 'send',
        requestId: asRequestId('l3-ir-send-1'),
        content: 'Reply with exactly: RESUME-OK. Do not call any tool.',
      })
      expect(resumedSend.status).toBe('accepted')
      const resumedOutcome = (await resumedTurnDone).outcome
      actual['postResumeTurnOutcome'] = resumedOutcome
      expect(resumedOutcome).toBe('completed')

      const longDone = waitForEvent(provider, 'turn.completed', (e) => e.sessionRef.id === ref.id, 60_000)
      const longSend = await provider.execute(ref, {
        kind: 'send',
        requestId: asRequestId('l3-ir-long-1'),
        content: 'Write a 200-item numbered list of historical inventions with a full paragraph for each item.',
      })
      actual['longSendAccepted'] = longSend.status === 'accepted'
      expect(longSend.status).toBe('accepted')

      const interrupt = await provider.execute(ref, {
        kind: 'interrupt',
        requestId: asRequestId('l3-ir-int-1'),
      })
      actual['interruptAccepted'] = interrupt.status === 'accepted'
      expect(interrupt.status).toBe('accepted')

      const interruptOutcome = (await longDone).outcome
      actual['interruptOutcome'] = interruptOutcome
      expect(interruptOutcome).toBe('interrupted')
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
          ? 'Real Codex L3 detach, resume, and interrupt verified.'
          : 'Real Codex L3 interrupt/resume probe failed; inspect redacted trace.',
      })
    }
  }, 180_000)
})
