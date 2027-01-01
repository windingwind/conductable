/**
 * Audit regression test for M11 (ported from `/audit/repro/probe/p1.mjs` case b).
 *
 * Verifies that when an implicit `create()` fails during the `initialize` JSON-RPC
 * handshake, the provider closes the failed transport, does not get stuck on the
 * failed client, spawns a fresh transport on the next `create()`, and then reports
 * available capabilities.
 */
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { asRequestId } from '../../../packages/api-v1/src/common/index.js'
import { asProviderInstanceId } from '../../../packages/api-v1/src/session/index.js'
import {
  CodexRuntimeProvider,
  type CodexTransport,
} from '../../../packages/provider-codex/src/index.js'

interface JsonRpcLine {
  readonly id?: string | number
  readonly method?: string
}

function makeHandshakeTransport(
  failInitialize: boolean,
  onClose?: () => void,
): CodexTransport {
  const clientToServer = new PassThrough()
  const serverToClient = new PassThrough()
  let buffer = ''

  const send = (msg: Record<string, unknown>): void => {
    serverToClient.write(`${JSON.stringify(msg)}\n`)
  }

  clientToServer.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8')
    let idx = buffer.indexOf('\n')
    while (idx >= 0) {
      const line = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 1)
      idx = buffer.indexOf('\n')
      if (line.length === 0) continue
      const msg = JSON.parse(line) as JsonRpcLine
      if (msg.method === 'initialize') {
        if (failInitialize) {
          send({ id: msg.id, error: { code: -32603, message: 'init boom' } })
        } else {
          send({ id: msg.id, result: { userAgent: 'audit-fake' } })
        }
      } else if (msg.method === 'thread/start') {
        send({
          id: msg.id,
          result: { thread: { id: 't-recovered', cwd: '/w', status: { type: 'idle' }, name: null, turns: [] } },
        })
      } else if (msg.id !== undefined && msg.method !== undefined) {
        send({ id: msg.id, result: {} })
      }
    }
  })

  return {
    stdin: clientToServer,
    stdout: serverToClient,
    close() {
      onClose?.()
      clientToServer.end()
      serverToClient.end()
    },
  }
}

describe('AUDIT-M11: Codex provider recovery after initialize handshake failure', () => {
  it('AUDIT-M11: closes failed initialize transport on implicit create() and spawns a fresh transport on retry', async () => {
    let spawns = 0
    let firstClosed = false
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:audit-m11'),
      createTransport: () => {
        spawns += 1
        const isFirst = spawns === 1
        return makeHandshakeTransport(isFirst, isFirst ? () => { firstClosed = true } : undefined)
      },
    })

    try {
      const first = await provider.create({ requestId: asRequestId('audit-m11-c1') })
      expect(first.status).toBe('rejected')
      expect(spawns).toBe(1)
      expect(firstClosed).toBe(true)

      const second = await provider.create({ requestId: asRequestId('audit-m11-c2') })
      expect(second.status).toBe('accepted')
      expect(spawns).toBe(2)

      const caps = await provider.capabilities()
      expect(caps.capabilities['session.create']?.available).toBe(true)
    } finally {
      await provider.dispose()
    }
  })
})
