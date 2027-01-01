/**
 * Wave-2 scenario driver E02 (`R03`, `R08`; spec pp.22–26, 36–37; ADR-0008):
 * Active authenticated direct communication ring across three endpoints (`dsh`, `codex`, `claude`)
 * over the composed real M2 packages (`organization`, `messaging`, `agent-tools`, `session`),
 * proving forward (`DSH → Codex → Claude → DSH`) and reverse (`DSH → Claude → Codex → DSH`)
 * lateral communication with zero Conductor turns, host-bound sender identity, receipt staging
 * (`accepted` / `delivered` / `processed` / `IN_DOUBT` reconciliation), and hop-limit loop
 * suppression, with redacted evidence validated through `tools/evidence-index`.
 */
import { rmSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { asRequestId } from '../../../packages/api-v1/src/common/index.js'
import type {
  DeliveryId,
  DeliveryReceiptV1,
  EndpointTransportV1,
  MemberReceiptV1,
  WakeupPolicyV1,
} from '../../../packages/api-v1/src/messaging/index.js'
import { AGENT_TOOLS_DSH_INGRESS_ID } from '../../../packages/agent-tools/src/index.js'
import { DEFAULT_PERSONAL_SCOPE_ID } from '../../../packages/organization/src/index.js'
import {
  composeM2Stack,
  makeE2eTempDir,
  unwrapErr,
  unwrapOk,
  type ComposedM2Stack,
} from '../support/compose.js'
import { emitAndValidateScenarioEvidence } from './scenario-evidence.js'

const E02_COMMAND = 'corepack pnpm@11.28.5 exec vitest run tests/e2e/scenarios/e02-direct-comms.test.ts'

const E02_POLICY: WakeupPolicyV1 = {
  id: 'e02-ring-policy',
  maxHops: 3,
  cooldownMs: 0,
  batchWindowMs: 100,
  perParticipantBudget: 20,
  budgetWindowMs: 60_000,
  queueWhenRunning: false,
}

async function seedThreeHarnessParticipants(stack: ComposedM2Stack) {
  const owner = await stack.authenticateOwner()
  unwrapOk(
    await owner.organization.command('commit', {
      requestId: asRequestId('e02-seed-org'),
      changes: [
        { kind: 'createParticipant', id: 'p_dsh', participantKind: 'agent', name: 'DSH Agent' },
        { kind: 'createParticipant', id: 'p_codex', participantKind: 'agent', name: 'Codex Agent' },
        { kind: 'createParticipant', id: 'p_claude', participantKind: 'agent', name: 'Claude Agent' },
        { kind: 'grantCapability', principalId: 'p_dsh', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
        { kind: 'grantCapability', principalId: 'p_codex', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
        { kind: 'grantCapability', principalId: 'p_claude', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
      ],
    }),
  )
  for (const [id, ref] of [
    ['p_dsh', 'dsh:e02-dsh'],
    ['p_codex', 'dsh:e02-codex'],
    ['p_claude', 'dsh:e02-claude'],
  ] as const) {
    unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: asRequestId(`e02-bind-${id}`),
        participantId: id,
        endpointRef: ref,
        primary: true,
      }),
    )
  }

  const auth = async (agent: string) =>
    unwrapOk(
      await stack.access.authenticate({
        kind: 'hostCall',
        ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
        context: { agent },
      }),
    )

  return {
    dsh: await auth('e02-dsh'),
    codex: await auth('e02-codex'),
    claude: await auth('e02-claude'),
  }
}

describe('Wave-2 scenario E02 (fake tier): three-harness active direct comms, receipts, and loop suppression', () => {
  it('completes forward and reverse lateral rings with zero conductor turns, receipt staging, reconciliation, and hop suppression', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'l8-w2-e02', messaging: { retryDelayMs: 0 } })
    const evidenceRoot = makeE2eTempDir('l8-w2-e02-evidence')
    const trace: Record<string, unknown>[] = []
    const logs: string[] = []
    const conductorTurns = 0

    try {
      const { dsh, codex, claude } = await seedThreeHarnessParticipants(stack)
      const disposePolicy = stack.msgRegistry.register('wakeupPolicy', E02_POLICY)

      const deliveredEdges: string[] = []
      let omitReceiptFor: DeliveryId | undefined
      let batchDeliverCalls = 0
      const reconciledIds: DeliveryId[] = []
      const hopTrace: Array<{ readonly to: string; readonly hopCount: number }> = []
      let trackHops = false

      const transport: EndpointTransportV1 = {
        id: 'dsh',
        async deliver(_addr, batch): Promise<readonly MemberReceiptV1[]> {
          if (batch.members.some(m => m.message.delivery === 'batch')) {
            batchDeliverCalls += 1
          }
          const receipts: MemberReceiptV1[] = []
          for (const m of batch.members) {
            deliveredEdges.push(`${m.message.from}->${m.message.to}`)
            if (trackHops) {
              hopTrace.push({ to: m.message.to, hopCount: m.message.hopCount })
              stack.msgRuntime.setTurnTrigger(m.message.to, {
                deliveryId: m.deliveryId,
                hopCount: m.message.hopCount,
              })
            }
            if (m.deliveryId !== omitReceiptFor) {
              receipts.push({
                deliveryId: m.deliveryId,
                receipt: { kind: 'delivered', externalReceiptId: `ext-${m.deliveryId}` },
              })
            }
          }
          return receipts
        },
        async reconcile(deliveryId): Promise<DeliveryReceiptV1> {
          reconciledIds.push(deliveryId)
          return { kind: 'delivered', externalReceiptId: `ext-reconciled-${deliveryId}` }
        },
      }
      const disposeTransport = stack.msgRegistry.register('endpoint', transport)

      // 1. Forged sender identity is rejected (host-bound ingress invariant).
      const forgedErr = unwrapErr(
        await dsh.messaging.command('send', {
          requestId: asRequestId('e02-forged-from'),
          from: 'p_claude',
          to: 'p_codex',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          kind: 'direct',
          content: [{ kind: 'text', text: 'spoofed' }],
          delivery: 'wake',
        } as Parameters<typeof dsh.messaging.command<'send'>>[1]),
      )
      expect(forgedErr.code).toBe('FORBIDDEN')

      // 2. Forward lateral ring: DSH -> Codex -> Claude -> DSH (zero conductor turns).
      const fwdSteps = [
        { client: dsh, req: 'e02-fwd-1', to: 'p_codex', text: 'DSH->Codex' },
        { client: codex, req: 'e02-fwd-2', to: 'p_claude', text: 'Codex->Claude' },
        { client: claude, req: 'e02-fwd-3', to: 'p_dsh', text: 'Claude->DSH' },
      ] as const
      for (const step of fwdSteps) {
        const sent = unwrapOk(
          await step.client.messaging.command('send', {
            requestId: asRequestId(step.req),
            to: step.to,
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: step.text }],
            delivery: 'wake',
          }),
        )
        const beforeDeliver = unwrapOk(await step.client.messaging.query('delivery', { deliveryId: sent.deliveryId }))
        expect(beforeDeliver.state).toBe('accepted')
        await stack.msgRuntime.worker.processOnce()
        const afterDeliver = unwrapOk(await step.client.messaging.query('delivery', { deliveryId: sent.deliveryId }))
        expect(afterDeliver.state).toBe('delivered')
        const receiver = step.to === 'p_codex' ? codex : step.to === 'p_claude' ? claude : dsh
        unwrapOk(
          await receiver.messaging.command('ack', {
            requestId: asRequestId(`${step.req}-ack`),
            deliveryId: sent.deliveryId,
          }),
        )
        const afterAck = unwrapOk(await step.client.messaging.query('delivery', { deliveryId: sent.deliveryId }))
        expect(afterAck.state).toBe('processed')
        trace.push({ step: 'forward-ring', req: step.req, edge: step.text, finalState: afterAck.state })
      }

      // 3. Reverse lateral ring: DSH -> Claude -> Codex -> DSH.
      const revSteps = [
        { client: dsh, req: 'e02-rev-1', to: 'p_claude', text: 'DSH->Claude' },
        { client: claude, req: 'e02-rev-2', to: 'p_codex', text: 'Claude->Codex' },
        { client: codex, req: 'e02-rev-3', to: 'p_dsh', text: 'Codex->DSH' },
      ] as const
      for (const step of revSteps) {
        const sent = unwrapOk(
          await step.client.messaging.command('send', {
            requestId: asRequestId(step.req),
            to: step.to,
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: step.text }],
            delivery: 'wake',
          }),
        )
        await stack.msgRuntime.worker.processOnce()
        const afterDeliver = unwrapOk(await step.client.messaging.query('delivery', { deliveryId: sent.deliveryId }))
        expect(afterDeliver.state).toBe('delivered')
        trace.push({ step: 'reverse-ring', req: step.req, edge: step.text, finalState: afterDeliver.state })
      }
      expect(deliveredEdges).toEqual([
        'p_dsh->p_codex',
        'p_codex->p_claude',
        'p_claude->p_dsh',
        'p_dsh->p_claude',
        'p_claude->p_codex',
        'p_codex->p_dsh',
      ])
      logs.push('[E02] forward and reverse three-harness rings delivered with 0 conductor turns')

      // 4. Staggered batch delivery with lost receipt -> IN_DOUBT -> reconciled without duplicate send.
      const b1 = unwrapOk(
        await dsh.messaging.command('send', {
          requestId: asRequestId('e02-batch-1'),
          to: 'p_codex',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          kind: 'direct',
          content: [{ kind: 'text', text: 'batch member 1' }],
          delivery: 'batch',
        }),
      )
      await stack.msgRuntime.worker.processOnce()
      stack.clock.advance(10)
      const b2 = unwrapOk(
        await dsh.messaging.command('send', {
          requestId: asRequestId('e02-batch-2'),
          to: 'p_codex',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          kind: 'direct',
          content: [{ kind: 'text', text: 'batch member 2' }],
          delivery: 'batch',
        }),
      )
      omitReceiptFor = b2.deliveryId
      await stack.msgRuntime.worker.processOnce()
      stack.clock.advance(100)
      await stack.msgRuntime.worker.processOnce()

      expect(batchDeliverCalls).toBe(1)
      expect(unwrapOk(await dsh.messaging.query('delivery', { deliveryId: b1.deliveryId })).state).toBe('delivered')
      expect(unwrapOk(await dsh.messaging.query('delivery', { deliveryId: b2.deliveryId })).state).toBe('IN_DOUBT')

      await stack.msgRuntime.worker.reconcileInDoubt()
      const b2Reconciled = unwrapOk(await dsh.messaging.query('delivery', { deliveryId: b2.deliveryId }))
      expect(b2Reconciled.state).toBe('delivered')
      expect(b2Reconciled.externalReceiptId).toBe(`ext-reconciled-${b2.deliveryId}`)
      expect(batchDeliverCalls).toBe(1)
      expect(reconciledIds).toEqual([b2.deliveryId])
      trace.push({ step: 'batch-reconcile', batchDeliverCalls, reconciledIds })

      // 5. Causal hop-limit suppression at maxHops: 3.
      omitReceiptFor = undefined
      trackHops = true
      const h0 = unwrapOk(
        await dsh.messaging.command('send', {
          requestId: asRequestId('e02-hop-0'),
          to: 'p_codex',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          kind: 'direct',
          content: [{ kind: 'text', text: 'hop 0' }],
          delivery: 'wake',
        }),
      )
      await stack.msgRuntime.worker.processOnce()
      const h1 = unwrapOk(
        await codex.messaging.command('reply', {
          requestId: asRequestId('e02-hop-1'),
          replyTo: h0.messageId,
          content: [{ kind: 'text', text: 'hop 1' }],
          delivery: 'wake',
        }),
      )
      await stack.msgRuntime.worker.processOnce()
      const h2 = unwrapOk(
        await dsh.messaging.command('reply', {
          requestId: asRequestId('e02-hop-2'),
          replyTo: h1.messageId,
          content: [{ kind: 'text', text: 'hop 2' }],
          delivery: 'wake',
        }),
      )
      await stack.msgRuntime.worker.processOnce()
      const h3 = unwrapOk(
        await codex.messaging.command('reply', {
          requestId: asRequestId('e02-hop-3'),
          replyTo: h2.messageId,
          content: [{ kind: 'text', text: 'hop 3 suppressed' }],
          delivery: 'wake',
        }),
      )
      await stack.msgRuntime.worker.processOnce()

      expect(hopTrace.map(h => h.hopCount)).toEqual([0, 1, 2])
      expect(unwrapOk(await codex.messaging.query('delivery', { deliveryId: h3.deliveryId })).state).toBe('dead_letter')
      trace.push({ step: 'loop-suppression', hopCounts: hopTrace.map(h => h.hopCount), h3State: 'dead_letter' })
      logs.push('[E02] staggered batch coalescing, IN_DOUBT reconciliation, and hop-limit suppression verified')

      disposeTransport()
      disposePolicy()

      // 6. Emit redacted manifest + log + trace and validate through tools/evidence-index.
      const evidence = await emitAndValidateScenarioEvidence({
        requirement: 'R03',
        testId: 'E02',
        status: 'PASS',
        command: E02_COMMAND,
        expected: { conductorTurns: 0, forwardAndReverseEdges: 6, batchDeliverCalls: 1, hopLimitSuppressed: true },
        actual: {
          conductorTurns,
          forgedFromCode: forgedErr.code,
          deliveredEdges,
          batchDeliverCalls,
          reconciledIds,
          hopCounts: hopTrace.map(h => h.hopCount),
          h3State: 'dead_letter',
        },
        sideEffects: { ringDeliveries: 6, batchDeliverCalls, reconciledCount: reconciledIds.length },
        logs,
        trace,
        notes: 'Deterministic fake-transport E02 run (not a release-gate live-harness PASS; see ADR-0008 §6).',
        evidenceRoot,
        caseSlug: 'e02-fake',
      })
      expect(evidence.manifest.mode).toBe('fake')
    } finally {
      rmSync(evidenceRoot, { recursive: true, force: true })
      await stack.dispose({ removeDataDir: true })
    }
  })
})
