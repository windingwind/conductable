/**
 * P0-D (remote) real-host probe (spec pp.23, 29; docs/lanes/L4-provider-dsh.md).
 *
 * Runs inside the unmodified pinned DSH 0.4.1-alpha.1 host to verify:
 * - default loopback binding and unauthenticated HTTP rejection (401)
 * - launch-token exchange (303 + signed Cookie; invalid token rejected)
 * - two bound non-owner peers executing real scoped read/write RPC calls through `ctx.typertGateway`
 * - cross-scope write rejection (`remote-access/denied`) leaving target state unchanged
 * - revocation (`invalidate` -> `remote-access/denied`, `peer.dispose` -> `gateway/peer-disposed`)
 * - reconnect with a fresh bound peer performing real write + read through `ctx.typertGateway`.
 */
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createIsolatedDshHost,
  getDshVersion,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import { waitForProbeTrace, writeProbePlugin, writeRedactedTraceFixture } from './probe-plugin.js'

const P0_D_REMOTE_PLUGIN_CODE = `
import { appendFileSync } from 'node:fs'

export const name = 'conductable-p0-d-remote-probe'
export const inject = ['remoteAccess', 'typert', 'typertGateway', 'connection']

function record(tracePath, event, data = {}) {
  appendFileSync(tracePath, JSON.stringify({ ts: new Date().toISOString(), event, ...data }) + '\\n')
}

export function apply(ctx) {
  const tracePath = process.env.CONDUCTABLE_PROBE_TRACE
  if (!tracePath) return

  const runProbe = async () => {
    try {
      const store = new Map()
      const service = {
        read(scopeId) {
          return store.get(scopeId) ?? ''
        },
        write(scopeId, value) {
          store.set(scopeId, value)
          return value
        },
      }
      service.typertRemote = Object.freeze({
        service,
        serviceKey: 'conductableRemoteProbe',
        namespace: 'conductableRemoteProbe',
      })
      ctx.provide('conductableRemoteProbe', service)
      ctx.set('conductableRemoteProbe', service)

      ctx.typert.resources.register('conductable-scope', { field: 'scopeId' })

      const stringCodec = (sym) => ({
        mode: 'strict',
        typeSymbol: sym,
        create: () => ({
          parse: (v) => { if (typeof v !== 'string') throw new TypeError('expected string'); return v },
          safeParse: (v) => (typeof v === 'string' ? { success: true, data: v } : { success: false, error: { issues: [{ message: 'expected string' }] } }),
        }),
      })
      ctx.typert.register({
        package: '@conductable/p0-d-remote-probe',
        face: 'host',
        schemas: [],
        model: { services: [], events: [], objects: [] },
        invocations: [
          {
            id: '@conductable/p0-d-remote-probe#conductableRemoteProbe/read',
            service: 'conductableRemoteProbe',
            namespace: 'conductableRemoteProbe',
            method: 'read',
            invocation: { kind: 'direct' },
            parameters: [
              { source: 'json', name: 'scopeId', wire: 'scopeId', codec: stringCodec('@conductable/p0-d#ScopeId') },
            ],
            result: stringCodec('@conductable/p0-d#Value'),
          },
          {
            id: '@conductable/p0-d-remote-probe#conductableRemoteProbe/write',
            service: 'conductableRemoteProbe',
            namespace: 'conductableRemoteProbe',
            method: 'write',
            invocation: { kind: 'direct' },
            parameters: [
              { source: 'json', name: 'scopeId', wire: 'scopeId', codec: stringCodec('@conductable/p0-d#ScopeId') },
              { source: 'json', name: 'value', wire: 'value', codec: stringCodec('@conductable/p0-d#Value') },
            ],
            result: stringCodec('@conductable/p0-d#Value'),
          },
        ],
      })

      const READ = 'conductableRemoteProbe/read'
      const WRITE = 'conductableRemoteProbe/write'
      const scopeRole = { name: 'conductable:scope-rw', resource: 'conductable-scope', actions: [READ, WRITE] }

      const grants = new Map([
        ['client-a', [{ role: scopeRole, resource: { kind: 'conductable-scope', id: 'scope-a' } }]],
        ['client-b', [{ role: scopeRole, resource: { kind: 'conductable-scope', id: 'scope-b' } }]],
      ])

      const disposePolicy = ctx.remoteAccess.registerPolicy('conductable-client', {
        bindings(principal) {
          return grants.get(principal.clientId) ?? []
        },
      })

      const principalA = { kind: 'conductable-client', clientId: 'client-a' }
      const principalB = { kind: 'conductable-client', clientId: 'client-b' }
      const peerA = ctx.connection.createPeer({ principal: principalA })
      const peerB = ctx.connection.createPeer({ principal: principalB })

      const rpc = (peer, method, args) =>
        ctx.typertGateway.invoke({ peer, namespace: 'conductableRemoteProbe', method, args })
      const rpcErrorCode = async (peer, method, args) => {
        try {
          await rpc(peer, method, args)
          return null
        } catch (err) {
          return err?.code ?? String(err)
        }
      }

      // 1. Real scoped write + read through each bound peer
      const aWrote = await rpc(peerA, 'write', { scopeId: 'scope-a', value: 'v-from-a' })
      const aRead = await rpc(peerA, 'read', { scopeId: 'scope-a' })
      const bWrote = await rpc(peerB, 'write', { scopeId: 'scope-b', value: 'v-from-b' })
      const bRead = await rpc(peerB, 'read', { scopeId: 'scope-b' })
      record(tracePath, 'p0-d/in-scope-rpc', { aWrote, aRead, bWrote, bRead })

      // 2. Cross-scope writes denied and target state left unchanged
      const aWriteBCode = await rpcErrorCode(peerA, 'write', { scopeId: 'scope-b', value: 'tampered-by-a' })
      const bWriteACode = await rpcErrorCode(peerB, 'write', { scopeId: 'scope-a', value: 'tampered-by-b' })
      const scopeBAfterDenied = await rpc(peerB, 'read', { scopeId: 'scope-b' })
      const scopeAAfterDenied = await rpc(peerA, 'read', { scopeId: 'scope-a' })
      record(tracePath, 'p0-d/cross-scope-denied', {
        aWriteBCode,
        bWriteACode,
        scopeBAfterDenied,
        scopeAAfterDenied,
      })

      // 3. Revocation: remove grant + invalidate -> denied; dispose peer -> gateway/peer-disposed
      grants.delete('client-a')
      ctx.remoteAccess.invalidate(principalA)
      const aReadAfterRevokeCode = await rpcErrorCode(peerA, 'read', { scopeId: 'scope-a' })
      await peerA.dispose()
      const disposedPeerCode = await rpcErrorCode(peerA, 'read', { scopeId: 'scope-a' })
      record(tracePath, 'p0-d/revocation', { aReadAfterRevokeCode, disposedPeerCode })

      // 4. Reconnect: re-issue grant + fresh bound peer performs real write + read
      grants.set('client-a', [{ role: scopeRole, resource: { kind: 'conductable-scope', id: 'scope-a' } }])
      ctx.remoteAccess.invalidate(principalA)
      const peerA2 = ctx.connection.createPeer({ principal: principalA })
      const a2Wrote = await rpc(peerA2, 'write', { scopeId: 'scope-a', value: 'v-after-reconnect' })
      const a2Read = await rpc(peerA2, 'read', { scopeId: 'scope-a' })
      record(tracePath, 'p0-d/reconnect-rpc', { a2Wrote, a2Read })

      await peerA2.dispose()
      await peerB.dispose()
      disposePolicy()
      record(tracePath, 'probe/done', { ok: true })
    } catch (err) {
      record(tracePath, 'probe/error', {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      })
    }
  }

  ctx.effect(() => {
    const timer = setTimeout(() => { void runProbe() }, 50)
    return () => { clearTimeout(timer) }
  })
}
`

describe('P0-D (remote): DSH remoteAccess, loopback auth, two-peer RPC, revocation, reconnect', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
  })

  it('proves loopback HTTP auth and two-peer scoped read/write, cross-scope denial, revocation, and reconnect on pinned DSH 0.4.1-alpha.1', async () => {
    const version = getDshVersion()
    const host = await createIsolatedDshHost({ prefix: 'p0-d-remote' })
    hosts.push(host)

    const tracePath = join(host.homeDir, 'p0-d-remote-trace.jsonl')
    const pluginDir = writeProbePlugin(host.homeDir, {
      dirName: 'p0-d-remote-plugin',
      pkgName: 'conductable-p0-d-remote-probe',
      id: 'conductable-p0-d-remote-probe',
      code: P0_D_REMOTE_PLUGIN_CODE,
    })

    await host.pluginAdd(pluginDir)
    const booted = await host.boot({
      extraEnv: { CONDUCTABLE_PROBE_TRACE: tracePath },
    })

    expect(booted.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(booted.token).toBeTruthy()
    const baseUrl = booted.baseUrl ?? ''
    const token = booted.token ?? ''

    const unauthRes = await fetch(`${baseUrl}/api/session/list`, { method: 'POST', body: '{}' })
    expect(unauthRes.status).toBe(401)

    const badTokenRes = await fetch(`${baseUrl}/?token=invalid-token-probe`, { redirect: 'manual' })
    expect(badTokenRes.status).toBe(401)

    const goodTokenRes = await fetch(`${baseUrl}/?token=${encodeURIComponent(token)}`, {
      redirect: 'manual',
    })
    expect(goodTokenRes.status).toBe(303)
    expect(goodTokenRes.headers.get('set-cookie')).toBeTruthy()

    const events = await waitForProbeTrace(tracePath, 20_000)
    await booted.shutdown()

    expect(events.find((e) => e.event === 'probe/error')).toBeUndefined()
    expect(events.find((e) => e.event === 'probe/done')?.ok).toBe(true)

    const inScope = events.find((e) => e.event === 'p0-d/in-scope-rpc')
    expect(inScope?.aWrote).toBe('v-from-a')
    expect(inScope?.aRead).toBe('v-from-a')
    expect(inScope?.bWrote).toBe('v-from-b')
    expect(inScope?.bRead).toBe('v-from-b')

    const crossScope = events.find((e) => e.event === 'p0-d/cross-scope-denied')
    expect(crossScope?.aWriteBCode).toBe('remote-access/denied')
    expect(crossScope?.bWriteACode).toBe('remote-access/denied')
    expect(crossScope?.scopeBAfterDenied).toBe('v-from-b')
    expect(crossScope?.scopeAAfterDenied).toBe('v-from-a')

    const revocation = events.find((e) => e.event === 'p0-d/revocation')
    expect(revocation?.aReadAfterRevokeCode).toBe('remote-access/denied')
    expect(revocation?.disposedPeerCode).toBe('gateway/peer-disposed')

    const reconnect = events.find((e) => e.event === 'p0-d/reconnect-rpc')
    expect(reconnect?.a2Wrote).toBe('v-after-reconnect')
    expect(reconnect?.a2Read).toBe('v-after-reconnect')

    const fullTrace = [
      {
        ts: new Date().toISOString(),
        event: 'p0-d/http-auth',
        loopbackOnly: true,
        unauthStatus: unauthRes.status,
        badTokenStatus: badTokenRes.status,
        goodTokenStatus: goodTokenRes.status,
        issuedCookie: Boolean(goodTokenRes.headers.get('set-cookie')),
      },
      ...events,
    ]
    writeRedactedTraceFixture(version, 'p0-d-remote', fullTrace)
  }, 45_000)
})
