/**
 * L3 real-model Codex probe for ADR-0011 Decisions (`DEC-01..03`):
 * native Codex MCP approval -> `CodexDecisionBridge` -> `requestDecision` -> serial escalation
 * preserving original `DecisionId` -> `respondDecision` (approved) -> idempotent revision-fenced
 * apply back to the pending real Codex turn -> MCP tool executes and turn completes.
 *
 * Uses only dedicated `CONDUCTABLE_TEST_CODEX_HOME` (never `~/.codex` or ambient credentials).
 * Reports `NOT_VERIFIED` cleanly into `artifacts/evidence/PROV-02/<timestamp>-l3-codex-decisions/`
 * when credentials are absent.
 */
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  asRequestId,
  asRevision,
  conductableError,
  fail,
  nowIsoTimestamp,
  ok,
} from '../../../packages/api-v1/src/common/index.js'
import {
  asDecisionId,
  type CoordinationCommandsV1,
  type CoordinationQueriesV1,
  type DecisionEventFilterV1,
  type DecisionEventListenerV1,
  type DecisionEventV1,
  type DecisionId,
  type DecisionV1,
} from '../../../packages/api-v1/src/coordination/index.js'
import type { BindingId, ParticipantId, ScopeId } from '../../../packages/api-v1/src/organization/index.js'
import {
  asProviderInstanceId,
  createResolvedToolAttachment,
  type CapabilityProfileRef,
  type RequestDecisionV1,
  type RuntimeEventV1,
  type ToolsetRef,
} from '../../../packages/api-v1/src/session/index.js'
import {
  createCodexDecisionBridge,
  deriveStableExpiresAt,
  type CodexDecisionCoordinationPort,
  type CodexDecisionSessionPort,
} from '../../../packages/provider-codex/src/index.js'
import { P0AProbeBroker } from './p0-a-broker.js'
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
const MCP_BRIDGE_PATH = resolve(import.meta.dirname, 'p0-a-mcp-bridge.mjs')
const WORK_DIR = resolve(REPO_ROOT, 'artifacts/tmp/l3-codex-decisions')
const LOG_DIR = resolve(WORK_DIR, 'logs')
const CASE_ID = 'l3-codex-decisions'
const PROBE_FILE = 'tests/probes/codex/l3-codex-decisions.test.ts'

const SCOPE_ID = 'scope:w2-codex-decisions' as ScopeId
const REQUESTER_ID = 'participant:codex-worker' as ParticipantId
const CONDUCTOR_ID = 'participant:conductor-l1' as ParticipantId
const HUMAN_ID = 'participant:human-approver' as ParticipantId

function createInMemoryDecisionHarness() {
  const decisions = new Map<DecisionId, DecisionV1>()
  const byRequestId = new Map<string, DecisionId>()
  const listeners = new Set<{ filter: DecisionEventFilterV1; listener: DecisionEventListenerV1 }>()
  let seq = 0
  let nextId = 1

  const emit = (ev: DecisionEventV1) => {
    for (const sub of listeners) {
      if (sub.filter.kinds && !sub.filter.kinds.includes(ev.kind)) continue
      sub.listener(ev)
    }
  }

  const port: CodexDecisionCoordinationPort = {
    async query(name, input) {
      if (name === 'getDecision') {
        const q = input as CoordinationQueriesV1['getDecision']['input']
        const found = decisions.get(q.decisionId)
        if (!found) return fail(conductableError('NOT_FOUND', 'Decision not found')) as never
        return ok(found) as never
      }
      return fail(conductableError('UNSUPPORTED', `Query ${String(name)} unsupported`)) as never
    },
    async command(name, input) {
      if (name === 'requestDecision') {
        const req = input as CoordinationCommandsV1['requestDecision']['input']
        const existingId = byRequestId.get(req.requestId)
        if (existingId) {
          const existing = decisions.get(existingId)
          if (existing) return ok({ decision: existing, replayed: true }) as never
        }
        const now = nowIsoTimestamp()
        const id = asDecisionId(`w2-codex-dec-${nextId++}`)
        const created: DecisionV1 = {
          id,
          requester: REQUESTER_ID,
          scopeId: req.scopeId,
          target: req.target,
          nativeRequestId: req.nativeRequestId,
          actionDigest: req.actionDigest,
          sessionGeneration: req.sessionGeneration,
          route: [
            { stageIndex: 0, approverId: CONDUCTOR_ID, kind: 'conductor', ...(req.domain ? { domain: req.domain } : {}) },
            { stageIndex: 1, approverId: HUMAN_ID, kind: 'human', ...(req.domain ? { domain: req.domain } : {}) },
          ],
          currentStage: 0,
          revision: asRevision(1),
          expiresAt: req.expiresAt,
          status: 'pending',
          applyState: 'not-applied',
          ...(req.domain ? { domain: req.domain } : {}),
          createdAt: now,
          updatedAt: now,
        }
        decisions.set(id, created)
        byRequestId.set(req.requestId, id)
        emit({
          source: 'coordination:l3-probe',
          sequence: ++seq,
          occurredAt: now,
          decisionId: id,
          revision: created.revision,
          kind: 'decision.opened',
          decision: created,
        })
        return ok({ decision: created, replayed: false }) as never
      }
      return fail(conductableError('UNSUPPORTED', `Command ${String(name)} unsupported`)) as never
    },
    subscribeDecisions(filter, listener) {
      const sub = { filter, listener }
      listeners.add(sub)
      return () => {
        listeners.delete(sub)
      }
    },
  }

  function escalate(decisionId: DecisionId, reason: string): DecisionV1 {
    const cur = decisions.get(decisionId)
    if (!cur) throw new L3ProbeError('MISSING_DECISION', `Missing decision ${decisionId}`)
    const now = nowIsoTimestamp()
    const next: DecisionV1 = {
      ...cur,
      currentStage: cur.currentStage + 1,
      revision: asRevision(cur.revision + 1),
      updatedAt: now,
    }
    decisions.set(decisionId, next)
    emit({
      source: 'coordination:l3-probe',
      sequence: ++seq,
      occurredAt: now,
      decisionId,
      revision: next.revision,
      kind: 'decision.escalated',
      fromStage: cur.currentStage,
      toStage: next.currentStage,
      reason,
    })
    return next
  }

  function respond(decisionId: DecisionId, payload: RequestDecisionV1): DecisionV1 {
    const cur = decisions.get(decisionId)
    if (!cur) throw new L3ProbeError('MISSING_DECISION', `Missing decision ${decisionId}`)
    const now = nowIsoTimestamp()
    const status = payload.action === 'deny' ? 'denied' : 'approved'
    const next: DecisionV1 = {
      ...cur,
      revision: asRevision(cur.revision + 1),
      status,
      applyState: 'pending',
      decision: payload,
      decidedBy: HUMAN_ID,
      decidedAt: now,
      updatedAt: now,
    }
    decisions.set(decisionId, next)
    emit({
      source: 'coordination:l3-probe',
      sequence: ++seq,
      occurredAt: now,
      decisionId,
      revision: next.revision,
      kind: 'decision.decided',
      status,
      decidedBy: HUMAN_ID,
    })
    return next
  }

  return { port, decisions, escalate, respond }
}

async function waitForDecision(
  decisions: ReadonlyMap<DecisionId, DecisionV1>,
  timeoutMs = 60_000,
): Promise<DecisionV1> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const first = decisions.values().next().value
    if (first) return first
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new L3ProbeError('DECISION_TIMEOUT', 'Timed out waiting for Codex native approval to open DecisionV1')
}

describe('L3(codex): ADR-0011 Decision flow over real Codex App Server', () => {
  it('maps real Codex native approval -> DecisionV1 -> escalate (same DecisionId) -> respond -> revision-fenced apply -> turn completes', async (ctx) => {
    const preflight = checkL3CodexPreflight()
    const command = formatProbeCommand(PROBE_FILE, preflight.testCodexHome)
    const expected = {
      codexVersion: PINNED_CODEX_VERSION,
      decisionOpenedFromNativeApproval: true,
      escalatedPreservingDecisionId: true,
      inDoubtNotAutoApproved: true,
      sideEffectsBeforeApproval: 0,
      replayIdempotent: true,
      approvedDeliveries: 1,
      turnOutcome: 'completed',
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

    const broker = new P0AProbeBroker()
    const brokerUrl = await broker.start()
    const binding = broker.issueBinding('w2-codex-decision-sender', 1)

    const providerId = asProviderInstanceId('codex:l3-decisions')
    const { provider, rawTraces } = createIsolatedCodexProvider({
      instanceId: 'codex:l3-decisions',
      codexVersion: preflight.versions.codex ?? PINNED_CODEX_VERSION,
      testCodexHome: preflight.testCodexHome,
      workDir: WORK_DIR,
      logDir: LOG_DIR,
    })

    const probeSessionPort: CodexDecisionSessionPort = {
      subscribe: (listener) => provider.subscribe(listener),
      async resolveRequest(input) {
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

    const coord = createInMemoryDecisionHarness()
    const bridge = createCodexDecisionBridge({
      providerInstanceId: providerId,
      coordination: coord.port,
      session: probeSessionPort,
      resolveApproverApplyPort: () => ok(probeSessionPort),
      scopeId: SCOPE_ID,
      defaultExpiresAt: (pending) => deriveStableExpiresAt(pending, 300_000),
    })

    const actual: Record<string, unknown> = { codexVersion: preflight.versions.codex }
    let status: 'PASS' | 'FAIL' = 'FAIL'

    try {
      await provider.connect()

      const attachment = createResolvedToolAttachment(
        {
          bindingId: 'w2-dec-bind-1' as BindingId,
          participantId: 'w2-codex-decision-sender' as ParticipantId,
          toolsetRef: 'conductable-core' as ToolsetRef,
          capabilityProfileRef: 'default' as CapabilityProfileRef,
          epoch: 1,
        },
        {
          kind: 'mcp-stdio',
          serverName: 'conductable',
          command: process.execPath,
          args: [MCP_BRIDGE_PATH],
          env: {
            CONDUCTABLE_BROKER_URL: brokerUrl,
            CONDUCTABLE_BINDING_TOKEN: binding.token,
          },
        },
      )

      const created = await provider.create(
        {
          requestId: asRequestId('l3-dec-create-1'),
          workspace: { rootPath: WORK_DIR },
          title: 'conductable l3 codex decisions probe',
        },
        { toolAttachment: attachment },
      )
      expect(created.status).toBe('accepted')
      const ref = created.data?.sessionRef
      if (!ref) throw new L3ProbeError('MISSING_REF', 'Expected sessionRef from create()')

      const turnDone = waitForEvent(provider, 'turn.completed', (e) => e.sessionRef.id === ref.id, 90_000)
      const sendReceipt = await provider.execute(ref, {
        kind: 'send',
        requestId: asRequestId('l3-dec-send-1'),
        content:
          'Call the MCP tool conductable_send_message with to="w2-decision-peer" and body="W2-DECISION-APPROVE". After calling it, reply with DONE.',
      })
      expect(sendReceipt.status).toBe('accepted')

      const opened = await waitForDecision(coord.decisions)
      actual['decisionOpenedFromNativeApproval'] = opened.status === 'pending' && opened.domain === 'conductable_send_message'
      expect(opened.status).toBe('pending')
      expect(opened.domain).toBe('conductable_send_message')

      // Serial escalation preserves the original DecisionId.
      const escalated = coord.escalate(opened.id, 'escalate to human approver')
      actual['escalatedPreservingDecisionId'] = escalated.id === opened.id && escalated.currentStage === 1
      expect(escalated.id).toBe(opened.id)
      expect(escalated.currentStage).toBe(1)

      // In-doubt decision must never auto-approve.
      const inDoubtSkip = await bridge.applyDecision({
        ...escalated,
        status: 'approved',
        applyState: 'in-doubt',
        decision: { action: 'approve', decisionId: opened.id },
      })
      actual['inDoubtNotAutoApproved'] = inDoubtSkip.ok && inDoubtSkip.value.kind === 'skipped'
      expect(inDoubtSkip.ok && inDoubtSkip.value.kind).toBe('skipped')

      const beforeCount = broker.getInbox('w2-decision-peer').length
      actual['sideEffectsBeforeApproval'] = beforeCount
      expect(beforeCount).toBe(0)

      // Approve at current revision -> bridge applies back to pending real Codex turn.
      const approved = coord.respond(opened.id, { action: 'approve', decisionId: opened.id })
      const completed = await turnDone
      actual['turnOutcome'] = completed.outcome
      expect(completed.outcome).toBe('completed')

      // Replaying the same (decisionId, revision) is idempotent.
      const replay = await bridge.applyDecision(approved)
      actual['replayIdempotent'] = replay.ok && replay.value.kind === 'replayed'
      expect(replay.ok && replay.value.kind).toBe('replayed')

      const deliveries = broker.getInbox('w2-decision-peer')
      actual['approvedDeliveries'] = deliveries.length
      expect(deliveries).toHaveLength(1)
      expect(deliveries[0]?.body).toBe('W2-DECISION-APPROVE')
      status = 'PASS'
    } finally {
      bridge.dispose()
      await provider.dispose()
      await broker.close()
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
        redactionCtx: { secrets: [{ value: binding.token, label: 'BINDING_TOKEN' }] },
        notes:
          status === 'PASS'
            ? 'Real Codex App Server + real model upstream with in-memory escalation/respond coordination harness (open -> escalate -> respond -> correlated command.settled apply).'
            : 'Real Codex L3 ADR-0011 decision probe failed; inspect redacted trace.',
      })
    }
  }, 180_000)
})
