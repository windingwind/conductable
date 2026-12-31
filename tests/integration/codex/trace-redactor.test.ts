/**
 * Deterministic unit tests for `trace-redactor.ts` verifying sentinel secret redaction
 * and allowlist filtering of unrelated local environment frames.
 */
import { describe, expect, it } from 'vitest'
import { projectTraceFrame, redactValue } from './trace-redactor.js'

const SENTINEL = 'sentinel-secret-9f8e7d6c5b4a'
const CTX = { secrets: [{ value: SENTINEL, label: 'TEST_TOKEN' }] }

describe('trace-redactor', () => {
  it('redacts sentinel secrets, bearer headers, sensitive keys, and local paths even when nested', () => {
    const input = {
      nested: {
        header: `Bearer ${SENTINEL}`,
        note: `leaked ${SENTINEL} at /Users/alice/private/config.toml`,
        apiKey: 'SENTINEL_API_KEY_VALUE',
        installationId: 'inst-uuid-1234',
      },
    }
    const serialized = JSON.stringify(redactValue(input, CTX))
    expect(serialized).not.toContain(SENTINEL)
    expect(serialized).not.toContain('/Users/alice')
    expect(serialized).not.toContain('SENTINEL_API_KEY_VALUE')
    expect(serialized).not.toContain('inst-uuid-1234')
    expect(serialized).toContain('<REDACTED_PATH>')
    expect(serialized).toContain('<REDACTED_SECRET>')
  })

  it('drops unrelated local MCP servers, account rate limits, and remoteControl notifications', () => {
    const dropped = [
      { method: 'account/rateLimits/updated', params: { usedPercent: 24 } },
      { method: 'remoteControl/status/changed', params: { serverName: 'box.local' } },
      { method: 'mcpServer/startupStatus/updated', params: { name: 'cua_repl', status: 'ready' } },
      { method: 'item/completed', params: { item: { type: 'agentMessage', text: 'raw text' } } },
    ]
    for (const frame of dropped) {
      const projected = projectTraceFrame(
        { ts: '2026-12-31T00:00:00.000Z', dir: 'in', generation: 1, frame },
        CTX,
      )
      expect(projected).toBeNull()
    }

    const kept = projectTraceFrame(
      {
        ts: '2026-12-31T00:00:00.000Z',
        dir: 'in',
        generation: 1,
        frame: {
          method: 'mcpServer/startupStatus/updated',
          params: { name: 'conductable', status: 'ready' },
        },
      },
      CTX,
    )
    expect(kept).not.toBeNull()
  })
})
