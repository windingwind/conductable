/**
 * Colocated unit tests for canonical channel `EndpointRef` validation (ADR-0013 §§1, 4; AUTH-02).
 */
import { describe, expect, it } from 'vitest'
import {
  isChannelEndpointRef,
  isValidChannelEndpointRef,
  parseChannelEndpointRef,
} from './endpoint-ref.js'

describe('canonical channel EndpointRef validation', () => {
  it('accepts canonical 3-segment telegram and discord decimal user EndpointRefs', () => {
    expect(parseChannelEndpointRef('telegram:bot42:100123456')).toEqual({
      platform: 'telegram',
      botOrAppId: 'bot42',
      platformUserId: '100123456',
    })
    expect(parseChannelEndpointRef('discord:app99:887766554433221100')).toEqual({
      platform: 'discord',
      botOrAppId: 'app99',
      platformUserId: '887766554433221100',
    })
    expect(isValidChannelEndpointRef('telegram:bot-prod-1:987654321')).toBe(true)
    expect(isValidChannelEndpointRef('telegram:123456:987654321')).toBe(true)
    expect(isChannelEndpointRef('telegram:123456:987654321')).toBe(true)
  })

  it('rejects handles, mentions, control characters, uppercase prefixes, container tokens, negative chat IDs, and bad segment counts', () => {
    const invalid = [
      'telegram:123456:@news_channel',
      'discord:123456:<#12345>',
      'telegram:123456:1001\u0000',
      'discord:123456:8877\n',
      'Telegram:bot42:100123456',
      'DISCORD:app99:8877665544',
      'telegram:bot42:-1001234567890',
      'telegram:-1001234567890:12345',
      'telegram:bot42:0',
      'telegram:bot42:00123',
      'telegram:chat:12345',
      'telegram:group:12345',
      'telegram:supergroup:12345',
      'discord:guild:12345',
      'discord:channel:12345',
      'discord:app99:channel',
      'telegram:bot42',
      'telegram:bot42:1001:extra',
      'telegram::1001',
      'telegram:bot42:',
      'telegram:bot 42:1001',
      '',
    ]
    for (const ref of invalid) {
      expect(isValidChannelEndpointRef(ref)).toBe(false)
      expect(parseChannelEndpointRef(ref)).toBeUndefined()
    }
    // Case variants of channel prefixes are still recognized as channel refs so bindEndpoint cannot skip validation.
    expect(isChannelEndpointRef('Telegram:bot42:100123456')).toBe(true)
    expect(isChannelEndpointRef('DISCORD:app99:8877665544')).toBe(true)
  })

  it('does not treat execution harness endpoints as human channel endpoints', () => {
    expect(isChannelEndpointRef('codex:local:thread-1')).toBe(false)
    expect(isChannelEndpointRef('claude:local:sess-1')).toBe(false)
    expect(isChannelEndpointRef('dsh:local:agent-1')).toBe(false)
    expect(isChannelEndpointRef('owner:local')).toBe(false)
  })
})
