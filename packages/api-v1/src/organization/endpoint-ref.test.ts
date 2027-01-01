/**
 * Colocated unit tests for canonical channel `EndpointRef` validation (ADR-0013 §§1, 4; AUTH-02).
 */
import { describe, expect, it } from 'vitest'
import {
  CHANNEL_ENDPOINT_PLATFORMS,
  isChannelEndpointRef,
  isValidChannelEndpointRef,
  parseChannelEndpointRef,
} from './endpoint-ref.js'

describe('canonical channel EndpointRef validation', () => {
  it('accepts canonical 3-segment telegram, discord, and feishu user EndpointRefs', () => {
    expect(CHANNEL_ENDPOINT_PLATFORMS).toEqual(['telegram', 'discord', 'feishu'])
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
    expect(parseChannelEndpointRef('feishu:cli_a1b2c3d4:ou_12345678abcd')).toEqual({
      platform: 'feishu',
      botOrAppId: 'cli_a1b2c3d4',
      platformUserId: 'ou_12345678abcd',
    })
    expect(isValidChannelEndpointRef('telegram:bot-prod-1:987654321')).toBe(true)
    expect(isValidChannelEndpointRef('telegram:123456:987654321')).toBe(true)
    expect(isChannelEndpointRef('telegram:123456:987654321')).toBe(true)
    expect(isValidChannelEndpointRef('feishu:cli_app-1.prod:ou_AbCdEf01_23-45')).toBe(true)
    expect(isChannelEndpointRef('feishu:cli_app-1.prod:ou_AbCdEf01_23-45')).toBe(true)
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
      // Feishu/Lark non-open_id identifiers, container tokens, case variants, length bounds, and bad syntax:
      'feishu:cli_a1b2c3d4:oc_12345678abcd',
      'feishu:cli_a1b2c3d4:om_12345678abcd',
      'feishu:cli_a1b2c3d4:on_12345678abcd',
      'feishu:cli_a1b2c3d4:1234567890',
      'feishu:cli_a1b2c3d4:ou_short',
      `feishu:cli_a1b2c3d4:ou_${'a'.repeat(129)}`,
      'feishu:cli_a1b2c3d4:ou_12345678\u0000',
      'feishu:cli_a1b2c3d4:ou_12345678\n',
      'feishu:cli_a1b2c3d4:ou_12345678:extra',
      'feishu:cli_a1b2c3d4',
      'feishu::ou_12345678abcd',
      'feishu:chat:ou_12345678abcd',
      'feishu:group:ou_12345678abcd',
      'Feishu:cli_a1b2c3d4:ou_12345678abcd',
      'FEISHU:cli_a1b2c3d4:ou_12345678abcd',
      // Cross-platform syntax isolation: ou_* is rejected for telegram/discord
      'telegram:bot42:ou_12345678abcd',
      'discord:app99:ou_12345678abcd',
      '',
    ]
    for (const ref of invalid) {
      expect(isValidChannelEndpointRef(ref)).toBe(false)
      expect(parseChannelEndpointRef(ref)).toBeUndefined()
    }
    // Case variants of channel prefixes are still recognized as channel refs so bindEndpoint cannot skip validation.
    expect(isChannelEndpointRef('Telegram:bot42:100123456')).toBe(true)
    expect(isChannelEndpointRef('DISCORD:app99:8877665544')).toBe(true)
    expect(isChannelEndpointRef('Feishu:cli_a1b2c3d4:ou_12345678abcd')).toBe(true)
    expect(isChannelEndpointRef('FEISHU:cli_a1b2c3d4:oc_12345678abcd')).toBe(true)
  })

  it('does not treat execution harness endpoints as human channel endpoints', () => {
    expect(isChannelEndpointRef('codex:local:thread-1')).toBe(false)
    expect(isChannelEndpointRef('claude:local:sess-1')).toBe(false)
    expect(isChannelEndpointRef('dsh:local:agent-1')).toBe(false)
    expect(isChannelEndpointRef('owner:local')).toBe(false)
  })
})
