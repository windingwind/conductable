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
  it('exports stable service key and accepts valid flat and nested strict schemas', () => {
    expect(TOOL_CONTRIBUTION_SERVICE_KEY).toBe('conductableToolRegistryV1')
    const flat = validateToolContribution(sampleContribution())
    expect(flat.ok).toBe(true)

    const nested = validateToolContribution(
      sampleContribution({
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['filter', 'tags'],
          properties: {
            filter: {
              type: 'object',
              additionalProperties: false,
              required: ['status'],
              properties: {
                status: { type: 'string', enum: ['open', 'closed'] },
                limit: { type: 'integer', minimum: 1, maximum: 50 },
              },
            },
            tags: {
              type: 'array',
              minItems: 0,
              maxItems: 10,
              items: { type: 'string', minLength: 1 },
            },
            rows: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['label'],
                properties: { label: { type: 'string' } },
              },
            },
          },
        },
      }),
    )
    expect(nested.ok).toBe(true)
  })

  it('rejects reserved conductable_* ids, invalid grants, malformed/nested/non-JSON schemas, and identity keys', () => {
    const cases: Array<Record<string, unknown>> = [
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
      // Non-array required, non-object property schema, BigInt minLength (Codex4 Major 1)
      {
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: 'text',
          properties: { text: { type: 'string' } },
        },
      },
      {
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: { text: 123 },
        },
      },
      {
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: { text: { type: 'string', minLength: 1n } },
        },
      },
      // Nested identity/credential property names (Codex4 Major 1 + Claude Minor 2)
      {
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            nested: {
              type: 'object',
              additionalProperties: false,
              properties: { senderId: { type: 'string' } },
            },
          },
        },
      },
      {
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: { apiKey: { type: 'string' } },
              },
            },
          },
        },
      },
      // Nested object missing additionalProperties: false
      {
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            nested: {
              type: 'object',
              properties: { ok: { type: 'boolean' } },
            },
          },
        },
      },
      // Top-level identity keys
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
          properties: { participantId: { type: 'string' } },
        },
      },
      // Arrays without items (root property and nested array; Codex3/4 Major 1)
      {
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: { rows: { type: 'array' } },
        },
      },
      {
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            matrix: {
              type: 'array',
              items: { type: 'array' },
            },
          },
        },
      },
      // Duplicate required entries at root and nested depth (Codex3/4 Major 2)
      {
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['text', 'text'],
          properties: { text: { type: 'string' } },
        },
      },
      {
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            nested: {
              type: 'object',
              additionalProperties: false,
              required: ['k', 'k'],
              properties: { k: { type: 'string' } },
            },
          },
        },
      },
    ]

    for (const override of cases) {
      const res = validateToolContribution({ ...sampleContribution(), ...override })
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.code).toBe('INVALID')
    }
  })

  it('rejects throwing getters without escaping ResultV1 and detaches validated output from post-validation mutation (Codex4 Major 2)', () => {
    const withGetter = {
      id: 'acme_getter',
      get description(): string {
        throw new Error('hostile getter exploded')
      },
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      requiredGrant: 'tool.acme.getter',
      execute: async () => ok({}),
    }
    const getterRes = validateToolContribution(withGetter)
    expect(getterRes.ok).toBe(false)
    if (!getterRes.ok) expect(getterRes.error.code).toBe('INVALID')

    // Post-validation mutation of caller's object or inputSchema MUST NOT alter the validated result
    const mutableTextProp: Record<string, unknown> = { type: 'string' }
    const mutableInput = {
      id: 'acme_detached',
      description: 'Detached.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: mutableTextProp },
      },
      requiredGrant: 'tool.acme.detached',
      execute: async () => ok({ ok: true }),
    }
    const validated = validateToolContribution(mutableInput)
    expect(validated.ok).toBe(true)
    if (!validated.ok) return

    mutableInput.description = 'MUTATED'
    mutableTextProp['type'] = 'number'

    expect(validated.value.description).toBe('Detached.')
    expect(
      ((validated.value.inputSchema['properties'] as Record<string, Record<string, unknown>>)['text']!)['type'],
    ).toBe('string')
  })
})
