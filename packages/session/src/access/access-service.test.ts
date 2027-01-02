/**
 * Unit tests for `AccessServiceV1` (ADR-0007 §3-5, §9) and `FileOwnerSecretStore` (mode 0600).
 */
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AuthorityAdapterV1, IngressId } from '@conductable/api-v1/access'
import { conductableError, fail, ok } from '@conductable/api-v1/common'
import { asDecisionId, type CoordinationClientV1 } from '@conductable/api-v1/coordination'
import type { BindingId, EndpointRef, ParticipantId } from '@conductable/api-v1/organization'
import { createAccessService } from './access-service.js'
import { FileOwnerSecretStore } from './owner-secret.js'

const INGRESS_MCP = 'agent-tools-mcp' as IngressId
const INGRESS_CH = 'channel-telegram' as IngressId
const INGRESS_HOST = 'dsh-native' as IngressId
const BINDING_1 = 'bind-1' as BindingId
const PARTICIPANT_1 = 'part-1' as ParticipantId
const ENDPOINT_1 = 'ep-1' as EndpointRef

describe('AccessServiceV1', () => {
  it('persists a random local owner secret with mode 0600 and authenticates only localOwner when authority is absent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-owner-secret-'))
    try {
      const secretPath = join(dir, 'owner.secret')
      const store = new FileOwnerSecretStore(secretPath)
      const access = createAccessService({ ownerSecretStore: store })
      const secret = access.getOwnerSecret()
      expect(secret.length).toBeGreaterThanOrEqual(32)
      expect(statSync(secretPath).mode & 0o777).toBe(0o600)

      // Wrong secret rejected with FORBIDDEN without echoing the candidate secret.
      const wrong = await access.authenticate({ kind: 'localOwner', secret: 'WRONG_SENTINEL_SECRET' })
      expect(wrong.ok).toBe(false)
      if (!wrong.ok) {
        expect(wrong.error.code).toBe('FORBIDDEN')
        expect(JSON.stringify(wrong.error)).not.toContain('WRONG_SENTINEL_SECRET')
      }

      // Valid local owner authenticates even without AuthorityAdapterV1.
      const valid = await access.authenticate({ kind: 'localOwner', secret })
      expect(valid.ok).toBe(true)

      // Ingress credentials return UNAVAILABLE when no authority adapter is registered.
      const ext = await access.authenticate({ kind: 'endpointBinding', ingressId: INGRESS_MCP, token: 'tok-1' })
      expect(ext.ok).toBe(false)
      if (!ext.ok) expect(ext.error.code).toBe('UNAVAILABLE')

      access.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('tightens mode 0600 and replaces pre-existing short or empty owner.secret files so localOwner authenticates', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-owner-secret-repair-'))
    try {
      // Minor 1: pre-existing short file with mode 0644 -> tightened to 0600 and replaced with 256-bit secret.
      const shortPath = join(dir, 'short.secret')
      writeFileSync(shortPath, 'abc\n', { encoding: 'utf8', mode: 0o644 })
      chmodSync(shortPath, 0o644)
      const access1 = createAccessService({ ownerSecretStore: new FileOwnerSecretStore(shortPath) })
      const secret1 = access1.getOwnerSecret()
      expect(secret1).not.toBe('abc')
      expect(secret1.length).toBeGreaterThanOrEqual(32)
      expect(statSync(shortPath).mode & 0o777).toBe(0o600)
      expect((await access1.authenticate({ kind: 'localOwner', secret: secret1 })).ok).toBe(true)
      access1.dispose()

      // Minor 2: pre-existing empty file -> recovered with a valid secret so localOwner authenticates.
      const emptyPath = join(dir, 'empty.secret')
      writeFileSync(emptyPath, '', { encoding: 'utf8', mode: 0o644 })
      chmodSync(emptyPath, 0o644)
      const access2 = createAccessService({ ownerSecretStore: new FileOwnerSecretStore(emptyPath) })
      const secret2 = access2.getOwnerSecret()
      expect(secret2.length).toBeGreaterThanOrEqual(32)
      expect(statSync(emptyPath).mode & 0o777).toBe(0o600)
      expect((await access2.authenticate({ kind: 'localOwner', secret: secret2 })).ok).toBe(true)
      access2.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('authenticates endpointBinding, channelIdentity, and hostCall credentials and invalidates on revocation or epoch change', async () => {
    const access = createAccessService()
    let activeEpoch = 1
    let invalidateCb: ((id: BindingId) => void) | null = null
    const authority: AuthorityAdapterV1 = {
      resolveBinding: async verified =>
        verified.epoch !== undefined && verified.epoch !== activeEpoch
          ? { ok: false, error: { code: 'FORBIDDEN', message: 'epoch mismatch' } }
          : ok({ bindingId: BINDING_1, participantId: PARTICIPANT_1, epoch: activeEpoch }),
      isBindingActive: (bindingId, epoch) => bindingId === BINDING_1 && epoch === activeEpoch,
      ownerParticipant: () => undefined,
      authorize: async () => ok(undefined),
      onBindingInvalidated: listener => {
        invalidateCb = listener
        return () => { invalidateCb = null }
      },
    }

    const dAuth = access.register('authority', authority)
    const dMcp = access.register('ingress', {
      id: INGRESS_MCP,
      accepts: ['endpointBinding'],
      verify: async cred => (cred.kind === 'endpointBinding' && cred.token === 'good-tok' ? { endpointRef: ENDPOINT_1, epoch: 1 } : undefined),
    })
    const dCh = access.register('ingress', {
      id: INGRESS_CH,
      accepts: ['channelIdentity'],
      verify: async cred => (cred.kind === 'channelIdentity' && cred.assertion === 'tg-ok' ? { endpointRef: ENDPOINT_1 } : undefined),
    })
    const dHost = access.register('ingress', {
      id: INGRESS_HOST,
      accepts: ['hostCall'],
      verify: async cred => (cred.kind === 'hostCall' && cred.context === 'host-ctx' ? { endpointRef: ENDPOINT_1 } : undefined),
    })

    try {
      const c1 = await access.authenticate({ kind: 'endpointBinding', ingressId: INGRESS_MCP, token: 'good-tok' })
      const c2 = await access.authenticate({ kind: 'channelIdentity', ingressId: INGRESS_CH, assertion: 'tg-ok' })
      const c3 = await access.authenticate({ kind: 'hostCall', ingressId: INGRESS_HOST, context: 'host-ctx' })
      expect(c1.ok && c2.ok && c3.ok).toBe(true)
      if (!c1.ok || !c2.ok) throw new TypeError('expected ok clients')

      let invalidatedCount = 0
      c1.value.onInvalidated(() => { invalidatedCount += 1 })
      expect(c1.value.check().ok).toBe(true)

      // Epoch change causes check() to fail FORBIDDEN immediately.
      activeEpoch = 2
      const afterEpoch = c2.value.check()
      expect(afterEpoch.ok).toBe(false)
      if (!afterEpoch.ok) expect(afterEpoch.error.code).toBe('FORBIDDEN')

      // Revocation via onBindingInvalidated fires onInvalidated listeners and invalidates client.
      const trigger = invalidateCb as ((id: BindingId) => void) | null
      trigger?.(BINDING_1)
      expect(invalidatedCount).toBe(1)
      expect(c1.value.check().ok).toBe(false)
    } finally {
      dHost()
      dCh()
      dMcp()
      dAuth()
      access.dispose()
    }
  })

  it('propagates non-EEXIST filesystem errors from FileOwnerSecretStore instead of masking them', () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-owner-secret-ro-'))
    chmodSync(dir, 0o500)
    try {
      const store = new FileOwnerSecretStore(join(dir, 'owner.secret'))
      let caught: NodeJS.ErrnoException | undefined
      try {
        store.getOrCreateSecret()
      } catch (err) {
        caught = err as NodeJS.ErrnoException
      }
      expect(caught).toBeDefined()
      expect(caught?.code).toBe('EACCES')
    } finally {
      chmodSync(dir, 0o700)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('wires BoundClientV1.coordination view slot with UNAVAILABLE fallback, FORBIDDEN on invalidation, and registration lifecycle', async () => {
    const access = createAccessService()
    const secret = access.getOwnerSecret()
    try {
      const c1 = await access.authenticate({ kind: 'localOwner', secret })
      expect(c1.ok).toBe(true)
      if (!c1.ok) return
      expect(c1.value.coordination).toBeDefined()
      const unavail = await c1.value.coordination?.query('getDecision', { decisionId: asDecisionId('d1') })
      expect(unavail?.ok).toBe(false)
      if (unavail && !unavail.ok) expect(unavail.error.code).toBe('UNAVAILABLE')
      const unsub = c1.value.coordination?.subscribeDecisions({}, () => {})
      expect(typeof unsub).toBe('function')
      unsub?.()

      let openedCount = 0
      const disposeCoord = access.register('view', {
        kind: 'coordination',
        open: () => {
          openedCount += 1
          return {
            query: async () => ok({ items: [], total: 0 }),
            command: async () => ok({ replayed: false }),
            subscribe: () => () => {},
            subscribeDecisions: () => () => {},
          } as unknown as CoordinationClientV1
        },
      })
      const c2 = await access.authenticate({ kind: 'localOwner', secret })
      expect(c2.ok).toBe(true)
      expect(openedCount).toBe(1)
      if (c2.ok) {
        const res = await c2.value.coordination?.query('listPendingDecisions', {})
        expect(res?.ok).toBe(true)
      }
      disposeCoord()

      // After dispose(), client.coordination falls back to UNAVAILABLE for new clients and FORBIDDEN once invalidated.
      access.dispose()
      const afterDispose = await c1.value.coordination?.query('getDecision', { decisionId: asDecisionId('d1') })
      expect(afterDispose?.ok).toBe(false)
      if (afterDispose && !afterDispose.ok) expect(afterDispose.error.code).toBe('FORBIDDEN')
    } finally {
      access.dispose()
    }
  })

  it('exposes getAuthority() and notifies onAuthorityChanged() across register, unregister, reload, and dispose', () => {
    const access = createAccessService()
    const seen: Array<AuthorityAdapterV1 | undefined> = []
    try {
      expect(access.getAuthority?.()).toBeUndefined()
      const disposeSub = access.onAuthorityChanged?.(adapter => seen.push(adapter))
      expect(seen).toEqual([undefined])

      const a1 = createMinimalAuthorityStub()
      const d1 = access.register('authority', a1)
      expect(access.getAuthority?.()).toBe(a1)
      expect(seen).toEqual([undefined, a1])

      d1()
      expect(access.getAuthority?.()).toBeUndefined()
      expect(seen).toEqual([undefined, a1, undefined])

      const a2 = createMinimalAuthorityStub()
      access.register('authority', a2)
      expect(access.getAuthority?.()).toBe(a2)
      expect(seen).toEqual([undefined, a1, undefined, a2])

      access.dispose()
      expect(access.getAuthority?.()).toBeUndefined()
      expect(seen).toEqual([undefined, a1, undefined, a2, undefined])
      disposeSub?.()
    } finally {
      access.dispose()
    }
  })
})

function createMinimalAuthorityStub(): AuthorityAdapterV1 {
  return {
    resolveBinding: async () => fail(conductableError('NOT_FOUND', 'none')),
    isBindingActive: () => false,
    ownerParticipant: () => undefined,
    authorize: async () => ok(undefined),
    onBindingInvalidated: () => () => {},
  }
}
