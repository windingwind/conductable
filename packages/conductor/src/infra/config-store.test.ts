import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EndpointRef, ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import type { ProviderInstanceId } from '@conductable/api-v1/session'
import { describe, expect, it } from 'vitest'
import { openConductorConfigStore, resolveConductorDbPath } from './config-store.js'

const DSH_PID = 'provider-dsh:local' as ProviderInstanceId
const TOP_P = 'tpl:team-two-level-conductor:top_conductor' as ParticipantId
const SUB_P = 'tpl:team-two-level-conductor:sub_conductor' as ParticipantId
const TEAM_SCOPE = 'team' as ScopeId
const DELIVERY_SCOPE = 'delivery' as ScopeId

describe('conductor SQLite config store (ADR-0005, PI-06)', () => {
  it('persists enabled state, upserted/adjusted bindings, and exclusions across reopen with 0600 permissions', () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-conductor-store-'))
    const dbPath = join(dir, 'conductor.sqlite')
    try {
      const store1 = openConductorConfigStore(dbPath)
      expect(statSync(dbPath).mode & 0o777).toBe(0o600)
      expect(store1.getConfig()).toEqual({
        enabled: true,
        bindings: [],
        excludedParticipantIds: [],
      })

      store1.upsertBinding({
        participantId: TOP_P,
        providerInstanceId: DSH_PID,
        endpointRef: `${DSH_PID}:top-1` as EndpointRef,
        scopeId: TEAM_SCOPE,
        title: 'Top v1',
      })
      store1.upsertBinding({
        participantId: TOP_P,
        providerInstanceId: DSH_PID,
        endpointRef: `${DSH_PID}:top-1` as EndpointRef,
        scopeId: TEAM_SCOPE,
        title: 'Top v2',
      })
      store1.removeBinding(SUB_P)
      store1.setEnabled(false)
      store1.close()

      const store2 = openConductorConfigStore(dbPath)
      expect(store2.getConfig()).toEqual({
        enabled: false,
        bindings: [
          {
            participantId: TOP_P,
            providerInstanceId: DSH_PID,
            endpointRef: `${DSH_PID}:top-1` as EndpointRef,
            scopeId: TEAM_SCOPE,
            title: 'Top v2',
          },
        ],
        excludedParticipantIds: [SUB_P],
      })

      // Re-upserting an excluded participant clears its exclusion.
      store2.upsertBinding({
        participantId: SUB_P,
        providerInstanceId: DSH_PID,
        scopeId: DELIVERY_SCOPE,
      })
      store2.setEnabled(true)
      expect(store2.getConfig().enabled).toBe(true)
      expect(store2.getConfig().excludedParticipantIds).toEqual([])
      expect(store2.getConfig().bindings.map(b => b.participantId)).toEqual([SUB_P, TOP_P])
      store2.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects non-serializable or unknown-key bindings', () => {
    const store = openConductorConfigStore(':memory:')
    try {
      expect(() =>
        store.upsertBinding({
          participantId: TOP_P,
          providerInstanceId: DSH_PID,
          scopeId: TEAM_SCOPE,
          client: { check: () => ({ ok: true }) },
        } as never),
      ).toThrow(/INVALID/)
    } finally {
      store.close()
    }
  })

  it('resolves profile-scoped DB path safely and rejects path traversal', () => {
    const fakeCtx = {
      get: (key: string) => {
        if (key === 'profileContext') return { name: 'default', home: '/tmp/dsh-home' }
        if (key === 'dshPath') return (...segs: string[]) => join('/tmp/dsh-home', ...segs)
        return undefined
      },
    }
    const okRes = resolveConductorDbPath(fakeCtx)
    expect(okRes).toEqual({
      ok: true,
      dbPath: '/tmp/dsh-home/data/profiles/default/conductable-conductor/conductor.sqlite',
    })

    const badProfileCtx = {
      get: (key: string) => {
        if (key === 'profileContext') return { name: '../escape', home: '/tmp/dsh-home' }
        if (key === 'dshPath') return (...segs: string[]) => join('/tmp/dsh-home', ...segs)
        return undefined
      },
    }
    const badRes = resolveConductorDbPath(badProfileCtx)
    expect(badRes.ok).toBe(false)

    const escapingPathCtx = {
      get: (key: string) => {
        if (key === 'profileContext') return { name: 'default', home: '/tmp/dsh-home' }
        if (key === 'dshPath') return () => '/tmp/elsewhere/conductor.sqlite'
        return undefined
      },
    }
    expect(resolveConductorDbPath(escapingPathCtx).ok).toBe(false)
  })
})
