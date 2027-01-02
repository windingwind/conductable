import { describe, expect, it } from 'vitest'
import { ok } from '../common/index.js'
import {
  TOOL_CONTRIBUTION_SERVICE_KEY,
  validateToolContribution,
  type ToolContributionV1,
} from './tool-contribution.js'

function sampleContribution(overrides?: Partial<ToolContributionV1>): ToolContributionV1 {
  return {
    id: 'acme_echo',
    description: 'Echo a message for an authorized session.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['text'],
      properties: { text: { type: 'string', minLength: 1 } },
    },
    requiredGrant: 'tool.acme.echo',
    execute: async (_client, args) => ok({ echoed: args['text'] }),
    ...overrides,
  }
}

describe('ToolContributionV1 contract (PI-05 / R07)', () => {
  it('exports stable service key and accepts a valid contribution', () => {
    expect(TOOL_CONTRIBUTION_SERVICE_KEY).toBe('conductableToolRegistryV1')
    const res = validateToolContribution(sampleContribution())
    expect(res.ok).toBe(true)
  })

  it('rejects reserved conductable_* ids, invalid grants, non-strict schemas, and identity keys', () => {
    const cases: Array<Partial<ToolContributionV1>> = [
      { id: 'conductable_send' },
      { id: 'conductable_custom' },
      { id: 'BadCase' },
      { id: 'a' },
      { description: '' },
      { requiredGrant: '' },
      { requiredGrant: '*' },
      { requiredGrant: 'tool.acme.*' },
      { inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
      { inputSchema: { type: 'string', additionalProperties: false } },
      {
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: { sender: { type: 'string' } },
        },
      },
      {
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: { token: { type: 'string' } },
        },
      },
    ]

    for (const override of cases) {
      const res = validateToolContribution(sampleContribution(override))
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.code).toBe('INVALID')
    }
  })
})
