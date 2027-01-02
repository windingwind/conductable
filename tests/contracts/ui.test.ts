/**
 * Contract tests for `@conductable/ui` read-only UI projection and authorized remote surface
 * (`R06`, `EXT-02`, `E06`, ADR-0009).
 */
import { describe, expect, it } from 'vitest'
import { ok, type ConductableErrorV1 } from '../../packages/api-v1/src/common/index.js'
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
})
