import { describe, expect, it } from 'vitest'
import {
  COMMAND_LEDGER_STATES,
  SESSION_CAPABILITIES,
  asNativeSessionId,
  asProviderInstanceId,
  createResolvedToolAttachment,
  isTerminalLedgerState,
  toSessionId,
  validateCreateSessionInput,
  type CapabilityProfileRef,
  type SessionToolBindingV1,
  type ToolsetRef,
} from './index.js'

const SECRET = 'SENTINEL_SECRET_VALUE_999'

function binding(): SessionToolBindingV1 {
  return {
    bindingId: 'b1',
    participantId: 'p1',
    toolsetRef: 'conductable.collaboration' as ToolsetRef,
    capabilityProfileRef: 'default' as CapabilityProfileRef,
    epoch: 2,
  }
}

describe('session tool attachment', () => {
  it('advertises session.toolAttachment as a standard capability', () => {
    expect(SESSION_CAPABILITIES).toContain('session.toolAttachment')
  })

  it('serializes a resolved attachment to its logical binding only, never the launch env', () => {
    const resolved = createResolvedToolAttachment(binding(), {
      kind: 'mcp-stdio',
      serverName: 'conductable',
      command: 'node',
      args: ['bridge.mjs'],
      env: { CONDUCTABLE_BINDING_TOKEN: SECRET },
    })
    expect(resolved.launch.env['CONDUCTABLE_BINDING_TOKEN']).toBe(SECRET)
    const json = JSON.stringify({ attachment: resolved })
    expect(json).not.toContain(SECRET)
    expect(JSON.parse(json)).toEqual({ attachment: { kind: 'mcp-stdio', binding: binding(), redacted: true } })
  })

  it('freezes the resolved attachment so a provider cannot alter shared launch material', () => {
    const args = ['bridge.mjs']
    const resolved = createResolvedToolAttachment(binding(), { kind: 'mcp-stdio', serverName: 'conductable', command: 'node', args, env: {} })
    args.push('--evil')
    expect(resolved.launch.args).toEqual(['bridge.mjs'])
    expect(Object.isFrozen(resolved)).toBe(true)
    expect(Object.isFrozen(resolved.launch.env)).toBe(true)
  })

  it('accepts a toolAttachmentRef on create input and rejects an empty one', () => {
    const okInput = validateCreateSessionInput({ requestId: 'r1', toolAttachmentRef: 'att_1' })
    expect(okInput.ok && okInput.value.toolAttachmentRef).toBe('att_1')
    expect(validateCreateSessionInput({ requestId: 'r1', toolAttachmentRef: '' }).ok).toBe(false)
  })
})

describe('session command ledger states', () => {
  it('orders states from reservation to settlement and keeps in-doubt non-terminal', () => {
    expect([...COMMAND_LEDGER_STATES]).toEqual(['reserved', 'dispatched', 'completed', 'failed', 'in-doubt'])
    expect(isTerminalLedgerState('completed')).toBe(true)
    expect(isTerminalLedgerState('failed')).toBe(true)
    expect(isTerminalLedgerState('in-doubt')).toBe(false)
    expect(isTerminalLedgerState('reserved')).toBe(false)
  })
})

describe('SessionId encoding', () => {
  it('stays byte-identical to the previous Buffer base64url encoding', () => {
    for (const [provider, native] of [['codex:a', 'b:c'], ['p', '🚀'], ['claude', 'x'], ['dsh:local', 'café']] as const) {
      const payload = `${provider.length}:${provider}:${native}`
      const expected = `sess_v1_${Buffer.from(payload, 'utf8').toString('base64url')}`
      expect(toSessionId(asProviderInstanceId(provider), asNativeSessionId(native))).toBe(expected)
    }
  })
})
