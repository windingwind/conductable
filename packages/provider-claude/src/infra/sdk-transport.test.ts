/**
 * Regression tests for ClaudeSdkTransport (m6, M13):
 * - Child process env is built from an allowlist (no other providers' credentials leak).
 * - Explicit configDir is always honored without mutating host process.env.CLAUDE_CONFIG_DIR.
 * - Pre-turn pending sessions persist under configDir and survive fresh provider rediscovery.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveClaudeConfig } from '../domain/types.js'
import { ClaudeSdkTransport, buildSubprocessEnv } from './sdk-transport.js'

describe('ClaudeSdkTransport env allowlist and configDir isolation', () => {
  it('filters out other providers credentials while preserving allowlisted vars and explicit configDir', () => {
    const env = buildSubprocessEnv('/tmp/child', {
      PATH: '/usr/bin',
      HOME: '/tmp/home',
      ANTHROPIC_API_KEY: 'fixture-anthropic',
      CLAUDE_CONFIG_DIR: '/tmp/parent',
      OPENAI_API_KEY: 'sk-openai-secret',
      DEEPSEEK_API_KEY: 'sk-deepseek-secret',
      TELEGRAM_BOT_TOKEN: 'tg-secret',
      DISCORD_TOKEN: 'dc-secret',
      GITHUB_TOKEN: 'ghp-secret',
    })
    expect(env['PATH']).toBe('/usr/bin')
    expect(env['HOME']).toBe('/tmp/home')
    expect(env['ANTHROPIC_API_KEY']).toBe('fixture-anthropic')
    expect(env['CLAUDE_CONFIG_DIR']).toBe('/tmp/child')
    expect(env['OPENAI_API_KEY']).toBeUndefined()
    expect(env['DEEPSEEK_API_KEY']).toBeUndefined()
    expect(env['TELEGRAM_BOT_TOKEN']).toBeUndefined()
    expect(env['DISCORD_TOKEN']).toBeUndefined()
    expect(env['GITHUB_TOKEN']).toBeUndefined()
  })

  it('persists pre-turn pending sessions under configDir and rediscovers without mutating host process.env', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'claude-sdk-transport-'))
    const original = process.env['CLAUDE_CONFIG_DIR']
    process.env['CLAUDE_CONFIG_DIR'] = '/tmp/host-unchanged'
    try {
      const transport = new ClaudeSdkTransport(resolveClaudeConfig({ configDir: tempDir }))
      await transport.persistPendingSession({
        nativeId: '11111111-1111-4111-8111-111111111111',
        cwd: '/tmp/ws',
        title: 'Pending pre-turn session',
      })
      const discovered = await transport.discoverPersisted('/tmp/ws')
      expect(process.env['CLAUDE_CONFIG_DIR']).toBe('/tmp/host-unchanged')
      expect(discovered.some((s) => s.nativeId === '11111111-1111-4111-8111-111111111111')).toBe(true)

      await transport.clearPendingSession('11111111-1111-4111-8111-111111111111')
      const afterClear = await transport.discoverPersisted('/tmp/ws')
      expect(afterClear.some((s) => s.nativeId === '11111111-1111-4111-8111-111111111111')).toBe(false)
    } finally {
      if (original === undefined) delete process.env['CLAUDE_CONFIG_DIR']
      else process.env['CLAUDE_CONFIG_DIR'] = original
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
