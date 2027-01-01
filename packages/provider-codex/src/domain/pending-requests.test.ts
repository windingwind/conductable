/**
 * Unit tests for Codex pending request digesting, lossless wire ID encoding,
 * question-ID answer mapping, and permission-broadening refusal.
 */
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { canonicalJson, nowIsoTimestamp } from '@conductable/api-v1/common'
import { asProviderInstanceId } from '@conductable/api-v1/session'
import type { ServerRequest } from '../infra/protocol/ServerRequest.js'
import {
  computeActionDigest,
  encodeWireRequestId,
  mapDecisionToCodexResponse,
  mapServerRequestToPending,
} from './pending-requests.js'

const PROVIDER_ID = asProviderInstanceId('codex:test')
const NOW = nowIsoTimestamp()

describe('pending-requests', () => {
  it('computes stable digests independent of key order and changes on payload or incarnation change', () => {
    const d1 = computeActionDigest('item/commandExecution/requestApproval', { a: 1, b: 'ls' }, 'inc-1')
    const d2 = computeActionDigest('item/commandExecution/requestApproval', { b: 'ls', a: 1 }, 'inc-1')
    const d3 = computeActionDigest('item/commandExecution/requestApproval', { b: 'rm', a: 1 }, 'inc-1')
    const d4 = computeActionDigest('item/commandExecution/requestApproval', { a: 1, b: 'ls' }, 'inc-2')

    expect(d1).toBe(d2)
    expect(d1).not.toBe(d3)
    expect(d1).not.toBe(d4)

    // Matches api-v1 RFC 8785 canonicalJson (UTF-16 code-unit order: 'B' precedes 'a').
    const params = { a: 1, B: 2 }
    const expectedHash = createHash('sha256')
      .update(canonicalJson({ incarnationId: 'inc-1', method: 'm', params }))
      .digest('hex')
    expect(computeActionDigest('m', params, 'inc-1')).toBe(`sha256:${expectedHash}`)

    // Preserves own JSON keys named "__proto__" without mutating intermediate object prototypes.
    const protoParams = JSON.parse('{"arguments":{"__proto__":{"value":true}}}') as Record<string, unknown>
    const expectedProtoHash = createHash('sha256')
      .update(canonicalJson({ incarnationId: 'inc-1', method: 'm', params: protoParams as never }))
      .digest('hex')
    expect(computeActionDigest('m', protoParams, 'inc-1')).toBe(`sha256:${expectedProtoHash}`)
  })

  it('losslessly distinguishes numeric and string wire RequestIds (B1)', () => {
    expect(encodeWireRequestId(42)).toBe('42')
    expect(encodeWireRequestId('42')).toBe('"42"')
    expect(encodeWireRequestId(42)).not.toBe(encodeWireRequestId('42'))
  })

  it('maps mcpServer/elicitation/request and rejects invalid decision actions', () => {
    const req: ServerRequest = {
      id: 7,
      method: 'mcpServer/elicitation/request',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        serverName: 'conductable',
        environmentId: null,
        mode: 'form',
        _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'conductable_send_message' },
        message: 'Allow conductable_send_message?',
        requestedSchema: { type: 'object', properties: {} },
      },
    }

    const tracked = mapServerRequestToPending(PROVIDER_ID, 4, req, NOW, 'inc-1')
    expect(tracked.wireId).toBe(7)
    expect(tracked.pending.nativeRequestId).toBe('7')
    expect(tracked.pending.detail).toMatchObject({
      method: 'mcpServer/elicitation/request',
      serverName: 'conductable',
      toolName: 'conductable_send_message',
      approvalKind: 'mcp_tool_call',
    })

    expect(mapDecisionToCodexResponse(tracked, { action: 'approve' })).toEqual({
      ok: true,
      response: { action: 'accept', content: {}, _meta: null },
    })
    expect(mapDecisionToCodexResponse(tracked, { action: 'deny' })).toEqual({
      ok: true,
      response: { action: 'decline', content: null, _meta: null },
    })
    const bad = mapDecisionToCodexResponse(tracked, { action: 'answer', answer: 'yes' })
    expect(bad.ok).toBe(false)
  })

  it('keys question answers by actual question ID and refuses permission broadening (M5)', () => {
    const qReq: ServerRequest = {
      id: 'q-1',
      method: 'item/tool/requestUserInput',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'item-1',
        isBlocking: true,
        autoResolutionMs: null,
        questions: [{ id: 'color', header: 'Color', question: 'Pick one', isOther: false, isSecret: false, options: null }],
      },
    }
    const qTracked = mapServerRequestToPending(PROVIDER_ID, 1, qReq, NOW)
    expect(mapDecisionToCodexResponse(qTracked, { action: 'answer', answer: 'blue' })).toEqual({
      ok: true,
      response: { answers: { color: { answers: ['blue'] } } },
    })
    expect(mapDecisionToCodexResponse(qTracked, { action: 'approve' }).ok).toBe(false)

    const permReq: ServerRequest = {
      id: 9,
      method: 'item/permissions/requestApproval',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'item-2',
        environmentId: null,
        startedAtMs: 0,
        cwd: '/tmp',
        reason: 'network access',
        permissions: { network: null, fileSystem: null },
      },
    }
    const permTracked = mapServerRequestToPending(PROVIDER_ID, 1, permReq, NOW)
    const approvePerm = mapDecisionToCodexResponse(permTracked, { action: 'approve' })
    expect(approvePerm.ok).toBe(false)
    if (!approvePerm.ok) expect(approvePerm.error.code).toBe('UNSUPPORTED')
    expect(mapDecisionToCodexResponse(permTracked, { action: 'deny' })).toEqual({
      ok: true,
      response: { permissions: {}, scope: 'turn' },
    })
  })
})
