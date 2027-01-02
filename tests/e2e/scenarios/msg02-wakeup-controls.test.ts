/**
 * MSG-02 Deterministic Scenario Driver: Wakeup cooldown, hop limit, and per-participant
 * wakeup budget (`R03`, `MSG-02`; spec p.26; ADR-0007 §8).
 *
 * Exercises strictly through the public `@conductable/api-v1` messaging client
 * (`BoundClientV1.messaging`: `command`, `query`, `subscribe`) and public registries
 * (`MessagingRegistryV1.register('wakeupPolicy', ...)` / `'endpoint'`), with zero
 * messaging internals and a deterministic fake clock (no real sleeps):
 * 1. **Wakeup cooldown (`wakeupCooldown`)**: a second wake inside `cooldownMs` is
 *    deferred (`state: 'accepted'`, `nextAttemptAt >= lastWakeAt + cooldownMs`), NOT
 *    dropped, and delivers with `wake: true` once the fake clock passes the cooldown window.
 * 2. **Wakeup budget (`wakeupBudget`)**: exhausting `perParticipantBudget` inside
 *    `budgetWindowMs` stops wakes (`wake: false`), still delivers to the inbox without
 *    dropping, and surfaces a structured `ConductableErrorV1` (`code: 'UNAVAILABLE'`,
 *    `detail.reason: 'wakeup-budget-exhausted'`) on `DeliveryV1.lastError` via both
 *    `messaging.query('delivery', ...)` and `messaging.query('inbox', ...)`; advancing
 *    the fake clock past `budgetWindowMs` restores waking.
 * 3. **Hop limit (`hopLimit`)**: an automated reply chain reaching `maxHops` is never
 *    dispatched to the transport, is dead-lettered (`state: 'dead_letter'`), and surfaces
 *    a structured `ConductableErrorV1` (`code: 'FORBIDDEN'`, `detail.reason: 'hop-limit-exceeded'`,
 *    `hopCount`, `maxHops`) via `messaging.query('delivery', ...)`.
 * 4. Emits `MSG-02` evidence manifest with per-sub-criterion status fields and validates
 *    through `tools/evidence-index`.
 */
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AGENT_TOOLS_DSH_INGRESS_ID } from '../../../packages/agent-tools/src/index.js'
import type { AccessServiceV1 } from '../../../packages/api-v1/src/access/index.js'
import { asRequestId } from '../../../packages/api-v1/src/common/index.js'
import type {
  DeliveryId,
  HopTriggerV1,
  MessagingRegistryV1,
  OutboundDeliveryV1,
} from '../../../packages/api-v1/src/messaging/index.js'
import type { AccessServiceHandle } from '../../../packages/session/src/index.js'
import { composeCordisPlugins, unwrapOk } from '../support/compose.js'
import { emitAndValidateScenarioEvidence } from './scenario-evidence.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const MSG02_CMD = 'corepack pnpm@11.28.5 exec vitest run tests/e2e/scenarios/msg02-wakeup-controls.test.ts'

function makeTempDir(prefix: string): string {
  const base = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${prefix}-`))
}

interface RecordedTransportCall {
  readonly deliveryId: DeliveryId
  readonly recipientId: string
  readonly hopCount: number
  readonly wake: boolean
  readonly at: number
}

describe('MSG-02 (deterministic fake clock): wakeup cooldown, budget exhaustion, and hop limit via public clients', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    vi.useRealTimers()
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('enforces wakeup cooldown deferral, budget exhaustion structured error, and hop-limit dead-lettering through public messaging clients', async () => {
    const workDir = makeTempDir('msg02-wakeup')
    const evidenceRoot = join(workDir, 'evidence')
    tempDirs.push(workDir)

    const logs: string[] = []
    const trace: Record<string, unknown>[] = []

    // Deterministic fake clock: fake Date + setTimeout/setInterval only (leave setImmediate/nextTick real for Cordis).
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    })
    const t0 = Date.parse('2027-01-02T00:00:00.000Z')
    vi.setSystemTime(t0)

    const turnTriggers = new Map<string, HopTriggerV1>()
    const transportCalls: RecordedTransportCall[] = []
    const scopeId = 'team-msg02'
    const aliceId = 'msg02-alice'
    const bobId = 'msg02-bob'

    const composed = await composeCordisPlugins({
      order: ['session', 'organization', 'messaging', 'agent-tools'],
      dataDir: join(workDir, 'runtime-data'),
      configs: {
        'agent-tools': {
          agentTransportIds: [],
        },
        messaging: {
          pollIntervalMs: 50,
          getTurnTrigger: participantId => turnTriggers.get(participantId),
        },
      },
    })
    await vi.advanceTimersByTimeAsync(100)

    try {
      const access = composed.ctx.get('conductableAccessV1') as AccessServiceHandle & AccessServiceV1
      const msgReg = composed.ctx.get('conductableMessagingV1') as MessagingRegistryV1
      const owner = unwrapOk(
        await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
      )

      // Provision scope, participants, grants, and DSH endpoint bindings through public org client.
      unwrapOk(
        await owner.organization.command('commit', {
          requestId: asRequestId('msg02-setup-org'),
          changes: [
            { kind: 'createScope', id: scopeId, name: 'MSG-02 Team' },
            { kind: 'createParticipant', id: aliceId, participantKind: 'agent', name: 'Alice' },
            { kind: 'createParticipant', id: bobId, participantKind: 'agent', name: 'Bob' },
            { kind: 'addMember', memberId: aliceId, scopeId },
            { kind: 'addMember', memberId: bobId, scopeId },
            { kind: 'grantCapability', principalId: aliceId, capability: 'messaging.send', scopeId, effect: 'allow' },
            { kind: 'grantCapability', principalId: aliceId, capability: 'messaging.read', scopeId, effect: 'allow' },
            { kind: 'grantCapability', principalId: bobId, capability: 'messaging.send', scopeId, effect: 'allow' },
            { kind: 'grantCapability', principalId: bobId, capability: 'messaging.read', scopeId, effect: 'allow' },
          ],
        }),
      )
      unwrapOk(
        await owner.organization.command('bindEndpoint', {
          requestId: asRequestId('msg02-bind-alice'),
          participantId: aliceId,
          endpointRef: 'dsh:msg02-alice',
          primary: true,
        }),
      )
      unwrapOk(
        await owner.organization.command('bindEndpoint', {
          requestId: asRequestId('msg02-bind-bob'),
          participantId: bobId,
          endpointRef: 'dsh:msg02-bob',
          primary: true,
        }),
      )

      const alice = unwrapOk(
        await access.authenticate({
          kind: 'hostCall',
          ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
          context: { agent: 'msg02-alice' },
        }),
      )
      const bob = unwrapOk(
        await access.authenticate({
          kind: 'hostCall',
          ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
          context: { agent: 'msg02-bob' },
        }),
      )

      // Register public outbound transport and wakeup policy (no internals touched).
      let receiptSeq = 0
      const disposeEndpoint = msgReg.register('endpoint', {
        id: 'dsh',
        async deliver(_address, outbound: OutboundDeliveryV1) {
          const now = Date.now()
          return outbound.members.map(member => {
            receiptSeq += 1
            transportCalls.push({
              deliveryId: member.deliveryId,
              recipientId: member.message.to,
              hopCount: member.message.hopCount,
              wake: outbound.wake,
              at: now,
            })
            return {
              deliveryId: member.deliveryId,
              receipt: { kind: 'delivered' as const, externalReceiptId: `ext-${receiptSeq}` },
            }
          })
        },
      })
      const disposePolicy = msgReg.register('wakeupPolicy', {
        id: 'msg02-deterministic-policy',
        maxHops: 2,
        cooldownMs: 5_000,
        batchWindowMs: 500,
        perParticipantBudget: 2,
        budgetWindowMs: 60_000,
        queueWhenRunning: true,
      })

      try {
        // ------------------------------------------------------------------
        // 1. Wakeup cooldown: second wake inside window is deferred, not dropped
        // ------------------------------------------------------------------
        const send1 = unwrapOk(
          await alice.messaging.command('send', {
            requestId: asRequestId('msg02-wake-1'),
            to: bobId,
            scopeId,
            kind: 'direct',
            content: [{ kind: 'text', text: 'wake-1' }],
            delivery: 'wake',
          }),
        )
        await vi.advanceTimersByTimeAsync(100)

        expect(transportCalls).toHaveLength(1)
        expect(transportCalls[0]).toMatchObject({
          deliveryId: send1.deliveryId,
          recipientId: bobId,
          wake: true,
        })
        const wake1At = transportCalls[0]!.at
        const del1 = unwrapOk(await alice.messaging.query('delivery', { deliveryId: send1.deliveryId }))
        expect(del1.state).toBe('delivered')
        expect(del1.lastError).toBeUndefined()

        // Send a second wake 1_000ms later (well inside cooldownMs = 5_000).
        await vi.advanceTimersByTimeAsync(1_000)
        const send2 = unwrapOk(
          await alice.messaging.command('send', {
            requestId: asRequestId('msg02-wake-2-cooldown'),
            to: bobId,
            scopeId,
            kind: 'direct',
            content: [{ kind: 'text', text: 'wake-2-cooldown' }],
            delivery: 'wake',
          }),
        )
        await vi.advanceTimersByTimeAsync(1_000)

        // Still inside cooldown: MUST be deferred (accepted + future nextAttemptAt), NOT dropped or delivered yet.
        expect(transportCalls).toHaveLength(1)
        const del2Deferred = unwrapOk(await alice.messaging.query('delivery', { deliveryId: send2.deliveryId }))
        expect(del2Deferred.state).toBe('accepted')
        expect(del2Deferred.nextAttemptAt).toBeDefined()
        const scheduledNextAttemptAt = Date.parse(del2Deferred.nextAttemptAt!)
        expect(scheduledNextAttemptAt).toBeGreaterThanOrEqual(wake1At + 5_000)

        // Advance fake clock past cooldownMs -> deferred wake is now delivered with wake: true
        // at or after both `wake1At + cooldownMs` and the scheduled `nextAttemptAt`.
        await vi.advanceTimersByTimeAsync(4_000)
        expect(transportCalls).toHaveLength(2)
        expect(transportCalls[1]).toMatchObject({
          deliveryId: send2.deliveryId,
          recipientId: bobId,
          wake: true,
        })
        const wake2At = transportCalls[1]!.at
        expect(wake2At).toBeGreaterThanOrEqual(wake1At + 5_000)
        expect(wake2At).toBeGreaterThanOrEqual(scheduledNextAttemptAt)
        const cooldownVerified =
          del2Deferred.state === 'accepted' &&
          scheduledNextAttemptAt >= wake1At + 5_000 &&
          wake2At >= wake1At + 5_000 &&
          wake2At >= scheduledNextAttemptAt &&
          transportCalls[1]!.wake === true
        expect(cooldownVerified).toBe(true)
        const del2Delivered = unwrapOk(await alice.messaging.query('delivery', { deliveryId: send2.deliveryId }))
        expect(del2Delivered.state).toBe('delivered')

        const bobInboxAfterCooldown = unwrapOk(await bob.messaging.query('inbox', { scopeId }))
        expect(bobInboxAfterCooldown.items.map(i => i.delivery.id)).toEqual(
          expect.arrayContaining([send1.deliveryId, send2.deliveryId]),
        )

        logs.push('sub-criterion wakeupCooldown: PASS (second wake deferred inside cooldownMs, delivered with wake:true after window)')
        trace.push({
          step: 'wakeupCooldown',
          wake1At,
          deferredNextAttemptAt: del2Deferred.nextAttemptAt,
          wake2At: transportCalls[1]!.at,
        })

        // ------------------------------------------------------------------
        // 2. Wakeup budget: exhaustion stops wakes and surfaces a structured error
        // ------------------------------------------------------------------
        // Advance past cooldown (6_000ms) while remaining inside budgetWindowMs (60_000ms).
        // Bob now has recentWakeCount === 2 === perParticipantBudget.
        await vi.advanceTimersByTimeAsync(6_000)
        const send3 = unwrapOk(
          await alice.messaging.command('send', {
            requestId: asRequestId('msg02-wake-3-over-budget'),
            to: bobId,
            scopeId,
            kind: 'direct',
            content: [{ kind: 'text', text: 'wake-3-over-budget' }],
            delivery: 'wake',
          }),
        )
        await vi.advanceTimersByTimeAsync(200)

        // Transport called with wake: false (wakes stopped), delivered to inbox, structured error surfaced.
        expect(transportCalls).toHaveLength(3)
        expect(transportCalls[2]).toMatchObject({
          deliveryId: send3.deliveryId,
          recipientId: bobId,
          wake: false,
        })
        const del3 = unwrapOk(await alice.messaging.query('delivery', { deliveryId: send3.deliveryId }))
        expect(del3.state).toBe('delivered')
        expect(del3.lastError).toMatchObject({
          code: 'UNAVAILABLE',
          message: 'wakeup budget exhausted',
          detail: {
            reason: 'wakeup-budget-exhausted',
            participantId: bobId,
            scopeId,
            budget: 2,
            recentWakeCount: 2,
            budgetWindowMs: 60_000,
          },
        })
        expect(typeof del3.lastError?.detail?.['retryAfterMs']).toBe('number')

        // Same structured error is visible to the recipient via messaging.query('inbox', ...).
        const bobInboxOverBudget = unwrapOk(await bob.messaging.query('inbox', { scopeId }))
        const inboxEntry3 = bobInboxOverBudget.items.find(i => i.delivery.id === send3.deliveryId)
        expect(inboxEntry3?.delivery.state).toBe('delivered')
        expect(inboxEntry3?.delivery.lastError).toEqual(del3.lastError)

        // Advance fake clock past budgetWindowMs (60_000ms) -> budget resets and wakes resume.
        await vi.advanceTimersByTimeAsync(61_000)
        const send4 = unwrapOk(
          await alice.messaging.command('send', {
            requestId: asRequestId('msg02-wake-4-budget-reset'),
            to: bobId,
            scopeId,
            kind: 'direct',
            content: [{ kind: 'text', text: 'wake-4-budget-reset' }],
            delivery: 'wake',
          }),
        )
        await vi.advanceTimersByTimeAsync(200)
        expect(transportCalls).toHaveLength(4)
        expect(transportCalls[3]).toMatchObject({
          deliveryId: send4.deliveryId,
          recipientId: bobId,
          wake: true,
        })
        const del4 = unwrapOk(await alice.messaging.query('delivery', { deliveryId: send4.deliveryId }))
        expect(del4.state).toBe('delivered')
        expect(del4.lastError).toBeUndefined()

        logs.push('sub-criterion wakeupBudget: PASS (exhaustion stopped wake with wake:false, surfaced structured UNAVAILABLE error on delivery+inbox, recovered after window)')
        trace.push({
          step: 'wakeupBudget',
          overBudgetDeliveryId: send3.deliveryId,
          overBudgetError: del3.lastError,
          recoveredDeliveryId: send4.deliveryId,
        })

        // ------------------------------------------------------------------
        // 3. Hop limit: chain beyond maxHops=2 is dead-lettered with structured reason
        // ------------------------------------------------------------------
        // Advance past cooldown + budget window for a clean hop-chain sequence.
        await vi.advanceTimersByTimeAsync(65_000)

        // Hop 0: Alice -> Bob (independent turn, no trigger -> hopCount 0)
        turnTriggers.clear()
        const hop0 = unwrapOk(
          await alice.messaging.command('send', {
            requestId: asRequestId('msg02-hop-0'),
            to: bobId,
            scopeId,
            kind: 'direct',
            content: [{ kind: 'text', text: 'hop-0' }],
            delivery: 'wake',
          }),
        )
        await vi.advanceTimersByTimeAsync(200)
        const delHop0 = unwrapOk(await alice.messaging.query('delivery', { deliveryId: hop0.deliveryId }))
        expect(delHop0.state).toBe('delivered')
        const hop0Call = transportCalls.find(c => c.deliveryId === hop0.deliveryId)
        expect(hop0Call).toMatchObject({
          deliveryId: hop0.deliveryId,
          recipientId: bobId,
          wake: true,
          hopCount: 0,
        })

        // Hop 1: Bob replies while woken by the observed hop0 delivery (feed observed deliveryId & hopCount).
        turnTriggers.set(bobId, { deliveryId: hop0Call!.deliveryId, hopCount: hop0Call!.hopCount })
        const hop1 = unwrapOk(
          await bob.messaging.command('reply', {
            requestId: asRequestId('msg02-hop-1'),
            replyTo: hop0.messageId,
            content: [{ kind: 'text', text: 'hop-1' }],
            delivery: 'wake',
          }),
        )
        turnTriggers.delete(bobId)
        await vi.advanceTimersByTimeAsync(200)
        const delHop1 = unwrapOk(await bob.messaging.query('delivery', { deliveryId: hop1.deliveryId }))
        expect(delHop1.state).toBe('delivered')
        const hop1Call = transportCalls.find(c => c.deliveryId === hop1.deliveryId)
        expect(hop1Call).toMatchObject({
          deliveryId: hop1.deliveryId,
          recipientId: aliceId,
          wake: true,
          hopCount: 1,
        })

        // Hop 2: Alice replies while woken by the observed hop1 delivery (hopCount 2 >= maxHops 2 -> dead-lettered).
        const callsBeforeHop2 = transportCalls.length
        turnTriggers.set(aliceId, { deliveryId: hop1Call!.deliveryId, hopCount: hop1Call!.hopCount })
        const hop2 = unwrapOk(
          await alice.messaging.command('reply', {
            requestId: asRequestId('msg02-hop-2-exceeds'),
            replyTo: hop1.messageId,
            content: [{ kind: 'text', text: 'hop-2-exceeds' }],
            delivery: 'wake',
          }),
        )
        turnTriggers.delete(aliceId)
        await vi.advanceTimersByTimeAsync(200)

        expect(transportCalls).toHaveLength(callsBeforeHop2)
        const delHop2 = unwrapOk(await alice.messaging.query('delivery', { deliveryId: hop2.deliveryId }))
        expect(delHop2.state).toBe('dead_letter')
        expect(delHop2.lastError).toMatchObject({
          code: 'FORBIDDEN',
          message: 'hop-limit-exceeded:2>=2',
          detail: {
            reason: 'hop-limit-exceeded',
            participantId: bobId,
            scopeId,
            hopCount: 2,
            maxHops: 2,
          },
        })
        const bobInboxFinal = unwrapOk(await bob.messaging.query('inbox', { scopeId }))
        const hop2InboxEntry = bobInboxFinal.items.find(i => i.delivery.id === hop2.deliveryId)
        expect(hop2InboxEntry?.delivery.state).toBe('dead_letter')
        expect(hop2InboxEntry?.delivery.lastError).toEqual(delHop2.lastError)

        const hopLimitVerified =
          hop0Call?.hopCount === 0 &&
          hop1Call?.hopCount === 1 &&
          transportCalls.length === callsBeforeHop2 &&
          delHop2.state === 'dead_letter' &&
          delHop2.lastError?.code === 'FORBIDDEN'
        expect(hopLimitVerified).toBe(true)

        logs.push('sub-criterion hopLimit: PASS (observed hopCount 0 -> 1 -> 2 dead-lettered with structured FORBIDDEN hop-limit-exceeded error)')
        trace.push({
          step: 'hopLimit',
          observedHops: [hop0Call!.hopCount, hop1Call!.hopCount],
          hop2DeliveryId: hop2.deliveryId,
          hop2State: delHop2.state,
          hop2Error: delHop2.lastError,
        })

        // ------------------------------------------------------------------
        // 4. Emit MSG-02 evidence manifest per sub-criterion
        // ------------------------------------------------------------------
        const budgetVerified =
          transportCalls[2]?.wake === false &&
          del3.state === 'delivered' &&
          del3.lastError?.code === 'UNAVAILABLE' &&
          transportCalls[3]?.wake === true &&
          del4.lastError === undefined
        expect(budgetVerified).toBe(true)

        const subCriteria = {
          wakeupCooldown: cooldownVerified ? 'PASS' : 'FAIL',
          hopLimit: hopLimitVerified ? 'PASS' : 'FAIL',
          wakeupBudget: budgetVerified ? 'PASS' : 'FAIL',
        } as const

        const evidence = await emitAndValidateScenarioEvidence({
          requirement: 'R03',
          testId: 'MSG-02',
          status: cooldownVerified && hopLimitVerified && budgetVerified ? 'PASS' : 'FAIL',
          mode: 'deterministic',
          command: MSG02_CMD,
          expected: {
            subCriteria,
            cooldownVerified: true,
            hopLimitVerified: true,
            budgetVerified: true,
            fakeClockNoSleeps: true,
            publicClientsOnly: true,
          },
          actual: {
            subCriteria,
            cooldownVerified,
            hopLimitVerified,
            budgetVerified,
            fakeClockNoSleeps: true,
            publicClientsOnly: true,
            budgetErrorCode: del3.lastError?.code,
            budgetErrorReason: del3.lastError?.detail?.['reason'],
            hopLimitState: delHop2.state,
            hopLimitErrorCode: delHop2.lastError?.code,
            hopLimitErrorReason: delHop2.lastError?.detail?.['reason'],
          },
          sideEffects: {
            disposableTempDir: true,
            transportCallsCount: transportCalls.length,
          },
          logs,
          trace,
          notes: 'MSG-02 deterministic fake-clock scenario verified wakeup cooldown deferral, budget exhaustion structured error + window recovery, and hop-limit dead-lettering through public messaging clients only.',
          evidenceRoot,
          caseSlug: 'msg02-wakeup-controls',
        })
        expect(evidence.manifest.test).toBe('MSG-02')
        expect(evidence.manifest.mode).toBe('deterministic')
        expect(evidence.manifest.status).toBe('PASS')
        const persistedActual = evidence.manifest.actual as Record<string, unknown>
        expect(persistedActual['cooldownVerified']).toBe(true)
        expect(persistedActual['hopLimitVerified']).toBe(true)
        expect(persistedActual['budgetVerified']).toBe(true)
      } finally {
        disposePolicy()
        disposeEndpoint()
      }
    } finally {
      await composed.dispose()
    }
  }, 30_000)
})
