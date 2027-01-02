/**
 * M2 Integration Candidate Joint Gate A.2 (directive §7, §10, m2, ADR-0007):
 * Approval expiry and parameter binding across composed `@conductable/organization`,
 * `@conductable/session` (`AccessServiceV1` + `SessionRegistryV1`), and contract fake providers.
 *
 * Verifies that `resolveRequest` answers ONLY:
 * 1. the exact request (`nativeRequestId` on the exact `sessionId`),
 * 2. its exact `actionDigest` (mismatch -> `CONFLICT`, request stays open),
 * 3. its exact `generation` (stale generation or post-restart generation -> `EXPIRED`),
 * 4. its authorized requester / approver (unauthorized -> `FORBIDDEN`; ledger isolated per identity),
 * 5. its valid time window (`expiresAt` elapsed -> `EXPIRED`, never dispatched to provider).
 */
import type { BoundClientV1 } from '../../../packages/api-v1/src/access/index.js'
import { asRequestId, toIsoTimestamp } from '../../../packages/api-v1/src/common/index.js'
import type { SessionCommandReceiptV1 } from '../../../packages/api-v1/src/session/index.js'
import { DEFAULT_PERSONAL_SCOPE_ID } from '../../../packages/organization/src/index.js'
import { computeActionDigest } from '../../../packages/provider-dsh/src/domain/action-digest.js'
import { afterEach, describe, expect, it } from 'vitest'
import {
  composeM2Stack,
  createE2eFakeProvider,
  unwrapErr,
  unwrapOk,
  type ComposedM2Stack,
} from '../support/compose.js'

describe('E2E Authz A.2: approval expiry and parameter binding', () => {
  const stacks: ComposedM2Stack[] = []

  afterEach(async () => {
    while (stacks.length > 0) {
      await stacks.pop()!.dispose({ removeDataDir: true })
    }
  })

  it('binds an approval strictly to exact request, actionDigest, generation, authorized requester, and expiry window', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'authz-approval' })
    stacks.push(stack)
    const fakeProvider = createE2eFakeProvider({ id: 'fake:approval-gate', harness: 'codex', clock: stack.clock })
    await stack.registerProvider(fakeProvider.provider)

    const owner = await stack.authenticateOwner()

    // Create two managed sessions to verify cross-session request binding
    const s1 = unwrapOk(
      await owner.session.command('create', {
        providerInstanceId: fakeProvider.providerId,
        requestId: asRequestId('create-s1'),
        initialPrompt: 'Session 1',
      }),
    )
    const s2 = unwrapOk(
      await owner.session.command('create', {
        providerInstanceId: fakeProvider.providerId,
        requestId: asRequestId('create-s2'),
        initialPrompt: 'Session 2',
      }),
    )
    const s1Ref = s1.created!.sessionRef
    const s2Ref = s2.created!.sessionRef

    // Set up an authorized approver (p_approver) and an unauthorized participant (p_unauth)
    unwrapOk(
      await owner.organization.command('commit', {
        requestId: asRequestId('approval-org-setup'),
        changes: [
          { kind: 'createParticipant', id: 'p_approver', participantKind: 'human', name: 'Domain Approver' },
          { kind: 'createParticipant', id: 'p_unauth', participantKind: 'agent', name: 'Unprivileged Agent' },
          {
            kind: 'grantCapability',
            id: 'g_approver_resolve',
            principalId: 'p_approver',
            capability: 'session.resolveRequest',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            resourceRef: s1Ref.id,
          },
          {
            kind: 'grantCapability',
            id: 'g_approver_get',
            principalId: 'p_approver',
            capability: 'session.get',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            resourceRef: s1Ref.id,
          },
        ],
      }),
    )
    unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: asRequestId('bind-approver'),
        participantId: 'p_approver',
        endpointRef: 'dsh:approver-1',
      }),
    )
    unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: asRequestId('bind-unauth'),
        participantId: 'p_unauth',
        endpointRef: 'dsh:unauth-1',
      }),
    )

    const approver: BoundClientV1 = unwrapOk(
      await stack.access.authenticate({
        kind: 'hostCall',
        ingressId: stack.agentTools!.dshIngress.id,
        context: { agent: 'approver-1' },
      }),
    )
    const unauth: BoundClientV1 = unwrapOk(
      await stack.access.authenticate({
        kind: 'hostCall',
        ingressId: stack.agentTools!.dshIngress.id,
        context: { agent: 'unauth-1' },
      }),
    )

    // Derive real action digests via provider-dsh's canonical action-digest mapping for a concrete
    // action with arguments and a one-argument change (directive §7/§10 parameter binding).
    const originalActionPayload = {
      toolName: 'bash',
      arguments: { command: 'ls -la /workspace', cwd: '/workspace' },
    }
    const modifiedActionPayload = {
      toolName: 'bash',
      arguments: { command: 'rm -rf /workspace', cwd: '/workspace' },
    }
    const exactActionDigest = await computeActionDigest('approval', originalActionPayload)
    const modifiedActionDigest = await computeActionDigest('approval', modifiedActionPayload)
    expect(modifiedActionDigest).not.toBe(exactActionDigest)

    // Open a pending approval request on s1 with the derived actionDigest and 30s expiry window
    const req1 = fakeProvider.triggerPendingRequest(s1Ref, {
      nativeRequestId: 'req-shell-rm',
      actionDigest: exactActionDigest,
      summary: 'Run shell command',
      expiresAt: toIsoTimestamp(stack.clock.nowMs() + 30_000),
      detail: originalActionPayload,
    })

    // 1. Unauthorized requester -> FORBIDDEN (never reaches provider)
    const unauthRes = await unauth.session.command('resolveRequest', {
      sessionId: s1Ref.id,
      requestId: asRequestId('resolve-by-unauth'),
      nativeRequestId: req1.nativeRequestId,
      actionDigest: req1.actionDigest,
      generation: req1.generation,
      decision: { action: 'approve' },
    })
    expect(unwrapErr(unauthRes).code).toBe('FORBIDDEN')
    expect(fakeProvider.resolveRequestCalls).toBe(0)

    // 2. Wrong session (exact request belongs to s1, not s2) -> EXPIRED (never reaches provider)
    const wrongSessionRes = await owner.session.command('resolveRequest', {
      sessionId: s2Ref.id,
      requestId: asRequestId('resolve-wrong-session'),
      nativeRequestId: req1.nativeRequestId,
      actionDigest: req1.actionDigest,
      generation: req1.generation,
      decision: { action: 'approve' },
    })
    expect(unwrapErr(wrongSessionRes).code).toBe('EXPIRED')
    expect(fakeProvider.resolveRequestCalls).toBe(0)

    // 3. One-argument parameter change -> derived digest differs -> CONFLICT, request stays open
    const wrongDigestRes = await approver.session.command('resolveRequest', {
      sessionId: s1Ref.id,
      requestId: asRequestId('resolve-wrong-digest'),
      nativeRequestId: req1.nativeRequestId,
      actionDigest: modifiedActionDigest,
      generation: req1.generation,
      decision: { action: 'approve' },
    })
    expect(unwrapErr(wrongDigestRes).code).toBe('CONFLICT')
    expect(fakeProvider.resolveRequestCalls).toBe(0)

    // 4. Stale generation -> EXPIRED, request stays open
    const staleGenRes = await approver.session.command('resolveRequest', {
      sessionId: s1Ref.id,
      requestId: asRequestId('resolve-stale-gen'),
      nativeRequestId: req1.nativeRequestId,
      actionDigest: req1.actionDigest,
      generation: req1.generation + 1,
      decision: { action: 'approve' },
    })
    expect(unwrapErr(staleGenRes).code).toBe('EXPIRED')
    expect(fakeProvider.resolveRequestCalls).toBe(0)

    // 5. Exact match within time window by authorized approver -> ACCEPTED
    stack.clock.advance(29_999)
    const approved: SessionCommandReceiptV1 = unwrapOk(
      await approver.session.command('resolveRequest', {
        sessionId: s1Ref.id,
        requestId: asRequestId('resolve-exact-ok'),
        nativeRequestId: req1.nativeRequestId,
        actionDigest: req1.actionDigest,
        generation: req1.generation,
        decision: { action: 'approve', decisionId: 'dec_001', reason: 'Verified parameters' },
      }),
    )
    expect(['accepted', 'completed']).toContain(approved.state)
    expect(fakeProvider.resolveRequestCalls).toBe(1)

    // 6. Requester ledger isolation & idempotency:
    //    - same approver + same requestId + same payload -> idempotent replay (no second provider call)
    const replayed: SessionCommandReceiptV1 = unwrapOk(
      await approver.session.command('resolveRequest', {
        sessionId: s1Ref.id,
        requestId: asRequestId('resolve-exact-ok'),
        nativeRequestId: req1.nativeRequestId,
        actionDigest: req1.actionDigest,
        generation: req1.generation,
        decision: { action: 'approve', decisionId: 'dec_001', reason: 'Verified parameters' },
      }),
    )
    expect(replayed.replayed).toBe(true)
    expect(fakeProvider.resolveRequestCalls).toBe(1)

    //    - same approver + same requestId + different decision -> CONFLICT
    const conflictDecision = await approver.session.command('resolveRequest', {
      sessionId: s1Ref.id,
      requestId: asRequestId('resolve-exact-ok'),
      nativeRequestId: req1.nativeRequestId,
      actionDigest: req1.actionDigest,
      generation: req1.generation,
      decision: { action: 'deny', decisionId: 'dec_001' },
    })
    expect(unwrapErr(conflictDecision).code).toBe('CONFLICT')

    //    - different caller cannot read approver's commandStatus -> NOT_FOUND
    const crossRead = await owner.session.query('commandStatus', { requestId: asRequestId('resolve-exact-ok') })
    expect(unwrapErr(crossRead).code).toBe('NOT_FOUND')

    // 7. Replay of already-resolved request with a new requestId -> EXPIRED (no second provider call)
    const replayResolved = await approver.session.command('resolveRequest', {
      sessionId: s1Ref.id,
      requestId: asRequestId('resolve-already-closed'),
      nativeRequestId: req1.nativeRequestId,
      actionDigest: req1.actionDigest,
      generation: req1.generation,
      decision: { action: 'approve' },
    })
    expect(unwrapErr(replayResolved).code).toBe('EXPIRED')
    expect(fakeProvider.resolveRequestCalls).toBe(1)
  })

  it('rejects expired approvals at or after expiresAt without dispatching to the provider', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'authz-approval-expiry' })
    stacks.push(stack)
    const fakeProvider = createE2eFakeProvider({ id: 'fake:approval-expiry', harness: 'claude', clock: stack.clock })
    await stack.registerProvider(fakeProvider.provider)

    const owner = await stack.authenticateOwner()
    const created = unwrapOk(
      await owner.session.command('create', {
        providerInstanceId: fakeProvider.providerId,
        requestId: asRequestId('create-exp-sess'),
        initialPrompt: 'Expiry test',
      }),
    )
    const ref = created.created!.sessionRef

    const req = fakeProvider.triggerPendingRequest(ref, {
      nativeRequestId: 'req-expiring',
      actionDigest: 'sha256:expiring-action',
      expiresAt: toIsoTimestamp(stack.clock.nowMs() + 10_000),
    })

    // Advance clock exactly to expiresAt -> EXPIRED, never reaches provider
    stack.clock.advance(10_000)
    const expiredRes = await owner.session.command('resolveRequest', {
      sessionId: ref.id,
      requestId: asRequestId('resolve-at-expiry'),
      nativeRequestId: req.nativeRequestId,
      actionDigest: req.actionDigest,
      generation: req.generation,
      decision: { action: 'approve' },
    })
    expect(unwrapErr(expiredRes).code).toBe('EXPIRED')
    expect(fakeProvider.resolveRequestCalls).toBe(0)
  })

  it('expires pre-restart volatile approvals when the provider re-registers with a new generation', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'authz-approval-gen' })
    stacks.push(stack)
    const fakeProvider = createE2eFakeProvider({ id: 'fake:approval-gen', harness: 'codex', clock: stack.clock })
    const disposeFirst = await stack.registerProvider(fakeProvider.provider)

    const owner = await stack.authenticateOwner()
    const created = unwrapOk(
      await owner.session.command('create', {
        providerInstanceId: fakeProvider.providerId,
        requestId: asRequestId('create-gen-sess'),
        initialPrompt: 'Generation test',
      }),
    )
    const ref = created.created!.sessionRef

    const preRestartReq = fakeProvider.triggerPendingRequest(ref, {
      nativeRequestId: 'req-pre-restart',
      actionDigest: 'sha256:pre-restart-digest',
    })

    // Simulate provider restart: dispose old registration, bump generation, re-register
    disposeFirst()
    fakeProvider.bumpGeneration()
    await stack.registerProvider(fakeProvider.provider)

    // Attempt to replay the pre-restart approval -> EXPIRED
    const postRestartRes = await owner.session.command('resolveRequest', {
      sessionId: ref.id,
      requestId: asRequestId('resolve-post-restart'),
      nativeRequestId: preRestartReq.nativeRequestId,
      actionDigest: preRestartReq.actionDigest,
      generation: preRestartReq.generation,
      decision: { action: 'approve' },
    })
    expect(unwrapErr(postRestartRes).code).toBe('EXPIRED')
    expect(fakeProvider.resolveRequestCalls).toBe(0)
  })
})
