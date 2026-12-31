/**
 * Unit tests for Codex pending request digesting, mapping, and decision translation.
 */
import { describe, expect, it } from 'vitest'
import { nowIsoTimestamp } from '@conductable/api-v1/common'
import { asProviderInstanceId } from '@conductable/api-v1/session'
import type { ServerRequest } from '../infra/protocol/ServerRequest.js'
import {
  computeActionDigest,
  mapDecisionToCodexResponse,
  mapServerRequestToPending,
} from './pending-requests.js'

const PROVIDER_ID = asProviderInstanceId('codex:test')
const NOW = nowIsoTimestamp()

describe('pending-requests', () => {
  it('computes stable digests independent of object key order and changes on parameter tampering', () => {
    const d1 = computeActionDigest('item/commandExecution/requestApproval', { a: 1, b: 'ls' })
    const d2 = computeActionDigest('item/commandExecution/requestApproval', { b: 'ls', a: 1 })
    const d3 = computeActionDigest('item/commandExecution/requestApproval', { b: 'rm', a: 1 })

    expect(d1).toBe(d2)
    expect(d1).not.toBe(d3)
    expect(d1.startsWith('sha256:')).toBe(true)
  })

  it('maps mcpServer/elicitation/request into a generation-bound PendingRequest and decision response', () => {
    const req: ServerRequest = {
      id: 7,
      method: 'mcpServer/elicitation/request',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        serverName: 'conductable',
        environmentId: null,
        mode: 'form',
        _meta: null,
        message: 'Allow conductable_send_message?',
        requestedSchema: { type: 'object', properties: {} },
      },
    }

    const tracked = mapServerRequestToPending(PROVIDER_ID, 4, req, NOW)
    expect(tracked.wireId).toBe(7)
    expect(tracked.pending.nativeRequestId).toBe('7')
    expect(tracked.pending.kind).toBe('approval')
    expect(tracked.pending.generation).toBe(4)
    expect(tracked.pending.sessionRef.nativeId).toBe('thread-1')

    expect(mapDecisionToCodexResponse(req.method, { action: 'approve' })).toEqual({
      action: 'accept',
      content: {},
      _meta: null,
    })
    expect(mapDecisionToCodexResponse(req.method, { action: 'deny' })).toEqual({
      action: 'decline',
      content: null,
      _meta: null,
    })
  })
})
