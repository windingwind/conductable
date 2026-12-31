/**
 * Unit tests for session ownership enforcement (spec p.24).
 */
import { describe, expect, it } from 'vitest'
import { checkOwnershipForCommand } from './policy.js'

describe('checkOwnershipForCommand', () => {
  it('enforces observed and adopted ownership rules', () => {
    expect(checkOwnershipForCommand('observed', 'send')?.code).toBe('FORBIDDEN')
    expect(checkOwnershipForCommand('observed', 'detach')?.code).toBe('FORBIDDEN')
    expect(checkOwnershipForCommand('observed', 'resume', { adopt: true })).toBeNull()
    expect(checkOwnershipForCommand('adopted', 'resume', { adopt: true })?.code).toBe('CONFLICT')
    expect(checkOwnershipForCommand('managed', 'send')).toBeNull()
  })
})
