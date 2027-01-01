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
import type { BindingId, ParticipantId } from '@conductable/api-v1/organization'
import {
  createResolvedToolAttachment,
  type CapabilityProfileRef,
  type ToolsetRef,
} from '@conductable/api-v1/session'
import { resolveClaudeConfig } from '../domain/types.js'
import { ClaudeSdkTransport, buildMcpServers, buildScopedReadEnv, buildSubprocessEnv } from './sdk-transport.js'

describe('ClaudeSdkTransport env allowlist and configDir isolation', () => {
  it('filters out other providers credentials and cloud USE flags while preserving allowlisted vars and lowercase proxies', () => {
    const env = buildSubprocessEnv('/tmp/child', {
      PATH: '/usr/bin',
      HOME: '/tmp/home',
      http_proxy: 'http://proxy:8080',
      https_proxy: 'http://proxy:8443',
      no_proxy: 'localhost',
      ANTHROPIC_API_KEY: 'fixture-anthropic',
      CLAUDE_CONFIG_DIR: '/tmp/parent',
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_USE_VERTEX: '1',
      OPENAI_API_KEY: 'sk-openai-secret',
      DEEPSEEK_API_KEY: 'sk-deepseek-secret',
      TELEGRAM_BOT_TOKEN: 'tg-secret',
      DISCORD_TOKEN: 'dc-secret',
      GITHUB_TOKEN: 'ghp-secret',
    })
    expect(env['PATH']).toBe('/usr/bin')
    expect(env['HOME']).toBe('/tmp/home')
    expect(env['http_proxy']).toBe('http://proxy:8080')
    expect(env['https_proxy']).toBe('http://proxy:8443')
    expect(env['no_proxy']).toBe('localhost')
    expect(env['ANTHROPIC_API_KEY']).toBe('fixture-anthropic')
    expect(env['CLAUDE_CONFIG_DIR']).toBe('/tmp/child')
    expect(env['CLAUDE_CODE_USE_BEDROCK']).toBeUndefined()
    expect(env['CLAUDE_CODE_USE_VERTEX']).toBeUndefined()
    expect(env['OPENAI_API_KEY']).toBeUndefined()
    expect(env['DEEPSEEK_API_KEY']).toBeUndefined()
    expect(env['TELEGRAM_BOT_TOKEN']).toBeUndefined()
    expect(env['DISCORD_TOKEN']).toBeUndefined()
    expect(env['GITHUB_TOKEN']).toBeUndefined()

    const readEnv = buildScopedReadEnv('/tmp/child', {
      PATH: '/usr/bin',
      HOME: '/tmp/home',
      ANTHROPIC_API_KEY: 'fixture-anthropic',
    })
    expect(readEnv).toEqual({ CLAUDE_CONFIG_DIR: '/tmp/child', PATH: '/usr/bin', HOME: '/tmp/home' })
  })

  it('rejects persistPendingSession when no durable configDir or CLAUDE_CONFIG_DIR is configured', async () => {
    const original = process.env['CLAUDE_CONFIG_DIR']
    delete process.env['CLAUDE_CONFIG_DIR']
    try {
      const transport = new ClaudeSdkTransport(resolveClaudeConfig({}))
      await expect(
        transport.persistPendingSession({ nativeId: '22222222-2222-4222-8222-222222222222', cwd: '/tmp/ws' }),
      ).rejects.toMatchObject({ name: 'PersistenceUnavailableError', code: 'UNAVAILABLE' })
    } finally {
      if (original !== undefined) process.env['CLAUDE_CONFIG_DIR'] = original
    }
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

  it('merges mcp-stdio toolAttachment into SDK mcpServers without mutating static config or subprocess env', () => {
    const baseConfig: Record<string, unknown> = { existing: { type: 'stdio', command: 'echo' } }
    const attachment = createResolvedToolAttachment(
      {
        bindingId: 'bind-sdk-1' as BindingId,
        participantId: 'part-sdk-1' as ParticipantId,
        toolsetRef: 'conductable.core' as ToolsetRef,
        capabilityProfileRef: 'default' as CapabilityProfileRef,
        epoch: 2,
      },
      {
        kind: 'mcp-stdio',
        serverName: 'conductable',
        command: '/usr/bin/node',
        args: ['mcp-bridge.mjs', '--stdio'],
        env: { CONDUCTABLE_BINDING_TOKEN: 'ephemeral-tok', CONDUCTABLE_BROKER_URL: 'http://127.0.0.1:9999' },
      },
    )

    const merged = buildMcpServers(baseConfig, attachment)
    expect(merged).toEqual({
      existing: { type: 'stdio', command: 'echo' },
      conductable: {
        type: 'stdio',
        command: '/usr/bin/node',
        args: ['mcp-bridge.mjs', '--stdio'],
        env: { CONDUCTABLE_BINDING_TOKEN: 'ephemeral-tok', CONDUCTABLE_BROKER_URL: 'http://127.0.0.1:9999' },
      },
    })
    expect(baseConfig['conductable']).toBeUndefined()
    expect(buildMcpServers({})).toBeUndefined()
  })
})
