/**
 * Wave-2 scenario driver E01 (`R01`, `R08`; spec pp.20, 36–37; ADR-0008):
 * Three independent providers (`dsh:e01`, `codex:e01`, `claude:e01`) over the composed real
 * M2 packages (`session`, `organization`, `messaging`, `agent-tools`), exercising full session
 * lifecycle (`create`, `send`, `history`, `detach`, `resume`, `interrupt`), digest-bound native
 * approval round trip, unload/reload isolation preserving other providers' sessions and persisted
 * data, and redacted evidence emission validated through `tools/evidence-index`.
 */
import { rmSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { asRequestId, type IsoTimestamp } from '../../../packages/api-v1/src/common/index.js'
import type {
  HistoryEntryV1,
  RuntimeProviderV1,
  SessionRef,
} from '../../../packages/api-v1/src/session/index.js'
import {
  composeM2Stack,
  createE2eFakeProvider,
  makeE2eTempDir,
  unwrapErr,
  unwrapOk,
  type E2eFakeProviderHandle,
} from '../support/compose.js'
import { emitAndValidateScenarioEvidence } from './scenario-evidence.js'

const E01_COMMAND = 'corepack pnpm@11.28.5 exec vitest run tests/e2e/scenarios/e01-multi-provider.test.ts'

function withFakeHistory(handle: E2eFakeProviderHandle, nowIso: () => IsoTimestamp): RuntimeProviderV1 {
  const entriesByNativeId = new Map<string, HistoryEntryV1[]>()
  return {
    ...handle.provider,
    async execute(ref, cmd, opts) {
      if (cmd.kind === 'send') {
        const list = entriesByNativeId.get(ref.nativeId) ?? []
        list.push({
          id: `${ref.nativeId}:msg-${list.length + 1}`,
          role: 'user',
          content: cmd.content,
          createdAt: nowIso(),
        })
        entriesByNativeId.set(ref.nativeId, list)
      }
      return handle.provider.execute(ref, cmd, opts)
    },
    async history(ref) {
      return { items: entriesByNativeId.get(ref.nativeId) ?? [] }
    },
  }
}

describe('Wave-2 scenario E01 (fake tier): three-provider lifecycle and unload/reload isolation', () => {
  it('runs create/send/history/detach/resume/interrupt, digest-bound approval, and provider unload isolation across 3 providers', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'l8-w2-e01' })
    const evidenceRoot = makeE2eTempDir('l8-w2-e01-evidence')
    const trace: Record<string, unknown>[] = []
    const logs: string[] = []

    const dsh = createE2eFakeProvider({ id: 'dsh:e01', harness: 'dsh', clock: stack.clock })
    const codex = createE2eFakeProvider({ id: 'codex:e01', harness: 'codex', clock: stack.clock })
    const claude = createE2eFakeProvider({ id: 'claude:e01', harness: 'claude', clock: stack.clock })
    const providers: ReadonlyArray<{ readonly label: string; readonly handle: E2eFakeProviderHandle }> = [
      { label: 'dsh', handle: dsh },
      { label: 'codex', handle: codex },
      { label: 'claude', handle: claude },
    ]

    try {
      const dshProv = withFakeHistory(dsh, () => stack.clock.nowIso())
      const codexProv = withFakeHistory(codex, () => stack.clock.nowIso())
      const claudeProv = withFakeHistory(claude, () => stack.clock.nowIso())

      const disposeDsh = await stack.registerProvider(dshProv)
      let disposeCodex = await stack.registerProvider(codexProv)
      const disposeClaude = await stack.registerProvider(claudeProv)
      await stack.session.reconcileProvider(dsh.providerId)
      await stack.session.reconcileProvider(codex.providerId)
      await stack.session.reconcileProvider(claude.providerId)

      const owner = await stack.authenticateOwner()
      const refs = new Map<string, SessionRef>()

      // 1. Create, send, history, detach, resume, and interrupt on all three independent providers.
      for (const { label, handle } of providers) {
        const created = unwrapOk(
          await owner.session.command('create', {
            providerInstanceId: handle.providerId,
            requestId: asRequestId(`e01-create-${label}`),
            title: `E01 ${label} session`,
          }),
        )
        const ref = created.created?.sessionRef
        expect(ref).toBeDefined()
        if (!ref) throw new Error(`Expected sessionRef for ${label}`)
        expect(ref.providerInstanceId).toBe(handle.providerId)
        refs.set(label, ref)

        const sendRes = unwrapOk(
          await owner.session.command('send', {
            sessionId: ref.id,
            requestId: asRequestId(`e01-send-${label}`),
            content: `hello ${label}`,
          }),
        )
        expect(sendRes.state).toBe('completed')

        const hist = unwrapOk(await owner.session.query('history', { sessionId: ref.id }))
        expect(hist.items).toHaveLength(1)
        expect(hist.items[0]?.content).toBe(`hello ${label}`)

        const detachRes = unwrapOk(
          await owner.session.command('detach', {
            sessionId: ref.id,
            requestId: asRequestId(`e01-detach-${label}`),
          }),
        )
        expect(detachRes.state).toBe('completed')

        const resumeRes = unwrapOk(
          await owner.session.command('resume', {
            sessionId: ref.id,
            requestId: asRequestId(`e01-resume-${label}`),
          }),
        )
        expect(resumeRes.state).toBe('completed')

        const intRes = unwrapOk(
          await owner.session.command('interrupt', {
            sessionId: ref.id,
            requestId: asRequestId(`e01-int-${label}`),
          }),
        )
        expect(intRes.state).toBe('completed')

        const snap = unwrapOk(await owner.session.query('get', { sessionId: ref.id }))
        expect(snap.ref.nativeId).toBe(ref.nativeId)
        expect(snap.ownership).toBe('managed')
        trace.push({ step: 'lifecycle', provider: label, sessionId: ref.id, nativeId: ref.nativeId })
        logs.push(`[E01] lifecycle verified on ${label} (${ref.nativeId})`)
      }

      // 2. Digest-bound native approval round trip on codex: tampered digest rejected, exact digest approved.
      const codexRef = refs.get('codex')
      const dshRef = refs.get('dsh')
      const claudeRef = refs.get('claude')
      if (!codexRef || !dshRef || !claudeRef) throw new Error('Missing expected session refs')

      const pending = codex.triggerPendingRequest(codexRef, {
        nativeRequestId: 'e01-codex-appr-1',
        kind: 'approval',
        actionDigest: 'sha256:e01-exact-digest',
        summary: 'Allow bounded tool call',
      })
      const tamperedErr = unwrapErr(
        await owner.session.command('resolveRequest', {
          sessionId: codexRef.id,
          requestId: asRequestId('e01-appr-tampered'),
          nativeRequestId: pending.nativeRequestId,
          actionDigest: 'sha256:tampered-digest',
          generation: pending.generation,
          decision: { action: 'approve', decisionId: 'dec-e01-tampered' },
        }),
      )
      expect(tamperedErr.code).toBe('CONFLICT')

      const approved = unwrapOk(
        await owner.session.command('resolveRequest', {
          sessionId: codexRef.id,
          requestId: asRequestId('e01-appr-ok'),
          nativeRequestId: pending.nativeRequestId,
          actionDigest: pending.actionDigest,
          generation: pending.generation,
          decision: { action: 'approve', decisionId: 'dec-e01-ok' },
        }),
      )
      expect(approved.state).toBe('completed')
      expect(codex.resolveRequestCalls).toBe(1)
      trace.push({ step: 'approval', provider: 'codex', tamperedCode: tamperedErr.code, approved: true })

      // 3. Unload codex: dsh and claude sessions remain live and executable; codex data persists.
      disposeCodex()
      const dshAfterUnload = unwrapOk(
        await owner.session.command('send', {
          sessionId: dshRef.id,
          requestId: asRequestId('e01-dsh-after-codex-unload'),
          content: 'still live',
        }),
      )
      const claudeAfterUnload = unwrapOk(
        await owner.session.command('send', {
          sessionId: claudeRef.id,
          requestId: asRequestId('e01-claude-after-codex-unload'),
          content: 'still live',
        }),
      )
      expect(dshAfterUnload.state).toBe('completed')
      expect(claudeAfterUnload.state).toBe('completed')

      const persistedCodex = unwrapOk(await owner.session.query('get', { sessionId: codexRef.id }))
      expect(persistedCodex.ref.nativeId).toBe(codexRef.nativeId)
      expect(persistedCodex.ownership).toBe('managed')

      // Reload codex: ownership remains managed (never downgraded to observed) and commands work again.
      codex.bumpGeneration()
      disposeCodex = await stack.registerProvider(codexProv)
      await stack.session.reconcileProvider(codex.providerId)

      const codexAfterReload = unwrapOk(
        await owner.session.command('send', {
          sessionId: codexRef.id,
          requestId: asRequestId('e01-codex-after-reload'),
          content: 'resumed after reload',
        }),
      )
      expect(codexAfterReload.state).toBe('completed')
      const reloadedSnap = unwrapOk(await owner.session.query('get', { sessionId: codexRef.id }))
      expect(reloadedSnap.ownership).toBe('managed')
      trace.push({ step: 'unload-reload', unloaded: 'codex', othersLive: true, ownershipRestored: reloadedSnap.ownership })
      logs.push('[E01] codex unload/reload isolation verified; dsh and claude unaffected')

      disposeDsh()
      disposeCodex()
      disposeClaude()

      // 4. Emit redacted manifest + log + trace and validate through tools/evidence-index.
      const evidence = await emitAndValidateScenarioEvidence({
        requirement: 'R01',
        testId: 'E01',
        status: 'PASS',
        command: E01_COMMAND,
        expected: { providers: 3, digestBoundApproval: true, unloadIsolation: true },
        actual: {
          providersVerified: ['dsh:e01', 'codex:e01', 'claude:e01'],
          tamperedDigestCode: tamperedErr.code,
          codexOwnershipAfterReload: reloadedSnap.ownership,
        },
        sideEffects: {
          dshDispatches: dsh.dispatches.length,
          codexDispatches: codex.dispatches.length,
          claudeDispatches: claude.dispatches.length,
          resolveRequestCalls: codex.resolveRequestCalls,
        },
        logs,
        trace,
        notes: 'Deterministic fake-provider E01 run (not a release-gate real-harness PASS; see ADR-0008 §6).',
        evidenceRoot,
        caseSlug: 'e01-fake',
      })
      expect(evidence.manifest.mode).toBe('fake')
    } finally {
      rmSync(evidenceRoot, { recursive: true, force: true })
      await stack.dispose({ removeDataDir: true })
    }
  })
})
