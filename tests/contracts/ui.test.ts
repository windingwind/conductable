/**
 * Contract & PI-02 regression tests for `@conductable/ui` thin authorized transport over
 * `AccessServiceV1` and `BoundClientV1` (`R06`, `EXT-02`, `E06`, ADR-0007, ADR-0009, D326 PI-02, D327).
 *
 * Covers:
 * - Loopback default & `allowPublicIngress` opt-in.
 * - Zero-injected-callbacks production Cordis wiring via `ctx.inject([ACCESS_SERVICE_KEY])` with
 *   serializable `UiPluginConfig` only.
 * - Loud `UNAVAILABLE` (warning log + `status: 'unavailable'`) when `conductableAccessV1` is
 *   missing, and automatic re-wiring + `ctx.effect` cleanup when `conductableAccessV1` unloads
 *   and reloads.
 * - Real `BoundClientV1` authentication, projection (`/ui/projection`, `/sessions`, `/organization`,
 *   `/decisions`), decision resolution (`/decisions/:id/resolve`), and live subscriptions
 *   (`/sessions`, `/organization`, `/decisions`) with immediate `FORBIDDEN` invalidation on
 *   organization binding revocation.
 * - Strict payload key validation, no caller-identity spoofing, and zero secret/sentinel leaks.
 */
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ACCESS_SERVICE_KEY,
  REMOTE_UI_INGRESS_ID,
  type AccessServiceV1,
} from '../../packages/api-v1/src/access/index.js'
import {
  asIsoTimestamp,
  asRequestId,
  type ConductableErrorV1,
} from '../../packages/api-v1/src/common/index.js'
import {
  asEscalationPolicyId,
  COORDINATION_SERVICE_KEY,
  type CoordinationRegistryV1,
} from '../../packages/api-v1/src/coordination/index.js'
import {
  TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
  type EndpointRef,
  type ParticipantId,
  type ScopeId,
} from '../../packages/api-v1/src/organization/index.js'
import {
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
} from '../../packages/api-v1/src/session/index.js'
import * as coordPlugin from '../../packages/coordination/src/index.js'
import * as orgPlugin from '../../packages/organization/src/index.js'
import * as sessionPlugin from '../../packages/session/src/index.js'
import type { AccessServiceHandle } from '../../packages/session/src/index.js'
import * as uiPlugin from '../../packages/ui/src/index.js'
import {
  createUiRemoteSurface,
  isLoopbackHost,
  UI_REMOTE_API_VERSION,
  type UiDecisionSummaryV1,
  type UiProjectionSnapshotV1,
  type UiRemoteSurfaceV1,
  type UiSubscriptionEventV1,
} from '../../packages/ui/src/index.js'
import { ExampleCustomClient } from '../../examples/custom-client/src/index.js'

const REPO_ROOT = resolve(import.meta.dirname, '../..')

function makeTempDir(prefix: string): string {
  const base = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${prefix}-`))
}

describe('R06 / EXT-02 / E06 / D326 PI-02: @conductable/ui over AccessServiceV1 & BoundClientV1', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('enforces loopback default unless allowPublicIngress is explicitly opted in', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true)
    expect(isLoopbackHost('localhost')).toBe(true)
    expect(isLoopbackHost('::1')).toBe(true)
    expect(isLoopbackHost('0.0.0.0')).toBe(false)

    expect(() =>
      createUiRemoteSurface({
        bindHost: '0.0.0.0',
      }),
    ).toThrowError(/allowPublicIngress/)

    const explicit = createUiRemoteSurface({
      bindHost: '0.0.0.0',
      allowPublicIngress: true,
    })
    expect(explicit.bindHost).toBe('0.0.0.0')
    expect(explicit.status).toBe('unavailable')
    explicit.dispose()
  })

  it('reports UNAVAILABLE loudly when conductableAccessV1 is missing and re-wires cleanly across service reload (NO injected callbacks)', async () => {
    const dir = makeTempDir('ui-pi02-reload')
    tempDirs.push(dir)

    const warnings: string[] = []
    const ctx = new Context()
    // Attach minimal logger spy to observe loud UNAVAILABLE warnings.
    const spyLogger = {
      warn: (msg: string) => warnings.push(msg),
      info: () => {},
      error: () => {},
    }
    ;(ctx as unknown as Record<string, unknown>)['logger'] = Object.assign(() => spyLogger, spyLogger)

    // 1. Mount @conductable/ui ALONE with serializable config only (NO conductableAccessV1, NO callbacks).
    const uiFork = ctx.plugin(uiPlugin, {
      tokens: { 'tok-alice': 'ui:alice' as EndpointRef },
    })
    await uiFork.await()

    const surface = ctx.get('conductableUiV1' as never) as unknown as UiRemoteSurfaceV1
    expect(surface).toBeDefined()
    expect(surface.status).toBe('unavailable')
    expect(warnings.some((w) => w.includes('conductableAccessV1') && w.includes('UNAVAILABLE'))).toBe(true)

    const unavailHandshake = await surface.handshake('tok-alice')
    expect(unavailHandshake.ok).toBe(false)
    if (!unavailHandshake.ok) expect(unavailHandshake.error.code).toBe('UNAVAILABLE')

    const unavailQuery = await surface.query('/ui/projection', 'tok-alice')
    expect(unavailQuery.ok).toBe(false)
    if (!unavailQuery.ok) expect(unavailQuery.error.code).toBe('UNAVAILABLE')

    const unavailSub = await surface.subscribe('/organization', 'tok-alice', () => {})
    expect(unavailSub.ok).toBe(false)
    if (!unavailSub.ok) expect(unavailSub.error.code).toBe('UNAVAILABLE')

    // 2. Load @conductable/session + @conductable/organization -> @conductable/ui wires automatically via ctx.inject.
    const sessFork1 = ctx.plugin(sessionPlugin, {
      dbPath: join(dir, 'session.sqlite'),
    })
    await sessFork1.await()
    const orgFork = ctx.plugin(orgPlugin, { dbPath: join(dir, 'org.sqlite') })
    await orgFork.await()

    expect(surface.status).toBe('ready')

    const access1 = ctx.get(ACCESS_SERVICE_KEY) as AccessServiceHandle & AccessServiceV1
    const owner1 = await access1.authenticate({ kind: 'localOwner', secret: access1.getOwnerSecret() })
    expect(owner1.ok).toBe(true)
    if (!owner1.ok) throw new Error('owner auth failed')

    const seed = await owner1.value.organization.command('commit', {
      requestId: asRequestId('ui-reload-seed'),
      changes: [
        { kind: 'createParticipant', id: 'p_alice', participantKind: 'human', name: 'Alice' },
        { kind: 'grantCapability', principalId: 'p_alice', capability: 'organization.read', scopeId: 'personal' },
        { kind: 'grantCapability', principalId: 'p_alice', capability: 'session.list', scopeId: 'personal' },
        { kind: 'grantCapability', principalId: 'p_alice', capability: 'session.read', scopeId: 'personal' },
      ],
    })
    expect(seed.ok).toBe(true)
    const bind = await owner1.value.organization.command('bindEndpoint', {
      requestId: asRequestId('ui-reload-bind'),
      participantId: 'p_alice' as ParticipantId,
      endpointRef: 'ui:alice' as EndpointRef,
      primary: true,
    })
    expect(bind.ok).toBe(true)

    const proj1 = await surface.query<UiProjectionSnapshotV1>('/ui/projection', 'tok-alice')
    if (!proj1.ok) throw new Error(`proj1 failed: ${proj1.error.code}: ${proj1.error.message}`)
    expect(proj1.ok).toBe(true)

    // 3. Unload session plugin -> surface drops to UNAVAILABLE loudly.
    warnings.length = 0
    await sessFork1.dispose()
    expect(surface.status).toBe('unavailable')
    expect(warnings.some((w) => w.includes('UNAVAILABLE'))).toBe(true)
    const midReload = await surface.query('/ui/projection', 'tok-alice')
    expect(midReload.ok).toBe(false)
    if (!midReload.ok) expect(midReload.error.code).toBe('UNAVAILABLE')

    // 4. Reload session plugin -> @conductable/ui re-wires automatically and serves requests again.
    const sessFork2 = ctx.plugin(sessionPlugin, {
      dbPath: join(dir, 'session.sqlite'),
    })
    await sessFork2.await()
    // Re-attach org to the reloaded access service by reloading org plugin as well.
    await orgFork.dispose()
    const orgFork2 = ctx.plugin(orgPlugin, { dbPath: join(dir, 'org.sqlite') })
    await orgFork2.await()

    expect(surface.status).toBe('ready')
    const proj2 = await surface.query<UiProjectionSnapshotV1>('/ui/projection', 'tok-alice')
    expect(proj2.ok).toBe(true)

    await uiFork.dispose()
    await orgFork2.dispose()
    await sessFork2.dispose()
  })

  it('runs end-to-end with NO injected UI callbacks: BoundClient projection, decision resolve, subscriptions, and immediate FORBIDDEN on binding revoke', async () => {
    const dir = makeTempDir('ui-pi02-e2e')
    tempDirs.push(dir)

    const ctx = new Context()
    const sessFork = ctx.plugin(sessionPlugin, {
      dbPath: join(dir, 'session.sqlite'),
    })
    await sessFork.await()
    const orgFork = ctx.plugin(orgPlugin, { dbPath: join(dir, 'org.sqlite') })
    await orgFork.await()
    const coordFork = ctx.plugin(coordPlugin, {
      dbPath: join(dir, 'coord.sqlite'),
      decisionDbPath: join(dir, 'decisions.sqlite'),
      verifyNativeRequest: async () => ({ ok: true, value: undefined }),
    })
    await coordFork.await()
    // Production-style UI plugin mount: serializable config only, ZERO callbacks.
    const uiFork = ctx.plugin(uiPlugin, {
      tokens: {
        'tok-alice': 'ui:alice' as EndpointRef,
        'tok-bob': 'ui:bob' as EndpointRef,
      },
    })
    await uiFork.await()

    const access = ctx.get(ACCESS_SERVICE_KEY) as AccessServiceHandle & AccessServiceV1
    const surface = ctx.get('conductableUiV1' as never) as unknown as UiRemoteSurfaceV1
    expect(surface.status).toBe('ready')

    const ownerAuth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
    expect(ownerAuth.ok).toBe(true)
    if (!ownerAuth.ok) throw new Error('owner auth failed')
    const owner = ownerAuth.value

    // Apply team template + create human approver Alice and unprivileged Bob.
    const preview = await owner.organization.query('previewTemplate', {
      templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) throw new Error('preview failed')
    const applied = await owner.organization.command('applyTemplate', {
      requestId: asRequestId('ui-e2e-apply-team'),
      templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
      expectedRevision: preview.value.baseOrganizationRevision,
      planDigest: preview.value.planDigest,
    })
    expect(applied.ok).toBe(true)

    const seed = await owner.organization.command('commit', {
      requestId: asRequestId('ui-e2e-seed-humans'),
      changes: [
        { kind: 'createParticipant', id: 'p_alice', participantKind: 'human', name: 'Alice' },
        { kind: 'createParticipant', id: 'p_bob', participantKind: 'human', name: 'Bob' },
        { kind: 'grantCapability', principalId: 'p_alice', capability: 'organization.read', scopeId: 'team' },
        { kind: 'grantCapability', principalId: 'p_alice', capability: 'organization.read', scopeId: 'personal' },
        { kind: 'grantCapability', principalId: 'p_alice', capability: 'session.list', scopeId: 'team' },
        { kind: 'grantCapability', principalId: 'p_alice', capability: 'session.list', scopeId: 'personal' },
        { kind: 'grantCapability', principalId: 'p_alice', capability: 'session.read', scopeId: 'team' },
        { kind: 'grantCapability', principalId: 'p_alice', capability: 'coordination.decision.read', scopeId: 'team' },
        { kind: 'grantCapability', principalId: 'p_alice', capability: 'coordination.decision.respond', scopeId: 'team' },
        { kind: 'grantCapability', principalId: 'p_bob', capability: 'organization.read', scopeId: 'team' },
        { kind: 'grantCapability', principalId: 'p_bob', capability: 'coordination.decision.read', scopeId: 'team' },
      ],
    })
    expect(seed.ok).toBe(true)

    const bindAlice = await owner.organization.command('bindEndpoint', {
      requestId: asRequestId('ui-e2e-bind-alice'),
      participantId: 'p_alice' as ParticipantId,
      endpointRef: 'ui:alice' as EndpointRef,
      primary: true,
    })
    expect(bindAlice.ok).toBe(true)
    if (!bindAlice.ok) throw new Error('bindAlice failed')
    const bindBob = await owner.organization.command('bindEndpoint', {
      requestId: asRequestId('ui-e2e-bind-bob'),
      participantId: 'p_bob' as ParticipantId,
      endpointRef: 'ui:bob' as EndpointRef,
      primary: true,
    })
    expect(bindBob.ok).toBe(true)

    // Register an escalation policy routing 'security' decisions to human approver p_alice.
    const coordReg = ctx.get(COORDINATION_SERVICE_KEY as never) as unknown as CoordinationRegistryV1
    coordReg.register('escalationPolicy', {
      id: asEscalationPolicyId('ui-e2e-security-policy'),
      evaluate: () => ({
        route: [{ stageIndex: 0, approverId: 'p_alice' as ParticipantId, kind: 'human', domain: 'security' }],
        reason: 'route security decisions to p_alice',
      }),
    })

    // Open a durable decision in scope 'team' routed to p_alice.
    const decRes = await owner.coordination!.command('requestDecision', {
      requestId: asRequestId('ui-e2e-open-dec'),
      target: makeSessionRef(asProviderInstanceId('dsh:local'), asNativeSessionId('sess-ui-1')),
      nativeRequestId: 'nr-ui-1',
      actionDigest: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      sessionGeneration: 1,
      scopeId: 'team' as ScopeId,
      domain: 'security',
      expiresAt: asIsoTimestamp(new Date(Date.now() + 300_000).toISOString()),
    })
    if (!decRes.ok) throw new Error(`requestDecision failed: ${decRes.error.code}: ${decRes.error.message}`)
    expect(decRes.ok).toBe(true)
    const decisionId = decRes.value.decision.id

    // 1. authenticate() returns a real BoundClientV1.
    const boundRes = await surface.authenticate('tok-alice')
    expect(boundRes.ok).toBe(true)

    // 2. Connect ExampleCustomClient -> query projection + subscribe to org & decision events.
    const aliceClient = new ExampleCustomClient({ transport: surface, authToken: 'tok-alice' })
    const conn = await aliceClient.connect()
    expect(conn.ok).toBe(true)

    const proj = await aliceClient.queryState<UiProjectionSnapshotV1>('/ui/projection')
    expect(proj.ok).toBe(true)
    if (proj.ok) {
      expect(proj.value.apiVersion).toBe(UI_REMOTE_API_VERSION)
      expect(proj.value.mode).toBe('organization')
      expect(proj.value.organization.activeTemplateId).toBe(TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID)
      expect(proj.value.decisions.some((d) => d.decisionId === decisionId)).toBe(true)
    }

    const orgEvents: UiSubscriptionEventV1[] = []
    const invalidations: ConductableErrorV1[] = []
    const unsubOrg = await aliceClient.subscribe(
      '/organization',
      (ev) => orgEvents.push(ev),
      (err) => invalidations.push(err),
    )
    expect(unsubOrg.ok).toBe(true)

    // 3. Unauthorized caller Bob cannot resolve Alice's decision (FORBIDDEN from real org authority).
    const bobClient = new ExampleCustomClient({ transport: surface, authToken: 'tok-bob' })
    expect((await bobClient.connect()).ok).toBe(true)
    const bobDeny = await bobClient.submitCommand('/decisions/' + decisionId + '/resolve', {
      action: 'approve',
    })
    expect(bobDeny.ok).toBe(false)
    if (!bobDeny.ok) expect(bobDeny.error.code).toBe('FORBIDDEN')

    // 4. Spoofed identity field rejected with INVALID before reaching coordination.
    const spoofed = await surface.command(
      `/decisions/${decisionId}/resolve`,
      'tok-alice',
      { action: 'deny', actorId: 'human:imposter' } as never,
    )
    expect(spoofed.ok).toBe(false)
    if (!spoofed.ok) expect(spoofed.error.code).toBe('INVALID')

    // 5. Alice resolves the decision through bound.coordination -> status becomes 'approved'.
    const resolved = await aliceClient.submitCommand<UiDecisionSummaryV1>(
      `/decisions/${decisionId}/resolve`,
      { action: 'approve', reason: 'verified via BoundClientV1' },
    )
    expect(resolved.ok).toBe(true)
    if (resolved.ok) {
      expect(resolved.value.status).toBe('approved')
      expect(resolved.value.decidedBy).toBe('p_alice')
    }

    // 6. Revoking Alice's organization binding IMMEDIATELY invalidates active UI subscription and
    //    makes subsequent query, command, and subscribe return FORBIDDEN.
    const revoked = await owner.organization.command('revoke', {
      requestId: asRequestId('ui-e2e-revoke-alice'),
      target: { kind: 'binding', bindingId: bindAlice.value.bindingId },
    })
    expect(revoked.ok).toBe(true)

    expect(invalidations.length).toBeGreaterThanOrEqual(1)
    expect(invalidations[0]?.code).toBe('FORBIDDEN')
    expect(aliceClient.connection).toBeNull()

    const qAfterRevoke = await surface.query('/ui/projection', 'tok-alice')
    expect(qAfterRevoke.ok).toBe(false)
    if (!qAfterRevoke.ok) {
      expect(qAfterRevoke.error.code).toBe('FORBIDDEN')
      expect(JSON.stringify(qAfterRevoke)).not.toContain('tok-alice')
    }
    const cAfterRevoke = await surface.command(`/decisions/${decisionId}/resolve`, 'tok-alice', {
      action: 'deny',
    })
    expect(cAfterRevoke.ok).toBe(false)
    if (!cAfterRevoke.ok) expect(cAfterRevoke.error.code).toBe('FORBIDDEN')
    const sAfterRevoke = await surface.subscribe('/organization', 'tok-alice', () => {})
    expect(sAfterRevoke.ok).toBe(false)
    if (!sAfterRevoke.ok) expect(sAfterRevoke.error.code).toBe('FORBIDDEN')

    // 7. Incompatible API range rejected with INCOMPATIBLE_API_VERSION.
    const badRangeClient = new ExampleCustomClient({
      transport: surface,
      authToken: 'tok-bob',
      apiRange: '^2.0.0',
    })
    const badConn = await badRangeClient.connect()
    expect(badConn.ok).toBe(false)
    if (!badConn.ok) expect(badConn.error.code).toBe('INCOMPATIBLE_API_VERSION')

    // 8. Sentinel leak & malformed payload checks.
    const SENTINEL = 'SENTINEL_SECRET_TOKEN_9941'
    const leakChecks = [
      await surface.query(`/${SENTINEL}`, 'tok-bob'),
      await surface.command(`/${SENTINEL}`, 'tok-bob', { action: 'approve' }),
      await surface.command(`/decisions/${decisionId}/resolve`, 'tok-bob', {
        action: 'approve',
        [SENTINEL]: 'x',
      } as never),
      await surface.command(`/decisions/${decisionId}/resolve`, 'tok-bob', {
        action: 'approve',
        reason: 42,
      } as never),
    ]
    for (const res of leakChecks) {
      expect(res.ok).toBe(false)
      expect(JSON.stringify(res)).not.toContain(SENTINEL)
    }

    // 9. Explicit createRemoteUiIngressVerifier test seam works cleanly with createUiRemoteSurface.
    const customSurface = createUiRemoteSurface({
      access,
      ingressId: REMOTE_UI_INGRESS_ID,
    })
    expect(customSurface.status).toBe('ready')
    customSurface.dispose()
    expect(customSurface.status).toBe('unavailable')

    await uiFork.dispose()
    await coordFork.dispose()
    await orgFork.dispose()
    await sessFork.dispose()
  })
})
