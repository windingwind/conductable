/**
 * Contract tests for `@conductable/ui` read-only UI projection and authorized remote surface
 * (`R06`, `EXT-02`, `E06`, ADR-0009).
 */
import { describe, expect, it } from 'vitest'
import { conductableError, fail, ok, type ConductableErrorV1 } from '../../packages/api-v1/src/common/index.js'
import {
  createUiRemoteSurface,
  isLoopbackHost,
  UI_REMOTE_API_VERSION,
  type UiDecisionSummaryV1,
  type UiProjectionSnapshotV1,
} from '../../packages/ui/src/index.js'
import { ExampleCustomClient } from '../../examples/custom-client/src/index.js'

describe('R06 / EXT-02 / E06: @conductable/ui read-only projection and authorized remote surface', () => {
  it('enforces loopback default unless allowPublicIngress is explicitly opted in', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true)
    expect(isLoopbackHost('localhost')).toBe(true)
    expect(isLoopbackHost('::1')).toBe(true)
    expect(isLoopbackHost('0.0.0.0')).toBe(false)

    expect(() =>
      createUiRemoteSurface({
        bindHost: '0.0.0.0',
        authenticateToken: () => null,
        getProjection: () => {
          throw new Error('unused')
        },
      }),
    ).toThrowError(/allowPublicIngress/)

    const explicit = createUiRemoteSurface({
      bindHost: '0.0.0.0',
      allowPublicIngress: true,
      authenticateToken: () => null,
      getProjection: () => {
        throw new Error('unused')
      },
    })
    expect(explicit.bindHost).toBe('0.0.0.0')
    explicit.dispose()
  })

  it('serves personal & organization read-only projections, binds actor from token, and enforces immediate revocation', async () => {
    const decisions = new Map<string, UiDecisionSummaryV1>([
      ['dec-1', { decisionId: 'dec-1', status: 'pending', domain: 'security' }],
    ])

    const surface = createUiRemoteSurface({
      authenticateToken(token) {
        if (token === 'tok-personal') return { principalId: 'human:owner', mode: 'personal' }
        if (token === 'tok-org-alice') return { principalId: 'human:alice', mode: 'organization', scopeId: 'scope:eng' }
        return null
      },
      getProjection(principal): UiProjectionSnapshotV1 {
        return {
          apiVersion: UI_REMOTE_API_VERSION,
          mode: principal.mode,
          principalId: principal.principalId,
          sessions: [
            { sessionId: 'provider-dsh:local:s-1', providerId: 'provider-dsh:local', state: 'idle' },
          ],
          organization: {
            mode: principal.mode,
            activeTemplateId:
              principal.mode === 'personal' ? 'personal-default' : 'team-two-level-conductor',
            participantCount: principal.mode === 'personal' ? 1 : 4,
            userOverridesPreserved: true,
          },
          decisions: [...decisions.values()],
        }
      },
      resolveDecision({ decisionId, principalId, action, reason }) {
        const updated: UiDecisionSummaryV1 = {
          decisionId,
          status: action === 'deny' ? 'denied' : 'approved',
          domain: 'security',
          decidedBy: principalId,
          ...(reason !== undefined ? { reason } : {}),
        }
        decisions.set(decisionId, updated)
        return ok(updated)
      },
    })

    // 1. Personal mode read-only projection
    const personalClient = new ExampleCustomClient({ transport: surface, authToken: 'tok-personal' })
    const pConn = await personalClient.connect()
    expect(pConn.ok).toBe(true)
    const pProj = await personalClient.queryState<UiProjectionSnapshotV1>('/ui/projection')
    expect(pProj.ok).toBe(true)
    if (pProj.ok) {
      expect(pProj.value.mode).toBe('personal')
      expect(pProj.value.organization.activeTemplateId).toBe('personal-default')
      expect(pProj.value.organization.userOverridesPreserved).toBe(true)
    }

    // 2. Organization mode projection + authenticated decision resolution via ExampleCustomClient
    const orgClient = new ExampleCustomClient({ transport: surface, authToken: 'tok-org-alice' })
    expect((await orgClient.connect()).ok).toBe(true)
    const orgProj = await orgClient.queryState<UiProjectionSnapshotV1>('/ui/projection')
    expect(orgProj.ok).toBe(true)
    if (orgProj.ok) {
      expect(orgProj.value.mode).toBe('organization')
      expect(orgProj.value.organization.activeTemplateId).toBe('team-two-level-conductor')
      expect(orgProj.value.decisions).toHaveLength(1)
    }

    const resolved = await orgClient.submitCommand<UiDecisionSummaryV1>('/decisions/dec-1/resolve', {
      action: 'approve',
      reason: 'verified in UI',
    })
    expect(resolved.ok).toBe(true)
    if (resolved.ok) {
      expect(resolved.value.status).toBe('approved')
      expect(resolved.value.decidedBy).toBe('human:alice')
    }

    // 3. Direct surface rejects spoofed caller identity fields (even if client bypassed)
    const spoofed = await surface.command(
      '/decisions/dec-1/resolve',
      'tok-org-alice',
      { action: 'deny', actorId: 'human:imposter' } as never,
    )
    expect(spoofed.ok).toBe(false)
    if (!spoofed.ok) expect((spoofed.error as ConductableErrorV1).code).toBe('INVALID')

    // 4. Immediate token revocation cuts off subsequent queries/commands with zero secret echo
    surface.revokeToken('tok-org-alice')
    const afterRevoke = await orgClient.queryState('/ui/projection')
    expect(afterRevoke.ok).toBe(false)
    if (!afterRevoke.ok) {
      expect(afterRevoke.error.code).toBe('FORBIDDEN')
      expect(afterRevoke.error.message).not.toContain('tok-org-alice')
    }

    // 5. Unauthenticated request rejected with FORBIDDEN / UNAUTHENTICATED
    const unauth = await surface.query('/ui/projection', null)
    expect(unauth.ok).toBe(false)
    if (!unauth.ok) expect(unauth.error.code).toBe('FORBIDDEN')

    // 6. Incompatible API range rejected with INCOMPATIBLE_API_VERSION
    const badRangeClient = new ExampleCustomClient({
      transport: surface,
      authToken: 'tok-personal',
      apiRange: '^2.0.0',
    })
    const badConn = await badRangeClient.connect()
    expect(badConn.ok).toBe(false)
    if (!badConn.ok) expect(badConn.error.code).toBe('INCOMPATIBLE_API_VERSION')

    surface.dispose()
  })

  it('passes authenticated principal scope to resolveDecision, validates optional payload field types, and never leaks raw input or callback errors', async () => {
    const SENTINEL = 'SENTINEL_SECRET_TOKEN_9941'
    const decisions = new Map<string, UiDecisionSummaryV1>([
      ['dec-b-only', { decisionId: 'dec-b-only', status: 'pending', domain: 'finance' }],
    ])
    let resolveCalls = 0

    const surface = createUiRemoteSurface({
      authenticateToken(token) {
        if (token === 'tok-scope-a') return { principalId: 'human:alice', mode: 'organization', scopeId: 'scope:A' }
        if (token === 'tok-scope-b') return { principalId: 'human:alice', mode: 'organization', scopeId: 'scope:B' }
        if (token === 'tok-auth-throw') throw new Error(`auth failed: ${SENTINEL}`)
        if (token === 'tok-proj-throw') return { principalId: 'human:throw-proj', mode: 'personal' }
        if (token === 'tok-cmd-throw') return { principalId: 'human:throw-cmd', mode: 'personal' }
        if (token === 'tok-cmd-reject') return { principalId: 'human:reject-cmd', mode: 'personal' }
        if (token === 'tok-cmd-bad-code') return { principalId: 'human:bad-code', mode: 'personal' }
        return null
      },
      getProjection(principal): UiProjectionSnapshotV1 {
        if (principal.principalId === 'human:throw-proj') {
          throw new Error(`projection leaked ${SENTINEL}`)
        }
        return {
          apiVersion: UI_REMOTE_API_VERSION,
          mode: principal.mode,
          principalId: principal.principalId,
          sessions: [],
          organization: {
            mode: principal.mode,
            activeTemplateId: 'team-two-level-conductor',
            participantCount: 2,
            userOverridesPreserved: true,
          },
          decisions: [...decisions.values()],
        }
      },
      async resolveDecision({ decisionId, principal, action, reason }) {
        resolveCalls += 1
        if (principal.principalId === 'human:throw-cmd') {
          throw new Error(`sync command leaked ${SENTINEL}`)
        }
        if (principal.principalId === 'human:reject-cmd') {
          return Promise.reject(new Error(`async command leaked ${SENTINEL}`))
        }
        if (principal.principalId === 'human:bad-code') {
          return { ok: false, error: { code: SENTINEL, message: SENTINEL } } as never
        }
        if (decisionId === 'dec-b-only' && principal.scopeId !== 'scope:B') {
          return fail(
            conductableError('FORBIDDEN', `internal scope mismatch ${SENTINEL}`, {
              rawSecret: SENTINEL,
            }),
          )
        }
        const updated: UiDecisionSummaryV1 = {
          decisionId,
          status: action === 'deny' ? 'denied' : 'approved',
          domain: 'finance',
          decidedBy: principal.principalId,
          ...(reason !== undefined ? { reason } : {}),
        }
        decisions.set(decisionId, updated)
        return ok(updated)
      },
    })

    // 1. Same principal with scope:A is refused on scope:B-only decision with zero mutation and zero sentinel leak
    const scopeARefused = await surface.command('/decisions/dec-b-only/resolve', 'tok-scope-a', {
      action: 'approve',
    })
    expect(scopeARefused.ok).toBe(false)
    if (!scopeARefused.ok) {
      expect(scopeARefused.error.code).toBe('FORBIDDEN')
      expect(JSON.stringify(scopeARefused)).not.toContain(SENTINEL)
    }
    expect(decisions.get('dec-b-only')?.status).toBe('pending')

    // 2. Same principal with scope:B succeeds
    const scopeBOk = await surface.command('/decisions/dec-b-only/resolve', 'tok-scope-b', {
      action: 'approve',
      reason: 'authorized in scope B',
    })
    expect(scopeBOk.ok).toBe(true)
    expect(decisions.get('dec-b-only')?.status).toBe('approved')

    // 3. Non-string optional reason/content/requestId rejected with INVALID before reaching handler
    const callsBeforeInvalid = resolveCalls
    for (const badPayload of [
      { action: 'approve', reason: 42 },
      { action: 'approve', content: { nested: true } },
      { action: 'approve', requestId: 99 },
    ]) {
      const badRes = await surface.command(
        '/decisions/dec-b-only/resolve',
        'tok-scope-b',
        badPayload as never,
      )
      expect(badRes.ok).toBe(false)
      if (!badRes.ok) expect(badRes.error.code).toBe('INVALID')
    }
    expect(resolveCalls).toBe(callsBeforeInvalid)

    // 4. Sentinel leak controls across handshake, query, and command (unknown paths, bad keys, thrown/rejected callbacks)
    const checks = [
      await surface.handshake('tok-auth-throw'),
      await surface.query(`/${SENTINEL}`, 'tok-scope-a'),
      await surface.query('/ui/projection', 'tok-proj-throw'),
      await surface.command(`/${SENTINEL}`, 'tok-scope-a', { action: 'approve' }),
      await surface.command('/decisions/dec-b-only/resolve', 'tok-scope-a', {
        action: 'approve',
        [SENTINEL]: 'x',
      } as never),
      await surface.command('/decisions/dec-b-only/resolve', 'tok-cmd-throw', { action: 'approve' }),
      await surface.command('/decisions/dec-b-only/resolve', 'tok-cmd-reject', { action: 'approve' }),
      await surface.command('/decisions/dec-b-only/resolve', 'tok-cmd-bad-code', { action: 'approve' }),
    ]
    for (const res of checks) {
      expect(res.ok).toBe(false)
      expect(JSON.stringify(res)).not.toContain(SENTINEL)
    }
    const badCodeRes = checks[checks.length - 1]!
    if (!badCodeRes.ok) expect(badCodeRes.error.code).toBe('UNAVAILABLE')

    surface.dispose()
  })
})
