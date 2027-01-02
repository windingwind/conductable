/**
 * Unit tests for Codex pending request digesting, lossless wire ID encoding,
 * question-ID answer mapping, and permission-broadening refusal.
 */
import { describe, expect, it } from 'vitest'
import {
  computeActionDigest as computeSharedActionDigest,
  nowIsoTimestamp,
  type JsonValue,
} from '@conductable/api-v1/common'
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
  it('computes stable digests via shared @conductable/api-v1/common computeActionDigest and changes on payload or incarnation change', async () => {
    const d1 = await computeActionDigest('item/commandExecution/requestApproval', { a: 1, b: 'ls' }, 'inc-1')
    const d2 = await computeActionDigest('item/commandExecution/requestApproval', { b: 'ls', a: 1 }, 'inc-1')
    const d3 = await computeActionDigest('item/commandExecution/requestApproval', { b: 'rm', a: 1 }, 'inc-1')
    const d4 = await computeActionDigest('item/commandExecution/requestApproval', { a: 1, b: 'ls' }, 'inc-2')

    expect(d1).toBe(d2)
    expect(d1).not.toBe(d3)
    expect(d1).not.toBe(d4)

    // Matches shared @conductable/api-v1/common computeActionDigest for RFC 8785 §3.2.3 key ordering
    // ('\r' < '1' < 'A' < 'a' < '\u0080' < '€' < '😀' < '\ufb33').
    const rfc8785ParamsA: JsonValue = {
      '\ufb33': 'hebrew-presentation',
      '😀': 'grinning-face',
      '€': 'euro',
      '\u0080': 'control',
      a: 'lower',
      A: 'upper',
      '1': 'digit',
      '\r': 'cr',
    }
    const rfc8785ParamsB: JsonValue = {
      '\r': 'cr',
      '1': 'digit',
      A: 'upper',
      a: 'lower',
      '\u0080': 'control',
      '€': 'euro',
      '😀': 'grinning-face',
      '\ufb33': 'hebrew-presentation',
    }
    const expectedRfc8785 = await computeSharedActionDigest({
      incarnationId: 'inc-1',
      method: 'm',
      params: rfc8785ParamsB,
    })
    expect(await computeActionDigest('m', rfc8785ParamsA, 'inc-1')).toBe(expectedRfc8785)
    expect(await computeActionDigest('m', rfc8785ParamsB, 'inc-1')).toBe(expectedRfc8785)

    // Preserves own JSON keys named "__proto__" without mutating intermediate object prototypes.
    const protoParams = JSON.parse('{"arguments":{"__proto__":{"value":true}}}') as JsonValue
    const expectedProtoHash = await computeSharedActionDigest({
      incarnationId: 'inc-1',
      method: 'm',
      params: protoParams,
    })
    expect(await computeActionDigest('m', protoParams, 'inc-1')).toBe(expectedProtoHash)

    // Rejects non-finite numbers (NaN, Infinity, -Infinity) loudly with RangeError instead of nulling them.
    await expect(computeActionDigest('m', { count: Number.NaN }, 'inc-1')).rejects.toThrow(RangeError)
    await expect(computeActionDigest('m', { nested: [1, Number.POSITIVE_INFINITY] }, 'inc-1')).rejects.toThrow(RangeError)
    await expect(computeActionDigest('m', Number.NEGATIVE_INFINITY, 'inc-1')).rejects.toThrow(RangeError)

    // mapServerRequestToPending delegates directly to shared computeActionDigest for RFC 8785 keys and rejects NaN.
    const rfc8785Req = {
      id: 11,
      method: 'mcpServer/elicitation/request',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        serverName: 'conductable',
        environmentId: null,
        mode: 'form',
        message: 'Allow?',
        requestedSchema: { type: 'object', properties: {} },
        _meta: { tool_params: rfc8785ParamsA },
      },
    } as unknown as ServerRequest
    const rfc8785Tracked = await mapServerRequestToPending(PROVIDER_ID, 2, rfc8785Req, NOW, 'inc-1')
    expect(rfc8785Tracked.pending.actionDigest).toBe(
      await computeSharedActionDigest({
        incarnationId: 'inc-1',
        method: rfc8785Req.method,
        params: rfc8785Req.params as unknown as JsonValue,
      }),
    )

    const nanReq = {
      ...rfc8785Req,
      id: 12,
      params: { ...(rfc8785Req.params as Record<string, unknown>), _meta: { bad: Number.NaN } },
    } as unknown as ServerRequest
    await expect(mapServerRequestToPending(PROVIDER_ID, 2, nanReq, NOW, 'inc-1')).rejects.toThrow(RangeError)
  })

  it('losslessly distinguishes numeric and string wire RequestIds (B1)', () => {
    expect(encodeWireRequestId(42)).toBe('42')
    expect(encodeWireRequestId('42')).toBe('"42"')
    expect(encodeWireRequestId(42)).not.toBe(encodeWireRequestId('42'))
  })

  it('maps mcpServer/elicitation/request and rejects invalid decision actions', async () => {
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

    const tracked = await mapServerRequestToPending(PROVIDER_ID, 4, req, NOW, 'inc-1')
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

  it('keys question answers by actual question ID and refuses permission broadening (M5)', async () => {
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
    const qTracked = await mapServerRequestToPending(PROVIDER_ID, 1, qReq, NOW)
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
    const permTracked = await mapServerRequestToPending(PROVIDER_ID, 1, permReq, NOW)
    const approvePerm = mapDecisionToCodexResponse(permTracked, { action: 'approve' })
    expect(approvePerm.ok).toBe(false)
    if (!approvePerm.ok) expect(approvePerm.error.code).toBe('UNSUPPORTED')
    expect(mapDecisionToCodexResponse(permTracked, { action: 'deny' })).toEqual({
      ok: true,
      response: { permissions: {}, scope: 'turn' },
    })
  })
})
