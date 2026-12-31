/**
 * P0-D (remote) real-host probe (spec pp.23, 29; docs/lanes/L4-provider-dsh.md).
 *
 * Runs inside the unmodified pinned DSH 0.4.1-alpha.1 host to verify:
 * - default loopback binding and unauthenticated HTTP rejection (401)
 * - launch-token exchange (303 + signed Cookie; invalid token rejected)
 * - two bound non-owner clients with scoped read/write via `ctx.remoteAccess`
 * - cross-scope rejection (`no-allow`), revocation (`invalidate` + `peer.dispose` -> `gateway/peer-disposed`), and reconnect.
 */
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createIsolatedDshHost,
  getDshVersion,
  type IsolatedDshHost,
} from '../support/index.js'
import { waitForProbeTrace, writeProbePlugin, writeRedactedTraceFixture } from './probe-plugin.js'

const P0_D_REMOTE_PLUGIN_CODE = `
import { appendFileSync } from 'node:fs'

export const name = 'conductable-p0-d-remote-probe'
export const inject = ['remoteAccess', 'typertGateway', 'connection']

function record(tracePath, event, data = {}) {
  appendFileSync(tracePath, JSON.stringify({ ts: new Date().toISOString(), event, ...data }) + '\\n')
}

export function apply(ctx) {
  const tracePath = process.env.CONDUCTABLE_PROBE_TRACE
  if (!tracePath) return

  const runProbe = async () => {
    try {
      const READ = 'conductableProbe/read'
      const WRITE = 'conductableProbe/write'
      const scopeRole = { name: 'conductable:scope-rw', resource: 'session', actions: [READ, WRITE] }

      const grants = new Map([
        ['client-a', [{ role: scopeRole, resource: { kind: 'session', id: 'scope-a' } }]],
        ['client-b', [{ role: scopeRole, resource: { kind: 'session', id: 'scope-b' } }]],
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

      const check = (principal, action, sessionId) =>
        ctx.remoteAccess.decide({
          principal,
          action,
          resources: [{ kind: 'session', id: sessionId }],
        })

      // 1. Authorized in-scope read/write for both clients
      const aReadOwn = check(principalA, READ, 'scope-a')
      const aWriteOwn = check(principalA, WRITE, 'scope-a')
      const bReadOwn = check(principalB, READ, 'scope-b')
      const bWriteOwn = check(principalB, WRITE, 'scope-b')
      record(tracePath, 'p0-d/in-scope', { aReadOwn, aWriteOwn, bReadOwn, bWriteOwn })

      // 2. Cross-scope rejection
      const aReadB = check(principalA, READ, 'scope-b')
      const aWriteB = check(principalA, WRITE, 'scope-b')
      const bReadA = check(principalB, READ, 'scope-a')
      record(tracePath, 'p0-d/cross-scope-denied', { aReadB, aWriteB, bReadA })

      // 3. Revocation: remove grant + invalidate + dispose peer
      grants.delete('client-a')
      ctx.remoteAccess.invalidate(principalA)
      const aReadAfterRevoke = check(principalA, READ, 'scope-a')
      const snapshotAfterRevoke = ctx.remoteAccess.snapshotFor(principalA)

      await peerA.dispose()
      let disposedPeerCode = null
      try {
        await ctx.typertGateway.invoke({ peer: peerA, namespace: 'session', method: 'list', args: {} })
      } catch (err) {
        disposedPeerCode = err?.code ?? String(err)
      }
      record(tracePath, 'p0-d/revocation', {
        aReadAfterRevoke,
        snapshotGrantCount: Array.isArray(snapshotAfterRevoke.grants) ? snapshotAfterRevoke.grants.length : -1,
        disposedPeerCode,
      })

      // 4. Reconnect: re-issue grant + invalidate + fresh Peer
      grants.set('client-a', [{ role: scopeRole, resource: { kind: 'session', id: 'scope-a' } }])
      ctx.remoteAccess.invalidate(principalA)
      const peerA2 = ctx.connection.createPeer({ principal: principalA })
      const aReadAfterReconnect = check(principalA, READ, 'scope-a')
      const snapshotAfterReconnect = ctx.remoteAccess.snapshotFor(principalA)
      record(tracePath, 'p0-d/reconnect', {
        aReadAfterReconnect,
        reconnectedPeerActive: Boolean(peerA2),
        snapshotGrantCount: Array.isArray(snapshotAfterReconnect.grants) ? snapshotAfterReconnect.grants.length : -1,
      })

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

describe('P0-D (remote): DSH remoteAccess, loopback auth, cross-scope rejection, revocation, reconnect', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
  })

  it('proves loopback HTTP auth and remoteAccess multi-client scope/revocation/reconnect on pinned DSH 0.4.1-alpha.1', async () => {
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

    // Verify default loopback binding and HTTP token fence on the live web listener.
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

    const inScope = events.find((e) => e.event === 'p0-d/in-scope')
    expect(inScope?.aReadOwn).toEqual({ kind: 'allow' })
    expect(inScope?.aWriteOwn).toEqual({ kind: 'allow' })
    expect(inScope?.bReadOwn).toEqual({ kind: 'allow' })
    expect(inScope?.bWriteOwn).toEqual({ kind: 'allow' })

    const crossScope = events.find((e) => e.event === 'p0-d/cross-scope-denied')
    expect(crossScope?.aReadB).toEqual({ kind: 'deny', reason: 'no-allow' })
    expect(crossScope?.aWriteB).toEqual({ kind: 'deny', reason: 'no-allow' })
    expect(crossScope?.bReadA).toEqual({ kind: 'deny', reason: 'no-allow' })

    const revocation = events.find((e) => e.event === 'p0-d/revocation')
    expect(revocation?.aReadAfterRevoke).toEqual({ kind: 'deny', reason: 'no-allow' })
    expect(revocation?.snapshotGrantCount).toBe(0)
    expect(revocation?.disposedPeerCode).toBe('gateway/peer-disposed')

    const reconnect = events.find((e) => e.event === 'p0-d/reconnect')
    expect(reconnect?.aReadAfterReconnect).toEqual({ kind: 'allow' })
    expect(reconnect?.reconnectedPeerActive).toBe(true)
    expect(reconnect?.snapshotGrantCount).toBe(1)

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
