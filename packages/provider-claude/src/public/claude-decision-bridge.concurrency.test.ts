/**
 * Concurrency & fencing tests for `createClaudeDecisionBridge` (ADR-0011 §4):
 * revision watermark races across held approver resolution, conflicting/rejected/throwing
 * intake rollback preservation, and disconnect/resync epoch fencing during both `getDecision`
 * queries and `resolveApproverApplyPort` lookups on fresh bridges.
 */
import { describe, expect, it } from 'vitest'
import {
  asRequestId,
  asRevision,
  conductableError,
  fail,
  ok,
  type ResultV1,
} from '@conductable/api-v1/common'
import {
  asDecisionId,
  type DecisionEventFilterV1,
  type DecisionEventListenerV1,
  type DecisionV1,
} from '@conductable/api-v1/coordination'
import {
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
  type RuntimeEventV1,
} from '@conductable/api-v1/session'
import { computeActionDigest } from '../domain/types.js'
import {
  createClaudeDecisionBridge,
  type ClaudeApproverApplyPort,
  type ClaudeDecisionCoordinationPort,
  type ClaudeDecisionSessionPort,
} from './claude-decision-bridge.js'
import {
  APPROVER_ID,
  BASE_TIME,
  FUTURE_EXPIRY,
  REQUESTER_ID,
  SCOPE_ID,
  flushMicrotasks,
  makeFakeClaudeTransport,
  makeFakeCoordination,
  makeTestProviderPort,
} from './claude-decision-bridge.test-helpers.js'
import { ClaudeRuntimeProvider } from './claude-provider.js'

describe('createClaudeDecisionBridge concurrency & epoch fencing (ADR-0011 §4)', () => {
  it('fences older revision while newer revision awaits resolveApproverApplyPort (both resolution orders)', async () => {
    for (const order of ['hold-rev3', 'hold-rev2'] as const) {
      const { transport, turns } = makeFakeClaudeTransport()
      const provider = new ClaudeRuntimeProvider(transport, {
        providerInstanceId: asProviderInstanceId('claude:test'),
      })
      let resolveCalls = 0
      const providerPort = makeTestProviderPort(provider, { onResolveCall: () => { resolveCalls += 1 } })
      const coord = makeFakeCoordination()
      let releaseHeld!: () => void
      const held = new Promise<void>((r) => {
        releaseHeld = r
      })

      const bridge = createClaudeDecisionBridge({
        providerInstanceId: provider.describe().id,
        coordination: coord.port,
        session: providerPort,
        resolveApproverApplyPort: async (decision) => {
          if ((order === 'hold-rev3' && decision.revision === 3) || (order === 'hold-rev2' && decision.revision === 2)) {
            await held
          }
          return ok(providerPort)
        },
        scopeId: SCOPE_ID,
        defaultExpiresAt: () => FUTURE_EXPIRY,
        now: () => BASE_TIME,
      })

      await provider.create({
        requestId: asRequestId(`create-${order}`),
        workspace: { rootPath: `/tmp/claude-bridge-${order}` },
        initialPrompt: 'Write file',
      })
      const turn = turns[0]!
      const outcomePromise = turn.askPermission({
        toolName: 'Write',
        toolUseId: `toolu_${order}`,
        input: { file_path: `${order}.txt`, content: 'x' },
      })
      await flushMicrotasks()
      const opened = [...coord.decisions.values()][0]!

      const rev2Decision: DecisionV1 = {
        ...opened,
        status: 'approved',
        decision: { action: 'approve' },
        decidedBy: APPROVER_ID,
        decidedAt: BASE_TIME,
        applyState: 'pending',
        revision: asRevision(2),
      }
      const rev3Decision: DecisionV1 = {
        ...opened,
        status: 'denied',
        decision: { action: 'deny', reason: 'rev3 denied' },
        decidedBy: APPROVER_ID,
        decidedAt: BASE_TIME,
        applyState: 'pending',
        revision: asRevision(3),
      }

      if (order === 'hold-rev3') {
        const rev3Promise = bridge.applyDecision(rev3Decision)
        await flushMicrotasks()
        const rev2Result = await bridge.applyDecision(rev2Decision)
        expect(rev2Result.ok).toBe(false)
        if (!rev2Result.ok) expect(rev2Result.error.code).toBe('CONFLICT')
        releaseHeld()
        expect((await rev3Promise).ok).toBe(true)
      } else {
        const rev2Promise = bridge.applyDecision(rev2Decision)
        await flushMicrotasks()
        expect((await bridge.applyDecision(rev3Decision)).ok).toBe(true)
        releaseHeld()
        const rev2Result = await rev2Promise
        expect(rev2Result.ok).toBe(false)
        if (!rev2Result.ok) expect(rev2Result.error.code).toBe('CONFLICT')
      }

      expect(await outcomePromise).toEqual({ kind: 'deny', message: 'rev3 denied' })
      expect(resolveCalls).toBe(1)

      turn.finish()
      bridge.dispose()
      provider.dispose()
    }
  })

  it('preserves live binding on conflicting intake, older-generation intake, failed Result, and thrown rejection', async () => {
    for (const failureMode of ['failed-result', 'rejected-throw'] as const) {
      const { transport, turns } = makeFakeClaudeTransport()
      const provider = new ClaudeRuntimeProvider(transport, {
        providerInstanceId: asProviderInstanceId('claude:test'),
      })
      let resolveCalls = 0
      const providerPort = makeTestProviderPort(provider, { onResolveCall: () => { resolveCalls += 1 } })
      const baseCoord = makeFakeCoordination()
      let failNextCommand = false
      const coordPort: ClaudeDecisionCoordinationPort = {
        query: (name, input) => baseCoord.port.query(name, input),
        subscribeDecisions: (filter, listener) => baseCoord.port.subscribeDecisions(filter, listener),
        async command(name, input) {
          if (failNextCommand) {
            failNextCommand = false
            if (failureMode === 'rejected-throw') throw new Error('simulated coordination transport throw')
            return fail(conductableError('UNAVAILABLE', 'simulated coordination failure')) as never
          }
          return baseCoord.port.command(name, input)
        },
      }

      const bridge = createClaudeDecisionBridge({
        providerInstanceId: provider.describe().id,
        coordination: coordPort,
        session: providerPort,
        resolveApproverApplyPort: () => ok(providerPort),
        scopeId: SCOPE_ID,
        defaultExpiresAt: () => FUTURE_EXPIRY,
        now: () => BASE_TIME,
      })

      const created = await provider.create({
        requestId: asRequestId(`create-guard-${failureMode}`),
        workspace: { rootPath: `/tmp/claude-bridge-guard-${failureMode}` },
        initialPrompt: 'Write file',
      })
      const turn = turns[0]!
      const outcomePromise = turn.askPermission({
        toolName: 'Write',
        toolUseId: `toolu_guard_${failureMode}`,
        input: { file_path: 'guard.txt', content: 'original' },
      })
      await flushMicrotasks()
      const opened = [...baseCoord.decisions.values()][0]!

      // Same generation + different digest -> rejected before mutating binding.
      const conflictingIntake = await bridge.requestDecisionForPending({
        nativeRequestId: opened.nativeRequestId,
        sessionRef: created.data!.sessionRef,
        kind: 'approval',
        status: 'pending',
        summary: 'Tampered duplicate intake',
        actionDigest: await computeActionDigest('Write', { file_path: 'guard.txt', content: 'TAMPERED' }),
        createdAt: BASE_TIME,
        generation: 1,
      })
      expect(conflictingIntake.ok).toBe(false)
      if (!conflictingIntake.ok) expect(conflictingIntake.error.code).toBe('CONFLICT')

      // Older generation -> rejected before mutating binding.
      const olderGenIntake = await bridge.requestDecisionForPending({
        nativeRequestId: opened.nativeRequestId,
        sessionRef: created.data!.sessionRef,
        kind: 'approval',
        status: 'pending',
        summary: 'Older generation intake',
        actionDigest: opened.actionDigest,
        createdAt: BASE_TIME,
        generation: 0,
      })
      expect(olderGenIntake.ok).toBe(false)
      if (!olderGenIntake.ok) expect(olderGenIntake.error.code).toBe('CONFLICT')

      // Generation 2 intake fails (either rejected Promise or failed Result) -> rolls back to generation 1 binding.
      failNextCommand = true
      const gen2Promise = bridge.requestDecisionForPending({
        nativeRequestId: opened.nativeRequestId,
        sessionRef: created.data!.sessionRef,
        kind: 'approval',
        status: 'pending',
        summary: 'Failing gen2 intake',
        actionDigest: await computeActionDigest('Write', { file_path: 'guard.txt', content: 'gen2' }),
        createdAt: BASE_TIME,
        generation: 2,
      })
      if (failureMode === 'rejected-throw') {
        await expect(gen2Promise).rejects.toThrow('simulated coordination transport throw')
      } else {
        const failed = await gen2Promise
        expect(failed.ok).toBe(false)
      }

      // Original generation 1 approval still succeeds with 1 resolveRequest call.
      const applyRes = await bridge.applyDecision({
        ...opened,
        status: 'approved',
        decision: { action: 'approve' },
        decidedBy: APPROVER_ID,
        decidedAt: BASE_TIME,
        applyState: 'pending',
        revision: asRevision(2),
      })
      expect(applyRes.ok).toBe(true)
      expect(await outcomePromise).toEqual({ kind: 'allow' })
      expect(resolveCalls).toBe(1)

      turn.finish()
      bridge.dispose()
      provider.dispose()
    }
  })

  it('fences held applies and held subscription getDecision queries on resyncRequired and disconnect', async () => {
    for (const fenceEventKind of ['resync', 'disconnect'] as const) {
      for (const holdPhase of ['resolve-approver', 'subscription-query'] as const) {
        let sessionListener: ((ev: RuntimeEventV1) => void) | null = null
        let decisionListener: DecisionEventListenerV1 | null = null
        let resolveCalls = 0
        const providerId = asProviderInstanceId('claude:fresh')
        const sessionRef = makeSessionRef(providerId, asNativeSessionId(`sess-${fenceEventKind}-${holdPhase}`))
        const fakeSession: ClaudeDecisionSessionPort = {
          subscribe(listener) {
            sessionListener = listener
            return () => {
              sessionListener = null
            }
          },
          async resolveRequest() {
            resolveCalls += 1
            return fail(conductableError('UNAVAILABLE', 'must not be called after provider fence'))
          },
        }

        const externalDecision: DecisionV1 = {
          id: asDecisionId(`dec_ext_${fenceEventKind}_${holdPhase}`),
          requester: REQUESTER_ID,
          scopeId: SCOPE_ID,
          target: sessionRef,
          nativeRequestId: `toolu_ext_${fenceEventKind}_${holdPhase}`,
          actionDigest: await computeActionDigest('Write', { file_path: 'ext.txt' }),
          sessionGeneration: 1,
          route: [{ stageIndex: 0, approverId: APPROVER_ID, kind: 'human' }],
          currentStage: 0,
          revision: asRevision(2),
          expiresAt: FUTURE_EXPIRY,
          status: 'approved',
          applyState: 'pending',
          decision: { action: 'approve' },
          decidedBy: APPROVER_ID,
          decidedAt: BASE_TIME,
          createdAt: BASE_TIME,
          updatedAt: BASE_TIME,
        }

        let releaseQuery!: () => void
        const heldQuery = new Promise<void>((r) => {
          releaseQuery = r
        })
        let releaseApprover!: (res: ResultV1<ClaudeApproverApplyPort>) => void
        const heldApprover = new Promise<ResultV1<ClaudeApproverApplyPort>>((r) => {
          releaseApprover = r
        })

        const fakeCoord: ClaudeDecisionCoordinationPort = {
          async query(name) {
            if (name === 'getDecision') {
              if (holdPhase === 'subscription-query') await heldQuery
              return ok(externalDecision) as never
            }
            return fail(conductableError('UNSUPPORTED', 'not stubbed')) as never
          },
          async command() {
            return fail(conductableError('UNSUPPORTED', 'not stubbed')) as never
          },
          subscribeDecisions(_filter: DecisionEventFilterV1, listener: DecisionEventListenerV1) {
            decisionListener = listener
            return () => {
              decisionListener = null
            }
          },
        }

        const bridge = createClaudeDecisionBridge({
          providerInstanceId: providerId,
          coordination: fakeCoord,
          session: fakeSession,
          resolveApproverApplyPort: () => (holdPhase === 'resolve-approver' ? heldApprover : ok(fakeSession)),
          scopeId: SCOPE_ID,
          defaultExpiresAt: () => FUTURE_EXPIRY,
          now: () => BASE_TIME,
        })

        let directApplyPromise: Promise<ResultV1<unknown>> | null = null
        if (holdPhase === 'resolve-approver') {
          directApplyPromise = bridge.applyDecision(externalDecision)
        } else {
          decisionListener!({
            source: 'coordination:fake',
            sequence: 1,
            occurredAt: BASE_TIME,
            decisionId: externalDecision.id,
            revision: externalDecision.revision,
            kind: 'decision.decided',
            status: 'approved',
            decidedBy: APPROVER_ID,
          })
        }
        await flushMicrotasks()

        if (fenceEventKind === 'resync') {
          sessionListener!({
            kind: 'provider.resyncRequired',
            providerInstanceId: providerId,
            reason: 'process crashed',
            generation: 2,
            sequence: 1,
            occurredAt: BASE_TIME,
            source: 'hook',
            confidence: 'authoritative',
          })
        } else {
          sessionListener!({
            kind: 'provider.connectivity',
            providerInstanceId: providerId,
            connectivity: 'disconnected',
            generation: 2,
            sequence: 1,
            occurredAt: BASE_TIME,
            source: 'hook',
            confidence: 'authoritative',
          })
        }

        if (holdPhase === 'resolve-approver') {
          releaseApprover(ok(fakeSession))
          const res = await directApplyPromise!
          expect(res.ok).toBe(true)
        } else {
          releaseQuery()
          await flushMicrotasks(20)
        }

        expect(resolveCalls).toBe(0)
        bridge.dispose()
      }
    }
  })
})
