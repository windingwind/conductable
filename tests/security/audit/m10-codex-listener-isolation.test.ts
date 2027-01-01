/**
 * Audit regression test for M10 (ported from `/audit/repro/probe/p2.mjs`).
 *
 * Verifies that a notification listener throwing mid-chunk on a multi-line stdout
 * frame does not trigger an uncaught exception, does not close the transport, and
 * does not drop subsequent frames in the same chunk or later chunks.
 */
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { CodexAppServerClient } from '../../../packages/provider-codex/src/index.js'

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 25))

describe('AUDIT-M10: Codex App Server client listener exception isolation', () => {
  it('AUDIT-M10: isolates a throwing listener mid-chunk without dropping subsequent frames or closing the client', async () => {
    const clientToServer = new PassThrough()
    const serverToClient = new PassThrough()
    const client = new CodexAppServerClient({
      transport: {
        stdin: clientToServer,
        stdout: serverToClient,
        close() {
          clientToServer.end()
          serverToClient.end()
        },
      },
      generation: 1,
    })

    const delivered: string[] = []
    const uncaught: Error[] = []
    const onUncaught = (err: Error): void => {
      uncaught.push(err)
    }
    process.on('uncaughtException', onUncaught)

    try {
      client.onNotification((ev) => {
        delivered.push(ev.notification.method)
        if (ev.notification.method === 'warning') {
          throw new RangeError('listener bug')
        }
      })

      serverToClient.write('{"method":"thread/started"}\n{"method":"warning"}\n{"method":"skills/changed"}\n')
      await tick()
      expect(delivered).toEqual(['thread/started', 'warning', 'skills/changed'])
      expect(client.isClosed).toBe(false)

      serverToClient.write('{"method":"thread/closed"}\n')
      await tick()
      expect(delivered).toEqual(['thread/started', 'warning', 'skills/changed', 'thread/closed'])
      expect(client.isClosed).toBe(false)
      expect(uncaught).toEqual([])
    } finally {
      process.off('uncaughtException', onUncaught)
      await client.dispose()
    }
  })
})
