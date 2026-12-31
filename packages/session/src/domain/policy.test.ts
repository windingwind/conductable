/**
 * Unit tests for ownership rules and standalone/organization authorization policy.
 */
import { describe, expect, it } from 'vitest'
import { authorizeSessionOperation, checkOwnershipForCommand, SessionPolicyController } from './policy.js'

describe('SessionPolicyController', () => {
  it('uses an explicit owner-only policy when standalone', () => {
    const policy = new SessionPolicyController()
    expect(authorizeSessionOperation(policy, { callerId: 'owner', isOwner: true }, 'send').allowed).toBe(true)
    const denied = authorizeSessionOperation(policy, { callerId: 'agent-1', isOwner: false }, 'send')
    expect(denied.allowed).toBe(false)
    if (!denied.allowed) expect(denied.error.code).toBe('FORBIDDEN')
  })

  it('delegates to organization authority adapter when installed and fails closed if it disappears', () => {
    const policy = new SessionPolicyController()
    const detach = policy.attachAuthorityAdapter({
      authorize: (caller, op) =>
        caller.callerId === 'agent-1' && op === 'send'
          ? { allowed: true }
          : { allowed: false, reason: 'denied by org' },
    })

    expect(authorizeSessionOperation(policy, { callerId: 'agent-1', isOwner: false }, 'send').allowed).toBe(true)
    expect(authorizeSessionOperation(policy, { callerId: 'agent-1', isOwner: false }, 'detach').allowed).toBe(false)

    // When the organization authority adapter disappears, non-owner operations must be denied (never permissive).
    detach()
    const afterDetach = authorizeSessionOperation(policy, { callerId: 'agent-1', isOwner: false }, 'send')
    expect(afterDetach.allowed).toBe(false)
    if (!afterDetach.allowed) expect(afterDetach.error.code).toBe('FORBIDDEN')

    // Owner still permitted explicitly.
    expect(authorizeSessionOperation(policy, { callerId: 'owner', isOwner: true }, 'send').allowed).toBe(true)
  })

  it('enforces observed and adopted ownership rules', () => {
    expect(checkOwnershipForCommand('observed', 'send')?.code).toBe('FORBIDDEN')
    expect(checkOwnershipForCommand('observed', 'detach')?.code).toBe('FORBIDDEN')
    expect(checkOwnershipForCommand('observed', 'resume', { adopt: true })).toBeNull()
    expect(checkOwnershipForCommand('adopted', 'resume', { adopt: true })?.code).toBe('CONFLICT')
    expect(checkOwnershipForCommand('managed', 'send')).toBeNull()
  })
})
