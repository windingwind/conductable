/**
 * Wave-2 scenario driver E04 (`R05`, `R06`, `R08`; spec pp.25, 28–30, 36–37; ADR-0008, ADR-0013):
 * Exercises two distinct human decision makers routed by domain over real `@conductable/channel-telegram`
 * and `@conductable/channel-discord` runtimes (with fake platform API clients) against native
 * approval requests from three independent providers (`dsh:e04`, `codex:e04`, `claude:e04`).
 *
 * Proves: plain-text containment ("approve" text cannot resolve a native request), domain-scoped
 * authorization across two humans (`p_human_sec` on Telegram, `p_human_ops` on Discord), digest
 * binding, duplicate-resolution rejection, unbound group-impersonation refusal, per-endpoint
 * revocation cutoff, and zero secret leakage. Emits an honest `NOT_VERIFIED` manifest for full
 * R1 `E04` until `@conductable/coordination` (R05 durable decisions) and `@conductable/conductor`
 * (nested DSH conductors) land on `integration/w2`.
 */
import { randomBytes } from 'node:crypto'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { BoundClientV1 } from '../../../packages/api-v1/src/access/index.js'
import { asRequestId, conductableError, fail, ok } from '../../../packages/api-v1/src/common/index.js'
import type { SessionRef } from '../../../packages/api-v1/src/session/index.js'
import {
  FakeDiscordApiClient,
  createDiscordChannelRuntime,
  type DiscordChannelRuntime,
} from '../../../packages/channel-discord/src/index.js'
import {
  FakeTelegramApiClient,
  createTelegramChannelRuntime,
  type TelegramChannelRuntime,
} from '../../../packages/channel-telegram/src/index.js'
import { DEFAULT_PERSONAL_SCOPE_ID } from '../../../packages/organization/src/index.js'
import {
  assertNoSecretLeak,
  composeM2Stack,
  createE2eFakeProvider,
  makeE2eTempDir,
  unwrapOk,
} from '../support/compose.js'
import { emitAndValidateScenarioEvidence } from './scenario-evidence.js'

const E04_COMMAND = 'corepack pnpm@11.28.5 exec vitest run tests/e2e/scenarios/e04-channels-approvals.test.ts'

interface RoutedApproval {
  readonly decisionId: string
  readonly scopeId: string
  readonly sessionRef: SessionRef
  readonly nativeRequestId: string
  readonly actionDigest: string
  readonly generation: number
  resolved: boolean
}

describe('Wave-2 scenario E04 (fake tier): two-human Telegram/Discord domain-routed native approvals', () => {
  it('routes native approvals to two domain-scoped humans over Telegram and Discord while blocking plain-text, impersonation, tampered digest, and revoked endpoints', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'l8-w2-e04' })
    const evidenceRoot = makeE2eTempDir('l8-w2-e04-evidence')
    const trace: Record<string, unknown>[] = []
    const logs: string[] = []
    let tgRuntime: TelegramChannelRuntime | undefined
    let dcRuntime: DiscordChannelRuntime | undefined

    const tgToken = `tg-canary-e04-${randomBytes(8).toString('hex')}`
    const dcToken = `dc-canary-e04-${randomBytes(8).toString('hex')}`
    const secrets = [stack.ownerSecret(), tgToken, dcToken]

    const dsh = createE2eFakeProvider({ id: 'dsh:e04', harness: 'dsh', clock: stack.clock })
    const codex = createE2eFakeProvider({ id: 'codex:e04', harness: 'codex', clock: stack.clock })
    const claude = createE2eFakeProvider({ id: 'claude:e04', harness: 'claude', clock: stack.clock })

    try {
      const disposeDsh = await stack.registerProvider(dsh.provider)
      const disposeCodex = await stack.registerProvider(codex.provider)
      const disposeClaude = await stack.registerProvider(claude.provider)
      await Promise.all([
        stack.session.reconcileProvider(dsh.providerId),
        stack.session.reconcileProvider(codex.providerId),
        stack.session.reconcileProvider(claude.providerId),
      ])

      const owner = await stack.authenticateOwner()

      // 1. Seed two domain scopes (scope_sec, scope_ops) and two distinct human decision makers.
      unwrapOk(
        await owner.organization.command('commit', {
          requestId: asRequestId('e04-seed-org'),
          changes: [
            { kind: 'createScope', id: 'scope_sec', name: 'Security Domain', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
            { kind: 'createScope', id: 'scope_ops', name: 'Operations Domain', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
            { kind: 'createParticipant', id: 'p_human_sec', participantKind: 'human', name: 'Security Human' },
            { kind: 'createParticipant', id: 'p_human_ops', participantKind: 'human', name: 'Operations Human' },
            { kind: 'createParticipant', id: 'p_agent_worker', participantKind: 'agent', name: 'Worker Agent' },
            // Domain-scoped decision authority: sec human owns scope_sec; ops human owns scope_ops.
            { kind: 'grantCapability', principalId: 'p_human_sec', capability: 'decision.approve', scopeId: 'scope_sec' },
            { kind: 'grantCapability', principalId: 'p_human_sec', capability: 'session.resolveRequest', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
            { kind: 'grantCapability', principalId: 'p_human_sec', capability: 'messaging.send', scopeId: 'scope_sec' },
            { kind: 'grantCapability', principalId: 'p_human_ops', capability: 'decision.approve', scopeId: 'scope_ops' },
            { kind: 'grantCapability', principalId: 'p_human_ops', capability: 'session.resolveRequest', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
            { kind: 'grantCapability', principalId: 'p_human_ops', capability: 'messaging.send', scopeId: 'scope_ops' },
            { kind: 'grantCapability', principalId: 'p_agent_worker', capability: 'messaging.read', scopeId: 'scope_sec' },
            { kind: 'grantCapability', principalId: 'p_agent_worker', capability: 'messaging.read', scopeId: 'scope_ops' },
          ],
        }),
      )

      const secTgBinding = unwrapOk(
        await owner.organization.command('bindEndpoint', {
          requestId: asRequestId('e04-bind-sec-tg'),
          participantId: 'p_human_sec',
          endpointRef: 'telegram:bot_e04:7001',
          primary: true,
        }),
      )
      const opsDcBinding = unwrapOk(
        await owner.organization.command('bindEndpoint', {
          requestId: asRequestId('e04-bind-ops-dc'),
          participantId: 'p_human_ops',
          endpointRef: 'discord:220000000000000001:880000000000000002',
          primary: true,
        }),
      )
      expect(secTgBinding.bindingId).toBeTruthy()

      // 2. Create sessions across providers and open native approval requests in each domain.
      const codexRef = unwrapOk(
        await owner.session.command('create', {
          providerInstanceId: codex.providerId,
          requestId: asRequestId('e04-create-codex'),
          title: 'Codex Security Session',
        }),
      ).created?.sessionRef
      const claudeRef = unwrapOk(
        await owner.session.command('create', {
          providerInstanceId: claude.providerId,
          requestId: asRequestId('e04-create-claude'),
          title: 'Claude Ops Session',
        }),
      ).created?.sessionRef
      const dshRef = unwrapOk(
        await owner.session.command('create', {
          providerInstanceId: dsh.providerId,
          requestId: asRequestId('e04-create-dsh'),
          title: 'DSH Session',
        }),
      ).created?.sessionRef
      if (!codexRef || !claudeRef || !dshRef) throw new Error('Expected session refs for all 3 providers')

      const secPending = codex.triggerPendingRequest(codexRef, {
        nativeRequestId: 'e04-codex-sec-1',
        kind: 'approval',
        actionDigest: 'sha256:e04-sec-digest',
        summary: 'Approve security-domain tool call',
      })
      const opsPending = claude.triggerPendingRequest(claudeRef, {
        nativeRequestId: 'e04-claude-ops-1',
        kind: 'approval',
        actionDigest: 'sha256:e04-ops-digest',
        summary: 'Approve ops-domain tool call',
      })

      const approvals = new Map<string, RoutedApproval>([
        [
          'dec_e04_sec',
          {
            decisionId: 'dec_e04_sec',
            scopeId: 'scope_sec',
            sessionRef: codexRef,
            nativeRequestId: secPending.nativeRequestId,
            actionDigest: secPending.actionDigest,
            generation: secPending.generation,
            resolved: false,
          },
        ],
        [
          'dec_e04_ops',
          {
            decisionId: 'dec_e04_ops',
            scopeId: 'scope_ops',
            sessionRef: claudeRef,
            nativeRequestId: opsPending.nativeRequestId,
            actionDigest: opsPending.actionDigest,
            generation: opsPending.generation,
            resolved: false,
          },
        ],
      ])

      let callbackInvocations = 0
      const handleDecisionCallback = async (
        client: BoundClientV1,
        cb: { readonly requestId: string; readonly decisionId: string; readonly actionDigest: string; readonly action: 'approve' | 'deny' | 'answer' },
      ) => {
        callbackInvocations += 1
        const entry = approvals.get(cb.decisionId)
        if (!entry) return fail(conductableError('NOT_FOUND', 'unknown decision'))
        if (entry.resolved) return fail(conductableError('CONFLICT', 'decision already resolved'))
        const authCheck = await client.organization.query('explainAuthority', {
          action: 'decision.approve',
          scopeId: entry.scopeId,
        })
        if (!authCheck.ok || !authCheck.value.allowed) {
          return fail(conductableError('FORBIDDEN', 'caller lacks domain approval authority'))
        }
        const res = await client.session.command('resolveRequest', {
          sessionId: entry.sessionRef.id,
          requestId: asRequestId(cb.requestId),
          nativeRequestId: entry.nativeRequestId,
          actionDigest: cb.actionDigest,
          generation: entry.generation,
          decision: { action: cb.action === 'deny' ? 'deny' : 'approve', decisionId: entry.decisionId },
        })
        if (!res.ok) return res
        entry.resolved = true
        return ok(res.value)
      }

      // 3. Mount real @conductable/channel-telegram and @conductable/channel-discord runtimes.
      const tgApi = new FakeTelegramApiClient()
      tgRuntime = createTelegramChannelRuntime({
        botId: 'bot_e04',
        dbPath: join(stack.dataDir, 'e04-telegram.sqlite'),
        apiClient: tgApi,
        access: stack.access,
        botTokenForRedaction: tgToken,
        defaultTargetParticipantId: 'p_agent_worker',
        defaultScopeId: 'scope_sec',
        onDecisionCallback: handleDecisionCallback,
      })
      const dcApi = new FakeDiscordApiClient()
      dcRuntime = createDiscordChannelRuntime({
        appId: '220000000000000001',
        dbPath: join(stack.dataDir, 'e04-discord.sqlite'),
        apiClient: dcApi,
        access: stack.access,
        botTokenForRedaction: dcToken,
        defaultTargetParticipantId: 'p_agent_worker',
        defaultScopeId: 'scope_ops',
        onDecisionCallback: handleDecisionCallback,
      })
      const disposeTgIngress = stack.access.register('ingress', tgRuntime.ingressVerifier)
      const disposeDcIngress = stack.access.register('ingress', dcRuntime.ingressVerifier)
      const disposeTgTransport = stack.msgRegistry.register('endpoint', tgRuntime.transport)
      const disposeDcTransport = stack.msgRegistry.register('endpoint', dcRuntime.transport)

      // 4. Plain-text "approve" via Telegram CANNOT resolve a native approval request (spec p.26).
      const plainTextRes = await tgRuntime.handleInboundUpdate({
        updateId: 1001,
        message: {
          messageId: 10,
          from: { id: 7001, isBot: false },
          chat: { id: 7001, type: 'private' },
          text: 'approve',
        },
      })
      expect(plainTextRes.kind).toBe('dispatched')
      expect(codex.resolveRequestCalls).toBe(0)

      // 5. Cross-domain attempt: Security Human (Telegram) tries to approve Ops domain decision -> FORBIDDEN.
      const crossDomainTg = await tgRuntime.handleInboundUpdate({
        updateId: 1002,
        callbackQuery: {
          id: 'cb_sec_cross_domain',
          from: { id: 7001, isBot: false },
          data: JSON.stringify({
            decisionId: 'dec_e04_ops',
            revision: 1,
            actionDigest: opsPending.actionDigest,
            action: 'approve',
          }),
        },
      })
      expect(crossDomainTg.kind).toBe('rejected')
      if (crossDomainTg.kind === 'rejected') expect(crossDomainTg.code).toBe('FORBIDDEN')
      expect(claude.resolveRequestCalls).toBe(0)

      // 6. Tampered digest callback from Security Human on Telegram is rejected (CONFLICT).
      const tamperedTg = await tgRuntime.handleInboundUpdate({
        updateId: 1003,
        callbackQuery: {
          id: 'cb_sec_tampered',
          from: { id: 7001, isBot: false },
          data: JSON.stringify({
            decisionId: 'dec_e04_sec',
            revision: 1,
            actionDigest: 'sha256:tampered',
            action: 'approve',
          }),
        },
      })
      expect(tamperedTg.kind).toBe('rejected')
      if (tamperedTg.kind === 'rejected') expect(tamperedTg.code).toBe('CONFLICT')
      expect(codex.resolveRequestCalls).toBe(0)

      // 7. Security Human approves dec_e04_sec via Telegram callback -> Codex native request resolves once.
      const okTg = await tgRuntime.handleInboundUpdate({
        updateId: 1004,
        callbackQuery: {
          id: 'cb_sec_ok',
          from: { id: 7001, isBot: false },
          data: JSON.stringify({
            decisionId: 'dec_e04_sec',
            revision: 1,
            actionDigest: secPending.actionDigest,
            action: 'approve',
          }),
        },
      })
      expect(okTg.kind).toBe('dispatched')
      expect(codex.resolveRequestCalls).toBe(1)

      // Duplicate resolution on dec_e04_sec is rejected (CONFLICT) with zero extra provider calls.
      const dupTg = await tgRuntime.handleInboundUpdate({
        updateId: 1005,
        callbackQuery: {
          id: 'cb_sec_dup',
          from: { id: 7001, isBot: false },
          data: JSON.stringify({
            decisionId: 'dec_e04_sec',
            revision: 1,
            actionDigest: secPending.actionDigest,
            action: 'approve',
          }),
        },
      })
      expect(dupTg.kind).toBe('rejected')
      if (dupTg.kind === 'rejected') expect(dupTg.code).toBe('CONFLICT')
      expect(codex.resolveRequestCalls).toBe(1)

      // 8. Unbound Discord user impersonating in same channel is rejected (NOT_FOUND).
      const imposterDc = await dcRuntime.handleInboundEvent({
        kind: 'interaction',
        interactionId: 'int_ops_imposter',
        channelId: '880000000000000002',
        guildId: '990000000000000001',
        user: { id: '880000000000009999', bot: false },
        customId: JSON.stringify({
          decisionId: 'dec_e04_ops',
          revision: 1,
          actionDigest: opsPending.actionDigest,
          action: 'approve',
        }),
      })
      expect(imposterDc.kind).toBe('rejected')
      if (imposterDc.kind === 'rejected') expect(imposterDc.code).toBe('NOT_FOUND')
      expect(claude.resolveRequestCalls).toBe(0)

      // 9. Operations Human approves dec_e04_ops via Discord interaction -> Claude native request resolves once.
      const okDc = await dcRuntime.handleInboundEvent({
        kind: 'interaction',
        interactionId: 'int_ops_ok',
        channelId: '880000000000000002',
        user: { id: '880000000000000002', bot: false },
        customId: JSON.stringify({
          decisionId: 'dec_e04_ops',
          revision: 1,
          actionDigest: opsPending.actionDigest,
          action: 'approve',
        }),
      })
      expect(okDc.kind).toBe('dispatched')
      expect(claude.resolveRequestCalls).toBe(1)

      // 10. Revoking Operations Human's Discord binding cuts off callbacks against a FRESH pending decision (FORBIDDEN, 0 callback/provider calls).
      const opsPending2 = claude.triggerPendingRequest(claudeRef, {
        nativeRequestId: 'e04-claude-ops-2',
        kind: 'approval',
        actionDigest: 'sha256:e04-ops-digest-2',
        summary: 'Fresh ops-domain request opened before binding revocation',
      })
      approvals.set('dec_e04_ops_2', {
        decisionId: 'dec_e04_ops_2',
        scopeId: 'scope_ops',
        sessionRef: claudeRef,
        nativeRequestId: opsPending2.nativeRequestId,
        actionDigest: opsPending2.actionDigest,
        generation: opsPending2.generation,
        resolved: false,
      })

      unwrapOk(
        await owner.organization.command('revoke', {
          requestId: asRequestId('e04-revoke-ops-dc'),
          target: { kind: 'binding', bindingId: opsDcBinding.bindingId },
        }),
      )
      const callbacksBeforeRevokedAttempt = callbackInvocations
      const revokedDc = await dcRuntime.handleInboundEvent({
        kind: 'interaction',
        interactionId: 'int_ops_after_revoke',
        channelId: '880000000000000002',
        user: { id: '880000000000000002', bot: false },
        customId: JSON.stringify({
          decisionId: 'dec_e04_ops_2',
          revision: 1,
          actionDigest: opsPending2.actionDigest,
          action: 'approve',
        }),
      })
      expect(revokedDc.kind).toBe('rejected')
      if (revokedDc.kind === 'rejected') expect(revokedDc.code).toBe('FORBIDDEN')
      expect(callbackInvocations).toBe(callbacksBeforeRevokedAttempt)
      expect(claude.resolveRequestCalls).toBe(1)

      // Zero secret leakage across all captured traces/payloads.
      assertNoSecretLeak(
        { plainTextRes, crossDomainTg, tamperedTg, okTg, dupTg, imposterDc, okDc, revokedDc },
        secrets,
        'e04-results',
      )
      trace.push(
        {
          step: 'telegram-sec',
          plainTextKind: plainTextRes.kind,
          crossDomainKind: crossDomainTg.kind,
          tamperedKind: tamperedTg.kind,
          approvedKind: okTg.kind,
          dupKind: dupTg.kind,
        },
        { step: 'discord-ops', imposterKind: imposterDc.kind, approvedKind: okDc.kind, revokedKind: revokedDc.kind },
      )
      logs.push('[E04] two-human Telegram + Discord domain-routed approvals, containment, and revocation verified')

      disposeTgIngress()
      disposeDcIngress()
      disposeTgTransport()
      disposeDcTransport()
      disposeDsh()
      disposeCodex()
      disposeClaude()

      // Emit honest NOT_VERIFIED manifest for full R1 E04 (R05 coordination decisions + nested conductors pending).
      const evidence = await emitAndValidateScenarioEvidence({
        requirement: 'R06',
        testId: 'E04',
        status: 'NOT_VERIFIED',
        command: E04_COMMAND,
        expected: {
          twoHumansOverTelegramAndDiscord: true,
          fullR1RequiresCoordinationDecisionsAndConductors: true,
        },
        actual: {
          channelApprovalLayerPassed: true,
          codexResolveCalls: codex.resolveRequestCalls,
          claudeResolveCalls: claude.resolveRequestCalls,
          plainTextBlockedApproval: true,
          crossDomainBlocked: true,
          imposterBlocked: true,
          revokedEndpointBlocked: true,
          missingWave2Domains: [
            '@conductable/coordination (R05 durable decisions, serial escalation, revision CAS)',
            '@conductable/conductor (nested DSH conductor sessions)',
          ],
        },
        sideEffects: {
          codexResolveCalls: codex.resolveRequestCalls,
          claudeResolveCalls: claude.resolveRequestCalls,
        },
        logs,
        trace,
        notes: 'R06 two-human Telegram/Discord domain-routed native approval flow passed in fake mode; full R1 E04 remains NOT_VERIFIED pending @conductable/coordination and @conductable/conductor (R05).',
        evidenceRoot,
        caseSlug: 'e04-channels-fake',
      })
      expect(evidence.manifest.status).toBe('NOT_VERIFIED')
    } finally {
      tgRuntime?.dispose()
      dcRuntime?.dispose()
      rmSync(evidenceRoot, { recursive: true, force: true })
      await stack.dispose({ removeDataDir: true })
    }
  })
})
