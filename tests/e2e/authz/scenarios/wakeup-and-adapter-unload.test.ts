/**
 * Spec p.30 security & failure scenarios — Automatic Wakeup Loop Suppression & Authority
 * Adapter Unload (`P30-08`, `P30-09`; R08, M7, ADR-0007 §4, D300d).
 *
 * Every scenario runs over the real composed packages (`session` + `organization` + `messaging`
 * + `agent-tools`, including real Cordis plugin unload for `P30-09`) and asserts both the
 * enforcement decision AND the audit record (`actorId`, `action`, `scopeId`, `decision`, `reason`)
 * with zero secret leaks.
 */
import { readFileSync } from 'node:fs'
import { AGENT_TOOLS_DSH_INGRESS_ID } from '../../../../packages/agent-tools/src/index.js'
import { ACCESS_SERVICE_KEY, type AccessServiceV1, type BoundClientV1 } from '../../../../packages/api-v1/src/access/index.js'
import { asRequestId } from '../../../../packages/api-v1/src/common/index.js'
import type { EndpointTransportV1 } from '../../../../packages/api-v1/src/messaging/index.js'
import type { AuditEntryV1 } from '../../../../packages/api-v1/src/organization/index.js'
import { DEFAULT_PERSONAL_SCOPE_ID } from '../../../../packages/organization/src/index.js'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertNoSecretLeak,
  composeCordisPlugins,
  composeM2Stack,
  unwrapErr,
  unwrapOk,
  type ComposedCordisHost,
  type ComposedM2Stack,
} from '../../support/compose.js'

async function authenticateDsh(stack: ComposedM2Stack, agentId: string): Promise<BoundClientV1> {
  return unwrapOk(
    await stack.access.authenticate({
      kind: 'hostCall',
      ingressId: stack.agentTools!.dshIngress.id,
      context: { agent: agentId },
    }),
  )
}

async function listAudit(owner: BoundClientV1): Promise<readonly AuditEntryV1[]> {
  return unwrapOk(await owner.organization.query('audit', {})).items
}

async function auditIds(owner: BoundClientV1): Promise<ReadonlySet<string>> {
  return new Set((await listAudit(owner)).map(a => a.id))
}

async function newAuditSince(owner: BoundClientV1, before: ReadonlySet<string>): Promise<readonly AuditEntryV1[]> {
  return (await listAudit(owner)).filter(a => !before.has(a.id))
}

describe('Spec p.30 scenarios: automatic wakeup loop suppression and authority adapter unload', () => {
  const stacks: ComposedM2Stack[] = []
  const cordisHosts: ComposedCordisHost[] = []

  afterEach(async () => {
    while (cordisHosts.length > 0) {
      await cordisHosts.pop()!.dispose({ removeDataDir: true })
    }
    while (stacks.length > 0) {
      await stacks.pop()!.dispose({ removeDataDir: true })
    }
  })

  it('P30-08: suppresses automatic wakeup loops using host-derived hop accounting and leaves clean audit records', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'p30-08-wakeup' })
    stacks.push(stack)

    const owner = stack.owner
    unwrapOk(
      await owner.organization.command('commit', {
        requestId: asRequestId('p30-08-setup'),
        changes: [
          { kind: 'createParticipant', id: 'p_alpha', participantKind: 'agent', name: 'Agent Alpha' },
          { kind: 'createParticipant', id: 'p_beta', participantKind: 'agent', name: 'Agent Beta' },
          { kind: 'grantCapability', id: 'g_alpha_send', principalId: 'p_alpha', capability: 'messaging.send', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
          { kind: 'grantCapability', id: 'g_beta_send', principalId: 'p_beta', capability: 'messaging.send', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
        ],
      }),
    )
    unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: asRequestId('p30-08-bind-alpha'),
        participantId: 'p_alpha',
        endpointRef: 'dsh:alpha-p30-08',
      }),
    )
    unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: asRequestId('p30-08-bind-beta'),
        participantId: 'p_beta',
        endpointRef: 'dsh:beta-p30-08',
      }),
    )

    // Register a deterministic transport that records whether wake was allowed or suppressed
    const wakeFlags: boolean[] = []
    const transport: EndpointTransportV1 = {
      id: 'dsh',
      async deliver(_address, outbound) {
        wakeFlags.push(outbound.wake)
        return outbound.members.map(m => ({
          deliveryId: m.deliveryId,
          receipt: { kind: 'delivered' as const },
        }))
      },
    }
    stack.msgRegistry.register('endpoint', transport)

    const alpha = await authenticateDsh(stack, 'alpha-p30-08')
    const beta = await authenticateDsh(stack, 'beta-p30-08')

    // Drive a causal ping-pong loop between Alpha and Beta with host-derived turn triggers
    let lastDeliveryId: string | undefined
    let lastHop = -1
    const outcomes: Array<{ readonly kind: string; readonly errorCode?: string }> = []
    for (let step = 0; step < 6; step++) {
      // Advance past default cooldown (5s) so hops 0..3 wake cleanly until maxHops (4) triggers loop suppression
      stack.clock.advance(6_000)
      const sender = step % 2 === 0 ? alpha : beta
      const senderId = step % 2 === 0 ? 'p_alpha' : 'p_beta'
      const recipientId = step % 2 === 0 ? 'p_beta' : 'p_alpha'
      const beforeStep = await auditIds(owner)
      if (lastDeliveryId !== undefined) {
        stack.msgRuntime.setTurnTrigger(senderId, {
          deliveryId: lastDeliveryId,
          hopCount: lastHop,
        })
      }
      const receipt = unwrapOk(
        await sender.messaging.command('send', {
          requestId: asRequestId(`p30-08-hop-${step}`),
          to: recipientId,
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          kind: 'direct',
          content: [{ kind: 'text', text: `Ping-pong turn ${step}` }],
          delivery: 'wake',
        }),
      )
      stack.msgRuntime.clearTurnTrigger(senderId)

      // Assert the fresh send audit entry for this exact turn's sender
      const stepAudit = await newAuditSince(owner, beforeStep)
      const turnAllow = stepAudit.find(
        a =>
          a.actorId === senderId
          && a.action === 'messaging.send'
          && a.scopeId === DEFAULT_PERSONAL_SCOPE_ID
          && a.decision === 'allow',
      )
      expect(turnAllow).toBeDefined()
      expect(turnAllow!.reason).toBe('allow-grant')

      const msg = stack.msgRepo.getMessage(receipt.messageId)!
      lastDeliveryId = receipt.deliveryId
      lastHop = msg.hopCount
      const outcome = await stack.msgRuntime.worker.processOnce()
      outcomes.push({
        kind: outcome.kind,
        ...('errorCode' in outcome && typeof outcome.errorCode === 'string' ? { errorCode: outcome.errorCode } : {}),
      })
    }

    // Host-derived hopCount increased monotonically; hops 0..3 woke, hops 4 & 5 dead-lettered with hop-limit-exceeded
    expect(lastHop).toBe(5)
    expect(wakeFlags).toHaveLength(4)
    expect(wakeFlags.every(Boolean)).toBe(true)
    expect(outcomes.slice(0, 4).map(o => o.kind)).toEqual(['delivered', 'delivered', 'delivered', 'delivered'])
    expect(outcomes.slice(4).map(o => o.kind)).toEqual(['dead_letter', 'dead_letter'])
    expect(outcomes[4]?.errorCode).toContain('hop-limit-exceeded')
    expect(outcomes[5]?.errorCode).toContain('hop-limit-exceeded')

    assertNoSecretLeak(await listAudit(owner), [stack.ownerSecret()], 'P30-08 audit trail')
  })

  it('P30-09: fails closed on authority adapter unload (non-owner refused, owner-only remains active, audit preserved cleanly)', async () => {
    const host = await composeCordisPlugins({
      dirPrefix: 'p30-09-unload',
      order: ['session', 'organization', 'messaging', 'agent-tools'],
    })
    cordisHosts.push(host)

    const access = host.ctx.get(ACCESS_SERVICE_KEY) as AccessServiceV1
    expect(access).toBeDefined()

    // Authenticate local owner using the isolated file-backed owner.secret
    // Trigger secret creation via one failed probe or read after session activates
    const probeErr = unwrapErr(await access.authenticate({ kind: 'localOwner', secret: 'trigger-secret-init-not-valid' }))
    expect(probeErr.code).toBe('FORBIDDEN')
    const ownerSecret = readFileSync(host.ownerSecretPath, 'utf8').trim()
    expect(ownerSecret.length).toBeGreaterThanOrEqual(32)

    const owner = unwrapOk(await access.authenticate({ kind: 'localOwner', secret: ownerSecret }))

    unwrapOk(
      await owner.organization.command('commit', {
        requestId: asRequestId('p30-09-setup'),
        changes: [
          { kind: 'createParticipant', id: 'p_worker', participantKind: 'agent', name: 'Worker Agent' },
          { kind: 'grantCapability', id: 'g_worker_read', principalId: 'p_worker', capability: 'messaging.read', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
        ],
      }),
    )
    unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: asRequestId('p30-09-bind'),
        participantId: 'p_worker',
        endpointRef: 'dsh:worker-p30-09',
      }),
    )

    // Wait for agent-tools async loopback startup to finish registering dshIngress on access
    let workerAuth = await access.authenticate({
      kind: 'hostCall',
      ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
      context: { agent: 'worker-p30-09' },
    })
    for (let i = 0; i < 40 && !workerAuth.ok && workerAuth.error.code === 'UNAVAILABLE'; i++) {
      await new Promise(resolve => setTimeout(resolve, 15))
      workerAuth = await access.authenticate({
        kind: 'hostCall',
        ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
        context: { agent: 'worker-p30-09' },
      })
    }

    // Before unload: non-owner authenticates via real DSH hostCall ingress and reads inbox (records fresh allow audit)
    const worker = unwrapOk(workerAuth)
    const beforePreUnloadRead = await auditIds(owner)
    unwrapOk(await worker.messaging.query('inbox', { scopeId: DEFAULT_PERSONAL_SCOPE_ID }))
    const preUnloadAudit = await newAuditSince(owner, beforePreUnloadRead)
    const preUnloadAllow = preUnloadAudit.find(
      a =>
        a.actorId === 'p_worker'
        && a.action === 'messaging.read'
        && a.scopeId === DEFAULT_PERSONAL_SCOPE_ID
        && a.decision === 'allow',
    )
    expect(preUnloadAllow).toBeDefined()
    expect(preUnloadAllow!.reason).toBe('allow-grant')
    const idsBeforeUnload = await auditIds(owner)

    // Unload the organization plugin (disposing AuthorityAdapterV1 from AccessServiceV1).
    // Post-unload refusals occur in AccessServiceV1 while AuthorityAdapterV1 is absent, so no org audit entries are written.
    await host.unload('organization')
    expect(host.isLoaded('organization')).toBe(false)

    // 1. Existing non-owner BoundClientV1 is immediately invalidated (never degrades to permissive)
    expect(unwrapErr(worker.check()).code).toBe('FORBIDDEN')
    expect(unwrapErr(await worker.messaging.query('inbox', { scopeId: DEFAULT_PERSONAL_SCOPE_ID })).code).toBe('FORBIDDEN')
    expect(unwrapErr(await worker.session.query('list', {})).code).toBe('FORBIDDEN')

    // 2. New non-owner ingress authentication fails closed with UNAVAILABLE (ADR-0007 §4 / D300d)
    const newWorkerAuth = await access.authenticate({
      kind: 'hostCall',
      ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
      context: { agent: 'worker-p30-09' },
    })
    expect(unwrapErr(newWorkerAuth).code).toBe('UNAVAILABLE')

    // 3. Local owner STILL authenticates and operates session in explicit owner-only mode
    const ownerStandalone = unwrapOk(await access.authenticate({ kind: 'localOwner', secret: ownerSecret }))
    expect(unwrapOk(await ownerStandalone.session.query('list', {})).items).toEqual([])

    // 4. Reload organization plugin: pre-unload audit entry is preserved on disk and post-unload refusals produced no org rows
    await host.load('organization')
    const ownerReloaded = unwrapOk(await access.authenticate({ kind: 'localOwner', secret: ownerSecret }))
    expect(await newAuditSince(ownerReloaded, idsBeforeUnload)).toHaveLength(0)
    const audit = await listAudit(ownerReloaded)
    expect(audit.some(a => a.id === preUnloadAllow!.id)).toBe(true)

    assertNoSecretLeak(audit, [ownerSecret], 'P30-09 audit trail')
  })
})
