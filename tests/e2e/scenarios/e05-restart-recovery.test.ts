/**
 * Wave-2 scenario driver E05 (`R08`; spec pp.32, 36–37; ADR-0008):
 * M2-layer host and provider restart recovery in `spec p.32` order (identity/grants -> provider
 * register/fence -> snapshot & pending-request reconcile -> outbox -> `IN_DOUBT` reconciliation),
 * proving zero duplicate execution, ownership restoration across 3 providers, and stale approval
 * rejection. Per ADR-0008 §2, emits `status: 'NOT_VERIFIED'` for full R1 `E05` until
 * `@conductable/coordination` (durable tasks and decisions) lands, while asserting all M2-layer
 * recovery invariants pass and validating the manifest through `tools/evidence-index`.
 */
import { rmSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { asRequestId, type CommandReceiptV1 } from '../../../packages/api-v1/src/common/index.js'
import type {
  DeliveryId,
  DeliveryReceiptV1,
  EndpointTransportV1,
  MemberReceiptV1,
} from '../../../packages/api-v1/src/messaging/index.js'
import type { RuntimeProviderV1 } from '../../../packages/api-v1/src/session/index.js'
import { DEFAULT_PERSONAL_SCOPE_ID } from '../../../packages/organization/src/index.js'
import {
  IMMEDIATE_POLICY,
  authDshAgent,
  makeDeferred,
  restartFromCrashSnapshot,
  seedMessagingAgents,
} from '../runtime/crash-matrix/harness.js'
import {
  composeM2Stack,
  createE2eFakeProvider,
  makeE2eTempDir,
  unwrapErr,
  unwrapOk,
  type ComposedM2Stack,
} from '../support/compose.js'
import { emitAndValidateScenarioEvidence } from './scenario-evidence.js'

const E05_COMMAND = 'corepack pnpm@11.28.5 exec vitest run tests/e2e/scenarios/e05-restart-recovery.test.ts'

describe('Wave-2 scenario E05 (fake tier, M2 layer): restart recovery in spec p.32 order', () => {
  it('recovers identity, 3-provider ownership, unsettled ledger in-doubt, stale approval fencing, and messaging IN_DOUBT with zero duplicates', async () => {
    const boot1 = await composeM2Stack({ dirPrefix: 'l8-w2-e05', messaging: { retryDelayMs: 0 } })
    const evidenceRoot = makeE2eTempDir('l8-w2-e05-evidence')
    let boot2: ComposedM2Stack | undefined
    const trace: Record<string, unknown>[] = []
    const logs: string[] = []

    const dsh = createE2eFakeProvider({ id: 'dsh:e05', harness: 'dsh', clock: boot1.clock })
    const codex = createE2eFakeProvider({ id: 'codex:e05', harness: 'codex', clock: boot1.clock })
    const claude = createE2eFakeProvider({ id: 'claude:e05', harness: 'claude', clock: boot1.clock })
    const providerIds = [dsh.providerId, codex.providerId, claude.providerId] as const

    let dshSendEffects = 0
    const enteredSend = makeDeferred()
    const hungSend = makeDeferred<CommandReceiptV1>()

    const crashWrappedDsh: RuntimeProviderV1 = {
      ...dsh.provider,
      execute(ref, cmd, opts) {
        if (cmd.kind === 'send' && cmd.content === 'e05-crash-before-settle') {
          dshSendEffects += 1
          enteredSend.resolve()
          return hungSend.promise
        }
        return dsh.provider.execute(ref, cmd, opts)
      },
    }

    try {
      // --- Boot 1: seed org identity/bindings, 3-provider sessions, volatile approval, in-flight send, IN_DOUBT msg ---
      await boot1.registerProvider(crashWrappedDsh)
      await boot1.registerProvider(codex.provider)
      await boot1.registerProvider(claude.provider)
      await Promise.all(providerIds.map(id => boot1.session.reconcileProvider(id)))

      await seedMessagingAgents(boot1)
      const owner1 = await boot1.authenticateOwner()

      const dshRef = unwrapOk(
        await owner1.session.command('create', {
          providerInstanceId: dsh.providerId,
          requestId: asRequestId('e05-create-dsh'),
          title: 'E05 DSH',
        }),
      ).created?.sessionRef
      const codexRef = unwrapOk(
        await owner1.session.command('create', {
          providerInstanceId: codex.providerId,
          requestId: asRequestId('e05-create-codex'),
          title: 'E05 Codex',
        }),
      ).created?.sessionRef
      const claudeRef = unwrapOk(
        await owner1.session.command('create', {
          providerInstanceId: claude.providerId,
          requestId: asRequestId('e05-create-claude'),
          title: 'E05 Claude',
        }),
      ).created?.sessionRef
      if (!dshRef || !codexRef || !claudeRef) throw new Error('Expected session refs for all 3 providers')

      // Open a volatile pending approval on codex prior to crash.
      const volatileApproval = codex.triggerPendingRequest(codexRef, {
        nativeRequestId: 'e05-volatile-appr',
        kind: 'approval',
        actionDigest: 'sha256:e05-volatile',
        summary: 'Volatile Codex approval before restart',
      })

      // Start an unsettled session send on dsh that executes side effect #1 then hangs until crash.
      const inFlightSend = owner1.session.command('send', {
        sessionId: dshRef.id,
        requestId: asRequestId('e05-unsettled-send'),
        content: 'e05-crash-before-settle',
      })
      void inFlightSend.catch(() => {})
      await enteredSend.promise
      expect(dshSendEffects).toBe(1)

      // Seed an IN_DOUBT outbound messaging delivery (1 external effect before transport drop).
      let boot1MsgEffects = 0
      const disposePolicy1 = boot1.msgRegistry.register('wakeupPolicy', IMMEDIATE_POLICY)
      const disposeTransport1 = boot1.msgRegistry.register('endpoint', {
        id: 'dsh',
        async deliver(_addr, batch): Promise<readonly MemberReceiptV1[]> {
          boot1MsgEffects += batch.members.length
          throw new Error('simulated crash after external accept')
        },
      })
      const sender1 = await authDshAgent(boot1, 'sender')
      const sentMsg = unwrapOk(
        await sender1.messaging.command('send', {
          requestId: asRequestId('e05-msg-indoubt'),
          to: 'p_target',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          kind: 'direct',
          content: [{ kind: 'text', text: 'must not blind resend' }],
          delivery: 'wake',
        }),
      )
      await boot1.msgRuntime.worker.processOnce()
      expect(boot1MsgEffects).toBe(1)
      expect(unwrapOk(await sender1.messaging.query('delivery', { deliveryId: sentMsg.deliveryId })).state).toBe('IN_DOUBT')
      disposeTransport1()
      disposePolicy1()
      trace.push({ step: 'boot1-seeded', dshSendEffects, boot1MsgEffects, deliveryId: sentMsg.deliveryId })
      logs.push('[E05] boot1 seeded 3 providers, volatile approval, unsettled send, and IN_DOUBT delivery')

      // --- Boot 2: snapshot-isolated restart in spec p.32 order ---
      const restarted = await restartFromCrashSnapshot(boot1, providerIds)
      boot2 = restarted
      const owner2 = await restarted.authenticateOwner()

      // Stage 1: identity/grants persisted in SQLite.
      const participants = unwrapOk(await owner2.organization.query('participants', {}))
      expect(participants.items.some(p => p.id === 'p_sender')).toBe(true)
      expect(participants.items.some(p => p.id === 'p_target')).toBe(true)

      // Stage 2: session ledger recovered to in-doubt BEFORE provider re-registration.
      const recoveredBeforeReg = unwrapOk(
        await owner2.session.query('commandStatus', { requestId: asRequestId('e05-unsettled-send') }),
      )
      expect(recoveredBeforeReg.state).toBe('in-doubt')

      // Stage 3: provider register/fence + ownership restore across all 3 providers.
      dsh.bumpGeneration()
      codex.bumpGeneration()
      claude.bumpGeneration()
      await restarted.registerProvider(crashWrappedDsh)
      await restarted.registerProvider(codex.provider)
      await restarted.registerProvider(claude.provider)
      await Promise.all(providerIds.map(id => restarted.session.reconcileProvider(id)))

      for (const ref of [dshRef, codexRef, claudeRef]) {
        const snap = unwrapOk(await owner2.session.query('get', { sessionId: ref.id }))
        expect(snap.ownership).toBe('managed')
      }

      // Replay of unsettled send returns in-doubt (replayed=true) with ZERO duplicate provider effects.
      const replayedSend = unwrapOk(
        await owner2.session.command('send', {
          sessionId: dshRef.id,
          requestId: asRequestId('e05-unsettled-send'),
          content: 'e05-crash-before-settle',
        }),
      )
      expect(replayedSend.state).toBe('in-doubt')
      expect(replayedSend.replayed).toBe(true)
      expect(dshSendEffects).toBe(1)

      // Stale volatile approval from Boot 1 generation is rejected (never reused).
      const staleApprErr = unwrapErr(
        await owner2.session.command('resolveRequest', {
          sessionId: codexRef.id,
          requestId: asRequestId('e05-stale-appr-replay'),
          nativeRequestId: volatileApproval.nativeRequestId,
          actionDigest: volatileApproval.actionDigest,
          generation: volatileApproval.generation,
          decision: { action: 'approve', decisionId: 'dec-e05-stale' },
        }),
      )
      expect(['CONFLICT', 'NOT_FOUND', 'EXPIRED']).toContain(staleApprErr.code)
      expect(codex.resolveRequestCalls).toBe(0)

      // Stage 4: outbox worker does NOT blindly resend IN_DOUBT; reconcile settles once to delivered.
      let boot2DeliverCalls = 0
      const reconciledIds: DeliveryId[] = []
      const disposePolicy2 = boot2.msgRegistry.register('wakeupPolicy', IMMEDIATE_POLICY)
      const transport2: EndpointTransportV1 = {
        id: 'dsh',
        async deliver(): Promise<readonly MemberReceiptV1[]> {
          boot2DeliverCalls += 1
          return []
        },
        async reconcile(deliveryId): Promise<DeliveryReceiptV1> {
          reconciledIds.push(deliveryId)
          return { kind: 'delivered', externalReceiptId: `ext-e05-reconciled-${deliveryId}` }
        },
      }
      const disposeTransport2 = boot2.msgRegistry.register('endpoint', transport2)
      await boot2.msgRuntime.worker.processOnce()
      expect(boot2DeliverCalls).toBe(0)

      await boot2.msgRuntime.worker.reconcileInDoubt()
      const sender2 = await authDshAgent(boot2, 'sender')
      const settledDelivery = unwrapOk(await sender2.messaging.query('delivery', { deliveryId: sentMsg.deliveryId }))
      expect(settledDelivery.state).toBe('delivered')
      expect(boot2DeliverCalls).toBe(0)
      expect(reconciledIds).toEqual([sentMsg.deliveryId])
      disposeTransport2()
      disposePolicy2()

      trace.push({
        step: 'boot2-recovered',
        recoveredBeforeReg: recoveredBeforeReg.state,
        dshSendEffects,
        staleApprCode: staleApprErr.code,
        boot2DeliverCalls,
        reconciledIds,
      })
      logs.push('[E05] M2-layer restart recovery verified; full R1 E05 remains NOT_VERIFIED pending @conductable/coordination')

      // Emit honest NOT_VERIFIED manifest for full R1 E05 (ADR-0008 §2: coordination task+decision recovery pending).
      const evidence = await emitAndValidateScenarioEvidence({
        requirement: 'R08',
        testId: 'E05',
        status: 'NOT_VERIFIED',
        command: E05_COMMAND,
        expected: {
          m2LayerRecovery: true,
          zeroDuplicateEffects: true,
          fullR1RequiresCoordination: true,
        },
        actual: {
          m2LayerPassed: true,
          recoveredBeforeReg: recoveredBeforeReg.state,
          replayedSend: replayedSend.replayed,
          staleApprCode: staleApprErr.code,
          boot2DeliverCalls,
          reconciledIds,
          missingWave2Domains: ['@conductable/coordination (tasks, durable decisions)'],
        },
        sideEffects: { dshSendEffects, boot1MsgEffects, boot2DeliverCalls, resolveRequestCalls: codex.resolveRequestCalls },
        logs,
        trace,
        notes: 'M2-layer E05 invariants passed in fake mode; full R1 E05 remains NOT_VERIFIED until @conductable/coordination lands (ADR-0008 §2).',
        evidenceRoot,
        caseSlug: 'e05-m2-fake',
      })
      expect(evidence.manifest.status).toBe('NOT_VERIFIED')
    } finally {
      hungSend.resolve({ requestId: asRequestId('e05-unsettled-send'), status: 'accepted' })
      rmSync(evidenceRoot, { recursive: true, force: true })
      if (boot2) await boot2.dispose({ removeDataDir: true })
      else await boot1.dispose({ removeDataDir: true })
    }
  })
})
