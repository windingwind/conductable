import { describe, expect, it } from 'vitest'
import type { EndpointRef } from '../organization/types.js'
import {
  ACCESS_API_VERSION,
  ACCESS_SERVICE_KEY,
  REMOTE_UI_INGRESS_ID,
  createRemoteUiIngressVerifier,
  validateAccessCredential,
  type IngressId,
  type IngressVerifierV1,
} from './index.js'

const SECRET = 'SENTINEL_SECRET_VALUE_999'

describe('access credentials', () => {
  it('exports the access service key and contract version', () => {
    expect(ACCESS_SERVICE_KEY).toBe('conductableAccessV1')
    expect(ACCESS_API_VERSION).toMatch(/^1\.\d+\.\d+$/)
  })

  it('accepts each credential kind with exactly its fields', () => {
    const hostContext = { agent: { id: 'a1' } }
    for (const credential of [
      { kind: 'localOwner', secret: SECRET },
      { kind: 'endpointBinding', ingressId: 'agent-tools', token: SECRET },
      { kind: 'channelIdentity', ingressId: 'telegram', assertion: SECRET },
      { kind: 'hostCall', ingressId: 'agent-tools-dsh', context: hostContext },
      { kind: 'remoteUi', ingressId: REMOTE_UI_INGRESS_ID, token: SECRET },
    ]) {
      const result = validateAccessCredential(credential)
      expect(result.ok).toBe(true)
    }
    const host = validateAccessCredential({ kind: 'hostCall', ingressId: 'dsh', context: hostContext })
    if (host.ok && host.value.kind === 'hostCall') expect(host.value.context).toBe(hostContext)
  })

  it('rejects malformed credentials as INVALID without echoing secrets or unknown kinds', () => {
    for (const credential of [
      { kind: 'localOwner', secret: '' },
      { kind: 'localOwner', secret: SECRET, ingressId: 'x' },
      { kind: 'endpointBinding', token: SECRET },
      { kind: 'endpointBinding', ingressId: 'agent-tools', secret: SECRET },
      { kind: 'remoteUi', token: SECRET },
      { kind: 'remoteUi', ingressId: REMOTE_UI_INGRESS_ID, token: '' },
      { kind: 'remoteUi', ingressId: REMOTE_UI_INGRESS_ID, secret: SECRET },
      { kind: 'hostCall', ingressId: 'dsh' },
      { kind: SECRET, secret: SECRET },
      { kind: 'localOwner', secret: SECRET, [SECRET]: true },
      Object.create({ kind: 'localOwner', secret: SECRET }) as unknown,
      SECRET,
      null,
    ]) {
      const result = validateAccessCredential(credential)
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error.code).toBe('INVALID')
        expect(JSON.stringify(result.error)).not.toContain(SECRET)
      }
    }
  })

  it('builds a remoteUi ingress verifier that rejects wrong kinds, mismatched ingress ids, and unknown tokens', async () => {
    const endpointRef = 'ui:alice' as EndpointRef
    const verifier: IngressVerifierV1 = createRemoteUiIngressVerifier({
      verifyToken: (token) => (token === SECRET ? { endpointRef } : undefined),
    })

    expect(verifier.id).toBe(REMOTE_UI_INGRESS_ID)
    expect(verifier.accepts).toEqual(['remoteUi'])
    await expect(
      verifier.verify({ kind: 'remoteUi', ingressId: REMOTE_UI_INGRESS_ID, token: SECRET }),
    ).resolves.toEqual({ endpointRef })
    await expect(
      verifier.verify({ kind: 'remoteUi', ingressId: REMOTE_UI_INGRESS_ID, token: 'wrong-token' }),
    ).resolves.toBeUndefined()
    await expect(
      verifier.verify({ kind: 'remoteUi', ingressId: 'other-ui' as IngressId, token: SECRET }),
    ).resolves.toBeUndefined()
    await expect(
      verifier.verify({ kind: 'endpointBinding', ingressId: REMOTE_UI_INGRESS_ID, token: SECRET }),
    ).resolves.toBeUndefined()
  })
})
