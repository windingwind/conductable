/**
 * Colocated unit tests for canonical channel `EndpointRef` validation (ADR-0009 §1, AUTH-02).
 */
import { describe, expect, it } from 'vitest'
import {
  isChannelEndpointRef,
  isValidChannelEndpointRef,
  parseChannelEndpointRef,
} from './endpoint-ref.js'

describe('canonical channel EndpointRef validation', () => {
  it('accepts canonical 3-segment telegram and discord user EndpointRefs', () => {
    expect(parseChannelEndpointRef('telegram:bot42:user1001')).toEqual({
      platform: 'telegram',
      botOrAppId: 'bot42',
      platformUserId: 'user1001',
    })
    expect(parseChannelEndpointRef('discord:app99:8877665544')).toEqual({
      platform: 'discord',
      botOrAppId: 'app99',
      platformUserId: '8877665544',
    })
    expect(isValidChannelEndpointRef('telegram:bot42:123456')).toBe(true)
    expect(isChannelEndpointRef('telegram:bot42:123456')).toBe(true)
  })

  it('rejects group, chat, channel, guild, negative chat IDs, and malformed segment counts', () => {
    const invalid = [
      'telegram:bot42:-1001234567890',
      'telegram:chat:12345',
      'telegram:group:12345',
      'telegram:supergroup:12345',
      'discord:guild:12345',
      'discord:channel:12345',
      'discord:app99:channel',
      'telegram:bot42',
      'telegram:bot42:user1:extra',
      'telegram::user1',
      'telegram:bot42:',
      'telegram:bot 42:user1',
      '',
    ]
    for (const ref of invalid) {
      expect(isValidChannelEndpointRef(ref)).toBe(false)
      expect(parseChannelEndpointRef(ref)).toBeUndefined()
    }
  })

  it('does not treat execution harness endpoints as human channel endpoints', () => {
    expect(isChannelEndpointRef('codex:local:thread-1')).toBe(false)
    expect(isChannelEndpointRef('claude:local:sess-1')).toBe(false)
    expect(isChannelEndpointRef('dsh:local:agent-1')).toBe(false)
    expect(isChannelEndpointRef('owner:local')).toBe(false)
  })
})
