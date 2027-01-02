/**
 * Shared deterministic fake-transport, fake-coordination, and provider-port fixtures for
 * `claude-decision-bridge.test.ts` and `claude-decision-bridge.resilience.test.ts`.
 */
import {
  asRevision,
  conductableError,
  fail,
  ok,
  toIsoTimestamp,
  type IsoTimestamp,
} from '@conductable/api-v1/common'
import {
  asDecisionId,
  type CoordinationCommandsV1,
  type CoordinationQueriesV1,
  type DecisionEventFilterV1,
  type DecisionEventListenerV1,
  type DecisionEventV1,
  type DecisionId,
  type DecisionV1,
} from '@conductable/api-v1/coordination'
import type { ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import type {
  RequestDecisionV1,
  RuntimeEventV1,
  RuntimeProviderV1,
} from '@conductable/api-v1/session'
import type {
  ClaudePermissionOutcome,
  ClaudePermissionPrompt,
  ClaudeRuntimeTransport,
  ClaudeStreamEvent,
  ClaudeTurnHandle,
  ClaudeTurnParams,
} from '../domain/types.js'
import type {
  ClaudeDecisionCoordinationPort,
  ClaudeDecisionSessionPort,
} from './claude-decision-bridge.js'

export const SCOPE_ID = 'scope:team-claude' as ScopeId
export const REQUESTER_ID = 'participant:claude-worker' as ParticipantId
export const APPROVER_ID = 'participant:human-approver' as ParticipantId
export const BASE_TIME = toIsoTimestamp(Date.parse('2027-01-01T12:00:00.000Z'))
export const FUTURE_EXPIRY = toIsoTimestamp(Date.parse('2027-01-01T12:05:00.000Z'))
export const PAST_EXPIRY = toIsoTimestamp(Date.parse('2027-01-01T11:59:00.000Z'))

export interface FakeTurnControl {
  readonly params: ClaudeTurnParams
  readonly promptOutcomes: Array<Promise<ClaudePermissionOutcome>>
  push(event: ClaudeStreamEvent): void
  finish(): void
  askPermission(prompt: {
    readonly toolName: string
    readonly toolUseId: string
    readonly input: Readonly<Record<string, unknown>>
  }): Promise<ClaudePermissionOutcome>
}

export function makeFakeClaudeTransport(): {
  readonly transport: ClaudeRuntimeTransport
  readonly turns: FakeTurnControl[]
} {
  const turns: FakeTurnControl[] = []
  const transport: ClaudeRuntimeTransport = {
    startTurn(params: ClaudeTurnParams): ClaudeTurnHandle {
      const queue: ClaudeStreamEvent[] = [
        { kind: 'init', nativeSessionId: params.sessionId ?? params.resumeNativeId ?? 'fallback-id' },
      ]
      let wake: (() => void) | null = null
      let done = false
      const notify = () => {
        if (wake) {
          const fn = wake
          wake = null
          fn()
        }
      }
      const control: FakeTurnControl = {
        params,
        promptOutcomes: [],
        push(ev) {
          queue.push(ev)
          notify()
        },
        finish() {
          done = true
          notify()
        },
        askPermission(prompt) {
          const fullPrompt: ClaudePermissionPrompt = {
            requestId: prompt.toolUseId,
            toolName: prompt.toolName,
            toolUseId: prompt.toolUseId,
            input: prompt.input,
            signal: new AbortController().signal,
          }
          const p = params.onPermissionRequest(fullPrompt)
          control.promptOutcomes.push(p)
          return p
        },
      }
      turns.push(control)
      const events: AsyncIterable<ClaudeStreamEvent> = {
        async *[Symbol.asyncIterator]() {
          while (true) {
            while (queue.length > 0) {
              const next = queue.shift()
              if (next) yield next
            }
            if (done) return
            await new Promise<void>((r) => {
              wake = r
            })
          }
        },
      }
      return {
        events,
        interrupt: async () => {
          control.push({ kind: 'result', isError: false, stopReason: 'interrupted', terminalReason: 'aborted_streaming' })
          control.finish()
        },
        close: () => {
          done = true
          notify()
        },
      }
    },
    async listHistory() {
      return []
    },
  }
  return { transport, turns }
}

export function makeTestProviderPort(
  provider: RuntimeProviderV1,
  opts: {
    readonly isApproverActive?: () => boolean
    readonly onResolveCall?: () => void
    readonly forceInDoubt?: () => boolean
  } = {},
): ClaudeDecisionSessionPort {
  return {
    subscribe: (listener) => provider.subscribe(listener),
    async resolveRequest(input) {
      opts.onResolveCall?.()
      if (opts.isApproverActive && !opts.isApproverActive()) {
        return fail(conductableError('FORBIDDEN', 'Approver binding revoked'))
      }
      if (opts.forceInDoubt?.()) {
        return ok({
          state: 'in-doubt',
          receipt: {
            requestId: input.requestId,
            status: 'in-doubt',
          },
        })
      }
      let settledResolve!: (ev: Extract<RuntimeEventV1, { kind: 'command.settled' }>) => void
      const settledPromise = new Promise<Extract<RuntimeEventV1, { kind: 'command.settled' }>>((r) => {
        settledResolve = r
      })
      const unsub = provider.subscribe((ev) => {
        if (ev.kind === 'command.settled' && ev.requestId === input.requestId) {
          unsub()
          settledResolve(ev)
        } else if (ev.kind === 'provider.connectivity' && ev.connectivity === 'disconnected') {
          unsub()
          settledResolve({
            kind: 'command.settled',
            providerInstanceId: ev.providerInstanceId,
            sessionRef: input.sessionRef,
            requestId: input.requestId,
            outcome: 'in-doubt',
            generation: ev.generation,
            sequence: ev.sequence,
            occurredAt: ev.occurredAt,
            source: ev.source,
            confidence: ev.confidence,
          })
        }
      })
      const receipt = await provider.execute(input.sessionRef, {
        kind: 'resolveRequest',
        requestId: input.requestId,
        nativeRequestId: input.nativeRequestId,
        actionDigest: input.actionDigest,
        generation: input.generation,
        decision: input.decision,
      })
      if (receipt.status === 'rejected') {
        unsub()
        return fail(receipt.error ?? conductableError('CONFLICT', 'Provider rejected resolveRequest'))
      }
      if (receipt.status === 'in-doubt') {
        unsub()
        return ok({ state: 'in-doubt', receipt })
      }
      const settled = await settledPromise
      if (settled.outcome === 'failed') {
        return fail(settled.error ?? conductableError('CONFLICT', 'Apply settled as failed'))
      }
      return ok({
        state: settled.outcome === 'completed' ? 'completed' : 'in-doubt',
        receipt,
      })
    },
  }
}

export function makeFakeCoordination(now: () => IsoTimestamp = () => BASE_TIME) {
  const decisions = new Map<DecisionId, DecisionV1>()
  const byRequestId = new Map<string, DecisionId>()
  const requestInputs: Array<CoordinationCommandsV1['requestDecision']['input']> = []
  const listeners = new Set<{ filter: DecisionEventFilterV1; listener: DecisionEventListenerV1 }>()
  let seq = 0
  let nextId = 1

  const emit = (event: DecisionEventV1) => {
    for (const sub of listeners) {
      if (sub.filter.kinds && !sub.filter.kinds.includes(event.kind)) continue
      sub.listener(event)
    }
  }

  const port: ClaudeDecisionCoordinationPort = {
    async query(name, input) {
      if (name === 'getDecision') {
        const q = input as CoordinationQueriesV1['getDecision']['input']
        const found = decisions.get(q.decisionId)
        if (!found) return fail(conductableError('NOT_FOUND', 'Decision not found')) as never
        return ok(found) as never
      }
      return fail(conductableError('UNSUPPORTED', `Query ${String(name)} not stubbed`)) as never
    },
    async command(name, input) {
      if (name === 'requestDecision') {
        const req = input as CoordinationCommandsV1['requestDecision']['input']
        requestInputs.push(req)
        const existingId = byRequestId.get(req.requestId)
        if (existingId) {
          const existing = decisions.get(existingId)
          if (existing) {
            if (existing.actionDigest !== req.actionDigest) {
              return fail(conductableError('CONFLICT', 'Conflicting actionDigest for existing requestId')) as never
            }
            return ok({ decision: existing, replayed: true }) as never
          }
        }
        const id = asDecisionId(`dec_claude_${nextId++}`)
        const created: DecisionV1 = {
          id,
          requester: REQUESTER_ID,
          scopeId: req.scopeId,
          target: req.target,
          nativeRequestId: req.nativeRequestId,
          actionDigest: req.actionDigest,
          sessionGeneration: req.sessionGeneration,
          route: [
            {
              stageIndex: 0,
              approverId: APPROVER_ID,
              kind: 'human',
              ...(req.domain ? { domain: req.domain } : {}),
            },
          ],
          currentStage: 0,
          revision: asRevision(1),
          expiresAt: req.expiresAt,
          status: 'pending',
          applyState: 'not-applied',
          ...(req.domain ? { domain: req.domain } : {}),
          createdAt: now(),
          updatedAt: now(),
        }
        decisions.set(id, created)
        byRequestId.set(req.requestId, id)
        emit({
          source: 'coordination:fake',
          sequence: ++seq,
          occurredAt: now(),
          decisionId: id,
          revision: created.revision,
          kind: 'decision.opened',
          decision: created,
        })
        return ok({ decision: created, replayed: false }) as never
      }
      return fail(conductableError('UNSUPPORTED', `Command ${String(name)} not stubbed`)) as never
    },
    subscribeDecisions(filter, listener) {
      const sub = { filter, listener }
      listeners.add(sub)
      return () => {
        listeners.delete(sub)
      }
    },
  }

  const decide = (
    decisionId: DecisionId,
    status: 'approved' | 'denied',
    payload: RequestDecisionV1,
    overrides: Partial<DecisionV1> = {},
  ): DecisionV1 => {
    const cur = decisions.get(decisionId)
    if (!cur) throw new Error(`Unknown decision ${decisionId}`)
    const updated: DecisionV1 = {
      ...cur,
      revision: asRevision((cur.revision as number) + 1),
      status,
      applyState: 'pending',
      decision: payload,
      decidedBy: APPROVER_ID,
      decidedAt: now(),
      updatedAt: now(),
      ...overrides,
    }
    decisions.set(decisionId, updated)
    emit({
      source: 'coordination:fake',
      sequence: ++seq,
      occurredAt: now(),
      decisionId,
      revision: updated.revision,
      kind: 'decision.decided',
      status,
      decidedBy: APPROVER_ID,
    })
    return updated
  }

  return { port, decisions, requestInputs, decide, emit }
}

export async function flushMicrotasks(rounds = 10): Promise<void> {
  await new Promise<void>((r) => setTimeout(r, 10))
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
}
