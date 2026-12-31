/**
 * Regression tests for ClaudeSdkTransport environment isolation (Blocker 2):
 * explicit configDir always overrides parent CLAUDE_CONFIG_DIR regardless of ANTHROPIC_API_KEY,
 * and overlapping scoped/unscoped in-process reads are serialized without leaking env state.
 */
import { describe, expect, it } from 'vitest'
import { buildSubprocessEnv, withSerializedConfigDir } from './sdk-transport.js'

const noop = (): void => undefined

describe('ClaudeSdkTransport configDir isolation', () => {
  it('always honors explicit configDir even when ANTHROPIC_API_KEY and parent CLAUDE_CONFIG_DIR are set', () => {
    const env = buildSubprocessEnv('/tmp/child', {
      ANTHROPIC_API_KEY: 'fixture-key',
      CLAUDE_CONFIG_DIR: '/tmp/parent',
    })
    expect(env['CLAUDE_CONFIG_DIR']).toBe('/tmp/child')
    expect(env['ANTHROPIC_API_KEY']).toBe('fixture-key')
  })

  it('serializes overlapping scoped and unscoped process.env.CLAUDE_CONFIG_DIR reads without leaking', async () => {
    const original = process.env['CLAUDE_CONFIG_DIR']
    process.env['CLAUDE_CONFIG_DIR'] = '/tmp/host-original'
    const observed: Array<string | undefined> = []

    try {
      await Promise.all([
        withSerializedConfigDir('/tmp/profile-a', async () => {
          observed.push(`a-start:${process.env['CLAUDE_CONFIG_DIR']}`)
          await new Promise((r) => setTimeout(r, 15))
          observed.push(`a-end:${process.env['CLAUDE_CONFIG_DIR']}`)
        }),
        withSerializedConfigDir('/tmp/profile-b', async () => {
          observed.push(`b-start:${process.env['CLAUDE_CONFIG_DIR']}`)
          await new Promise((r) => setTimeout(r, 5))
          observed.push(`b-end:${process.env['CLAUDE_CONFIG_DIR']}`)
        }),
        withSerializedConfigDir(null, async () => {
          observed.push(`unscoped:${process.env['CLAUDE_CONFIG_DIR']}`)
        }),
      ])

      expect(observed).toEqual([
        'a-start:/tmp/profile-a',
        'a-end:/tmp/profile-a',
        'b-start:/tmp/profile-b',
        'b-end:/tmp/profile-b',
        'unscoped:/tmp/host-original',
      ])
      expect(process.env['CLAUDE_CONFIG_DIR']).toBe('/tmp/host-original')
    } finally {
      if (original === undefined) delete process.env['CLAUDE_CONFIG_DIR']
      else process.env['CLAUDE_CONFIG_DIR'] = original
    }
  })

  it('prevents an unscoped turn started during a scoped read from inheriting the temporary CLAUDE_CONFIG_DIR', async () => {
    const original = process.env['CLAUDE_CONFIG_DIR']
    try {
      // Case 1: parent CLAUDE_CONFIG_DIR is set.
      process.env['CLAUDE_CONFIG_DIR'] = '/tmp/parent-profile'
      let releaseRead: () => void = noop
      const scopedRead = withSerializedConfigDir('/tmp/child-profile', async () => {
        await new Promise<void>((r) => {
          releaseRead = r
        })
      })
      await Promise.resolve()
      expect(process.env['CLAUDE_CONFIG_DIR']).toBe('/tmp/child-profile')
      expect(buildSubprocessEnv(null)['CLAUDE_CONFIG_DIR']).toBe('/tmp/parent-profile')
      releaseRead()
      await scopedRead
      expect(buildSubprocessEnv(null)['CLAUDE_CONFIG_DIR']).toBe('/tmp/parent-profile')

      // Case 2: parent CLAUDE_CONFIG_DIR is absent (undefined).
      delete process.env['CLAUDE_CONFIG_DIR']
      const scopedReadAbsent = withSerializedConfigDir('/tmp/child-profile', async () => {
        await new Promise<void>((r) => {
          releaseRead = r
        })
      })
      await Promise.resolve()
      expect(process.env['CLAUDE_CONFIG_DIR']).toBe('/tmp/child-profile')
      expect('CLAUDE_CONFIG_DIR' in buildSubprocessEnv(null)).toBe(false)
      releaseRead()
      await scopedReadAbsent
      expect('CLAUDE_CONFIG_DIR' in buildSubprocessEnv(null)).toBe(false)
    } finally {
      if (original === undefined) delete process.env['CLAUDE_CONFIG_DIR']
      else process.env['CLAUDE_CONFIG_DIR'] = original
    }
  })
})
