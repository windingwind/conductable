/**
 * Live-tier three-harness E01 and E02 scenario probes (`tests/probes/scenarios/`, ADR-0008).
 *
 * Includes deterministic control tests covering:
 *  - Correlated turn-outcome validation (execution correlation, unrelated requests, failure rejection, cancel)
 *  - Retained history continuity (rejecting equal-length unrelated replacement transcripts)
 *  - Actual live SessionRef binding verification (rejecting mismatched native IDs)
 *  - Bidirectional E02 ring + recipient `conductable_inbox` enforcement (rejecting forward-only & disabled inbox)
 *  - Isolated preflight guard (asserting zero stub CLI invocations when designations are absent)
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { asRequestId, nowIsoTimestamp } from '../../../packages/api-v1/src/common/index.js'
import type { BindingId, BindingRecordV1, EndpointRef, ParticipantId } from '../../../packages/api-v1/src/organization/index.js'
import {
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
  type HistoryEntryV1,
  type RuntimeEventV1,
} from '../../../packages/api-v1/src/session/index.js'
import type { RingHopRecord } from '../ring/ring-preflight.js'
import {
  createSessionTurnWaiter,
  evaluateE02RingHops,
  preflightThreeHomesIsolated,
  runLiveE01,
  runLiveE02,
  verifyLiveSessionBinding,
  verifyRetainedHistoryContinuity,
} from './e01-e02-live.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')

describe('Wave-2 live-tier E01 & E02 three-harness probes (DSH + Codex + Claude)', () => {
  it('controls: turn correlation, history continuity, live binding, bidirectional+inbox E02, and zero-launch preflight', async () => {
    const pid = asProviderInstanceId('codex:control')
    const ref = makeSessionRef(pid, asNativeSessionId('sess-1'))
    const base = {
      providerInstanceId: pid,
      generation: 1,
      sequence: 1,
      occurredAt: nowIsoTimestamp(),
      source: 'native-event' as const,
      confidence: 'authoritative' as const,
    }

    // 1. Unrelated command.settled ignored; matching completed resolves.
    const l1 = new Set<(ev: RuntimeEventV1) => void>()
    const w1 = createSessionTurnWaiter((cb) => { l1.add(cb); return () => l1.delete(cb) }, {
      sessionId: ref.id,
      requestId: asRequestId('req-target'),
      label: 'target',
      timeoutMs: 2_000,
    })
    for (const cb of l1) {
      cb({ ...base, kind: 'command.settled', sessionRef: ref, requestId: asRequestId('req-other'), outcome: 'failed' })
      cb({ ...base, kind: 'command.settled', sessionRef: ref, requestId: asRequestId('req-target'), outcome: 'completed' })
    }
    await expect(w1.promise).resolves.toEqual({ requestId: asRequestId('req-target'), outcome: 'completed' })

    // 2. Non-completed outcomes reject (in-doubt and interrupted).
    const l2 = new Set<(ev: RuntimeEventV1) => void>()
    const w2 = createSessionTurnWaiter((cb) => { l2.add(cb); return () => l2.delete(cb) }, {
      sessionId: ref.id,
      requestId: asRequestId('req-indoubt'),
      label: 'indoubt',
      timeoutMs: 2_000,
    })
    for (const cb of l2) {
      cb({ ...base, kind: 'command.settled', sessionRef: ref, requestId: asRequestId('req-indoubt'), outcome: 'in-doubt' })
    }
    await expect(w2.promise).rejects.toThrow(/non-completed outcome=in-doubt/)

    // 3. Codex turn-completed mode correlates strictly to command.settled.execution (negative & positive controls).
    const execA = { providerInstanceId: pid, nativeExecutionId: 'exec-A', turnId: 'turn-A', generation: 1 }
    const execB = { providerInstanceId: pid, nativeExecutionId: 'exec-B', turnId: 'turn-B', generation: 1 }
    const l3 = new Set<(ev: RuntimeEventV1) => void>()
    const w3 = createSessionTurnWaiter((cb) => { l3.add(cb); return () => l3.delete(cb) }, {
      sessionId: ref.id,
      requestId: asRequestId('req-turn-a-fail'),
      label: 'turn-a-fail',
      waitFor: 'turn-completed',
      timeoutMs: 2_000,
    })
    for (const cb of l3) {
      cb({ ...base, kind: 'command.settled', sessionRef: ref, requestId: asRequestId('req-turn-a-fail'), execution: execA, outcome: 'completed' })
      cb({ ...base, kind: 'turn.completed', sessionRef: ref, execution: execB, outcome: 'completed' })
      cb({ ...base, kind: 'turn.completed', sessionRef: ref, execution: execA, outcome: 'failed' })
    }
    await expect(w3.promise).rejects.toThrow(/non-completed outcome=failed/)

    const l4 = new Set<(ev: RuntimeEventV1) => void>()
    const w4 = createSessionTurnWaiter((cb) => { l4.add(cb); return () => l4.delete(cb) }, {
      sessionId: ref.id,
      requestId: asRequestId('req-turn-a-ok'),
      label: 'turn-a-ok',
      waitFor: 'turn-completed',
      timeoutMs: 2_000,
    })
    for (const cb of l4) {
      cb({ ...base, kind: 'command.settled', sessionRef: ref, requestId: asRequestId('req-turn-a-ok'), execution: execA, outcome: 'completed' })
      cb({ ...base, kind: 'turn.completed', sessionRef: ref, execution: execB, outcome: 'failed' })
      cb({ ...base, kind: 'turn.completed', sessionRef: ref, execution: execA, outcome: 'completed' })
    }
    await expect(w4.promise).resolves.toEqual({ requestId: asRequestId('req-turn-a-ok'), outcome: 'completed' })

    // 3b. Dispatch failure controls: early failed/in-doubt settlement + rejected receipt or throwing execute()
    //     must never produce an unhandledRejection once cancelled.
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const l5 = new Set<(ev: RuntimeEventV1) => void>()
      const w5 = createSessionTurnWaiter((cb) => { l5.add(cb); return () => l5.delete(cb) }, {
        sessionId: ref.id,
        requestId: asRequestId('req-early-fail-dispatch'),
        label: 'early-fail-dispatch',
        waitFor: 'turn-completed',
        timeoutMs: 2_000,
      })
      for (const cb of l5) {
        cb({ ...base, kind: 'command.settled', sessionRef: ref, requestId: asRequestId('req-early-fail-dispatch'), outcome: 'in-doubt' })
      }
      w5.cancel()
      await new Promise<void>((r) => setImmediate(r))
      expect(unhandled).toHaveLength(0)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }

    // 4. History continuity control: equal-length unrelated replacement transcript FAILS.
    const marker = 'E01-CLAUDE-MARKER-ABCD1234'
    const beforeHist: HistoryEntryV1[] = [
      { id: 'h-1', role: 'user', content: `Remember ${marker}` },
      { id: 'h-2', role: 'assistant', content: 'ACK' },
    ]
    const replacedHist: HistoryEntryV1[] = [
      { id: 'h-other-1', role: 'user', content: 'Unrelated prompt' },
      { id: 'h-other-2', role: 'assistant', content: 'Unrelated reply' },
    ]
    expect(verifyRetainedHistoryContinuity(beforeHist, replacedHist, marker).ok).toBe(false)
    const recalledHist: HistoryEntryV1[] = [
      ...beforeHist,
      { id: 'h-3', role: 'user', content: 'What was the token?' },
      { id: 'h-4', role: 'assistant', content: marker },
    ]
    expect(verifyRetainedHistoryContinuity(beforeHist, recalledHist, marker, { requireRecallAfterIds: ['h-1', 'h-2'] }).ok).toBe(true)

    // 5. Live SessionRef binding control: mismatched nativeId and same-native-ID foreign provider FAIL; exact full endpoint PASSES.
    const realRef = makeSessionRef(asProviderInstanceId('codex:e02-live'), asNativeSessionId('thread-real-99'))
    const baseBinding: BindingRecordV1 = {
      id: 'b-1' as BindingId,
      participantId: 'p_codex' as ParticipantId,
      endpointRef: 'codex:e02-live:e02-codex-initial' as EndpointRef,
      primary: true,
      status: 'active',
      epoch: 1,
      createdAt: nowIsoTimestamp(),
    }
    expect(verifyLiveSessionBinding([baseBinding], realRef).ok).toBe(false)
    expect(verifyLiveSessionBinding([{ ...baseBinding, endpointRef: 'claude:e02-live:thread-real-99' as EndpointRef }], realRef).ok).toBe(false)
    expect(verifyLiveSessionBinding([{ ...baseBinding, endpointRef: 'codex:e02-live:other:thread-real-99' as EndpointRef }], realRef).ok).toBe(false)
    expect(verifyLiveSessionBinding([{ ...baseBinding, endpointRef: 'codex:e02-live:thread-real-99' as EndpointRef }], realRef).ok).toBe(true)

    // 6. E02 ring controls: forward-only fails; disabled/zero inbox reads fail; full bidirectional + inbox reads pass.
    const fwd: RingHopRecord[] = [
      { direction: 'forward', kind: 'send', from: 'dsh', to: 'codex', messageId: 'm1', deliveryId: 'd1', replyTo: null, observedStates: ['accepted', 'delivered', 'processed'] },
      { direction: 'forward', kind: 'reply', from: 'codex', to: 'dsh', messageId: 'm2', deliveryId: 'd2', replyTo: 'm1', observedStates: ['accepted', 'delivered', 'processed'] },
      { direction: 'forward', kind: 'send', from: 'codex', to: 'claude', messageId: 'm3', deliveryId: 'd3', replyTo: null, observedStates: ['accepted', 'delivered', 'processed'] },
      { direction: 'forward', kind: 'reply', from: 'claude', to: 'codex', messageId: 'm4', deliveryId: 'd4', replyTo: 'm3', observedStates: ['accepted', 'delivered', 'processed'] },
      { direction: 'forward', kind: 'send', from: 'claude', to: 'dsh', messageId: 'm5', deliveryId: 'd5', replyTo: null, observedStates: ['accepted', 'delivered', 'processed'] },
      { direction: 'forward', kind: 'reply', from: 'dsh', to: 'claude', messageId: 'm6', deliveryId: 'd6', replyTo: 'm5', observedStates: ['accepted', 'delivered', 'processed'] },
    ]
    const full: RingHopRecord[] = [
      ...fwd,
      { direction: 'reverse', kind: 'send', from: 'dsh', to: 'claude', messageId: 'm7', deliveryId: 'd7', replyTo: null, observedStates: ['accepted', 'delivered', 'processed'] },
      { direction: 'reverse', kind: 'reply', from: 'claude', to: 'dsh', messageId: 'm8', deliveryId: 'd8', replyTo: 'm7', observedStates: ['accepted', 'delivered', 'processed'] },
      { direction: 'reverse', kind: 'send', from: 'claude', to: 'codex', messageId: 'm9', deliveryId: 'd9', replyTo: null, observedStates: ['accepted', 'delivered', 'processed'] },
      { direction: 'reverse', kind: 'reply', from: 'codex', to: 'claude', messageId: 'm10', deliveryId: 'd10', replyTo: 'm9', observedStates: ['accepted', 'delivered', 'processed'] },
      { direction: 'reverse', kind: 'send', from: 'codex', to: 'dsh', messageId: 'm11', deliveryId: 'd11', replyTo: null, observedStates: ['accepted', 'delivered', 'processed'] },
      { direction: 'reverse', kind: 'reply', from: 'dsh', to: 'codex', messageId: 'm12', deliveryId: 'd12', replyTo: 'm11', observedStates: ['accepted', 'delivered', 'processed'] },
    ]
    expect(evaluateE02RingHops(fwd, { dsh: 4, codex: 4, claude: 4 }).ok).toBe(false)
    expect(evaluateE02RingHops(full, { dsh: 4, codex: 0, claude: 4 }).ok).toBe(false)
    expect(evaluateE02RingHops(full, { dsh: 4, codex: 4, claude: 4 }).ok).toBe(true)

    // 7. Zero-launch missing-home preflight control + separate metadata-only DSH and Claude controls.
    const tmpBase = join(REPO_ROOT, 'artifacts', 'tmp')
    mkdirSync(tmpBase, { recursive: true })
    const stubDir = mkdtempSync(join(tmpBase, 'e01-e02-stub-bin-'))
    const stubEvidenceDir = join(stubDir, 'evidence')
    const logPath = join(stubDir, 'invocations.log')
    const dshValid = join(stubDir, 'dsh-valid')
    const dshMetadataOnly = join(stubDir, 'dsh-metadata-only')
    const fakeCodex = join(stubDir, 'codex-home')
    const claudeValid = join(stubDir, 'claude-valid')
    const claudeMetadataOnly = join(stubDir, 'claude-metadata-only')
    for (const dir of [dshValid, dshMetadataOnly, fakeCodex, claudeValid, claudeMetadataOnly]) {
      mkdirSync(dir, { recursive: true })
    }
    try {
      const fakeDshCli = join(stubDir, 'dsh')
      writeFileSync(
        fakeDshCli,
        `#!/bin/sh\necho "dsh $*" >> "${logPath}"\nif [ "$1" = "--version" ]; then echo "0.4.1-stub"; exit 0; fi\nexit 1\n`,
        'utf8',
      )
      chmodSync(fakeDshCli, 0o755)
      for (const bin of ['codex', 'claude']) {
        const p = join(stubDir, bin)
        writeFileSync(
          p,
          `#!/bin/sh\necho "${bin} $*" >> "${logPath}"\nif [ "$1" = "login" ]; then echo "Logged in"; exit 0; fi\nif [ "$1" = "auth" ]; then echo '{"loggedIn":false}'; exit 0; fi\necho "stub 1.0.0"\n`,
          'utf8',
        )
        chmodSync(p, 0o755)
      }

      // 7a. Missing designations MUST fail with zero subprocess launches.
      const preMissing = preflightThreeHomesIsolated({ PATH: `${stubDir}:/usr/bin:/bin`, DSH_CLI: fakeDshCli })
      expect(preMissing.ok).toBe(false)
      expect(existsSync(logPath) ? readFileSync(logPath, 'utf8').trim() : '').toBe('')

      writeFileSync(join(dshValid, '.credentials.yaml'), 'deepseek-account:\n  accessToken: tok-dsh\n', 'utf8')
      writeFileSync(join(dshMetadataOnly, '.credentials.yaml'), 'metadata: {}\n', 'utf8')
      writeFileSync(
        join(claudeValid, '.credentials.json'),
        JSON.stringify({ claudeAiOauth: { accessToken: 'tok-claude' } }),
        'utf8',
      )
      writeFileSync(join(claudeMetadataOnly, '.claude.json'), '{}', 'utf8')
      writeFileSync(join(claudeMetadataOnly, '.credentials.json'), '{}', 'utf8')
      writeFileSync(join(claudeMetadataOnly, 'settings.json'), '{"theme":"dark"}', 'utf8')

      // 7b. Metadata-only DSH home (with Codex and Claude preconditions satisfied) -> NOT_VERIFIED,
      //     credentialsPresent=false, zero live session launches.
      const metaDshEnv: NodeJS.ProcessEnv = {
        PATH: `${stubDir}:/usr/bin:/bin`,
        DSH_CLI: fakeDshCli,
        CONDUCTABLE_TEST_DSH_HOME: dshMetadataOnly,
        CONDUCTABLE_TEST_CODEX_HOME: fakeCodex,
        CONDUCTABLE_TEST_CLAUDE_HOME: claudeValid,
      }
      const preMetaDsh = preflightThreeHomesIsolated(metaDshEnv)
      expect(preMetaDsh.ok).toBe(false)
      if (!preMetaDsh.ok) {
        expect(preMetaDsh.reasons).toEqual(['CONDUCTABLE_TEST_DSH_HOME lacks usable .credentials.yaml'])
      }
      writeFileSync(logPath, '', 'utf8')
      const e01MetaDsh = await runLiveE01({ env: metaDshEnv, evidenceRoot: stubEvidenceDir })
      const e02MetaDsh = await runLiveE02({ env: metaDshEnv, evidenceRoot: stubEvidenceDir })
      for (const res of [e01MetaDsh, e02MetaDsh]) {
        expect(res.status).toBe('NOT_VERIFIED')
        expect(res.manifest.credentialsPresent).toBe(false)
        expect(res.releaseGateEligible).toBe(false)
        expect(res.attempts).toHaveLength(0)
      }
      const dshInvocations = readFileSync(logPath, 'utf8')
      expect(dshInvocations).not.toMatch(/app-server|\s-p\b|\sstart\b|\srun\b/)

      // 7c. Metadata-only Claude home (with DSH and Codex preconditions satisfied) -> NOT_VERIFIED,
      //     credentialsPresent=false, zero live session launches.
      const metaClaudeEnv: NodeJS.ProcessEnv = {
        PATH: `${stubDir}:/usr/bin:/bin`,
        DSH_CLI: fakeDshCli,
        CONDUCTABLE_TEST_DSH_HOME: dshValid,
        CONDUCTABLE_TEST_CODEX_HOME: fakeCodex,
        CONDUCTABLE_TEST_CLAUDE_HOME: claudeMetadataOnly,
      }
      const preMetaClaude = preflightThreeHomesIsolated(metaClaudeEnv)
      expect(preMetaClaude.ok).toBe(false)
      if (!preMetaClaude.ok) {
        expect(preMetaClaude.reasons).toEqual(['CONDUCTABLE_TEST_CLAUDE_HOME has no usable auth credentials'])
      }
      writeFileSync(logPath, '', 'utf8')
      const e01MetaClaude = await runLiveE01({ env: metaClaudeEnv, evidenceRoot: stubEvidenceDir })
      const e02MetaClaude = await runLiveE02({ env: metaClaudeEnv, evidenceRoot: stubEvidenceDir })
      for (const res of [e01MetaClaude, e02MetaClaude]) {
        expect(res.status).toBe('NOT_VERIFIED')
        expect(res.manifest.credentialsPresent).toBe(false)
        expect(res.releaseGateEligible).toBe(false)
        expect(res.attempts).toHaveLength(0)
      }
      const claudeInvocations = readFileSync(logPath, 'utf8')
      expect(claudeInvocations).not.toMatch(/app-server|\s-p\b|\sstart\b|\srun\b/)
    } finally {
      rmSync(stubDir, { recursive: true, force: true })
    }
  })

  it('E01 (live): isolates provider install, uninstall, and reload in a shared registry with retained history and marker recall', async (ctx) => {
    const res = await runLiveE01()
    if (res.status === 'NOT_VERIFIED') {
      expect(res.manifest.status).toBe('NOT_VERIFIED')
      expect(res.manifest.credentialsPresent).toBe(false)
      expect(res.releaseGateEligible).toBe(false)
      ctx.skip(res.manifest.notes)
      return
    }
    expect(res.status).toBe('PASS')
    expect(res.manifest.mode).toBe('real')
    expect(res.manifest.credentialsPresent).toBe(true)
    expect(res.manifest.models).toHaveLength(3)
    expect(res.releaseGateEligible).toBe(true)
  }, 300_000)

  it('E02 (live): exchanges active bidirectional messages with real SessionRef bindings, conductable_inbox discovery, and 0 conductor relay', async (ctx) => {
    const res = await runLiveE02()
    if (res.status === 'NOT_VERIFIED') {
      expect(res.manifest.status).toBe('NOT_VERIFIED')
      expect(res.manifest.credentialsPresent).toBe(false)
      expect(res.releaseGateEligible).toBe(false)
      ctx.skip(res.manifest.notes)
      return
    }
    expect(res.status).toBe('PASS')
    expect(res.manifest.mode).toBe('real')
    expect(res.manifest.credentialsPresent).toBe(true)
    expect(res.manifest.models).toHaveLength(3)
    expect(res.releaseGateEligible).toBe(true)
  }, 600_000)
})
