import { describe, expect, it } from 'vitest'
import {
  OBSERVATION_CONFIDENCES,
  OBSERVATION_SOURCES,
  PENDING_REQUEST_KINDS,
  SESSION_ACTIVITIES,
  SESSION_API_VERSION,
  SESSION_CAPABILITIES,
  SESSION_CONNECTIVITIES,
  SESSION_LIFECYCLES,
  SESSION_OWNERSHIPS,
  SESSION_SERVICE_KEY,
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
  parseSessionLifecycle,
  validateCreateSessionInput,
  validateRuntimeCommand,
} from './index.js'

describe('api-v1 session contract primitives', () => {
  it('exports stable conductable service key and v1 api version', () => {
    expect(SESSION_SERVICE_KEY).toBe('conductableSessionV1')
    expect(SESSION_API_VERSION).toMatch(/^1\.\d+\.\d+$/)
  })

  it('derives deterministic, collision-free opaque canonical SessionId', () => {
    const a = makeSessionRef(asProviderInstanceId('codex:a'), asNativeSessionId('b:c'))
    const b = makeSessionRef(asProviderInstanceId('codex:a:b'), asNativeSessionId('c'))
    const a2 = makeSessionRef(asProviderInstanceId('codex:a'), asNativeSessionId('b:c'))

    expect(a.id).toBe(a2.id)
    expect(a.id).not.toBe(b.id)
    expect(a.providerInstanceId).toBe('codex:a')
    expect(a.nativeId).toBe('b:c')
  })

  it('defines spec-required enums and tolerates unknown values when reading observations', () => {
    expect([...SESSION_LIFECYCLES]).toEqual(['cold', 'live', 'archived', 'unknown'])
    expect([...SESSION_OWNERSHIPS]).toEqual(['managed', 'adopted', 'observed'])
    expect([...SESSION_ACTIVITIES]).toEqual(['idle', 'running', 'unknown'])
    expect([...SESSION_CONNECTIVITIES]).toEqual(['connected', 'disconnected', 'reconnecting', 'unknown'])
    expect([...OBSERVATION_SOURCES]).toContain('native-event')
    expect([...OBSERVATION_CONFIDENCES]).toContain('authoritative')
    expect([...PENDING_REQUEST_KINDS]).toEqual(['approval', 'question', 'blocked', 'unknown'])
    expect(SESSION_CAPABILITIES).toContain('session.create')
    expect(SESSION_CAPABILITIES).toContain('request.approval')

    expect(parseSessionLifecycle('live')).toBe('live')
    expect(parseSessionLifecycle('future-state')).toBe('unknown')
  })

  it('validates CreateSessionInputV1 strictly', () => {
    expect(validateCreateSessionInput({ requestId: 'req-1', initialPrompt: 'hi' }).ok).toBe(true)

    const missingReq = validateCreateSessionInput({ initialPrompt: 'hi' })
    expect(missingReq.ok).toBe(false)
    if (!missingReq.ok) expect(missingReq.error.code).toBe('INVALID')

    expect(validateCreateSessionInput({ requestId: 'req-1', rogue: 1 }).ok).toBe(false)
  })

  it('validates RuntimeCommandV1 strictly across command kinds', () => {
    expect(validateRuntimeCommand({ kind: 'send', requestId: 'r1', content: 'hello' }).ok).toBe(true)
    expect(validateRuntimeCommand({ kind: 'resume', requestId: 'r2', adopt: true }).ok).toBe(true)
    expect(validateRuntimeCommand({ kind: 'interrupt', requestId: 'r3' }).ok).toBe(true)
    expect(validateRuntimeCommand({ kind: 'detach', requestId: 'r4' }).ok).toBe(true)
    expect(
      validateRuntimeCommand({
        kind: 'resolveRequest',
        requestId: 'r5',
        nativeRequestId: 'nr-1',
        actionDigest: 'sha256:abc',
        generation: 1,
        decision: { action: 'approve' },
      }).ok,
    ).toBe(true)

    // Missing actionDigest on permission-sensitive resolveRequest must fail strictly.
    expect(
      validateRuntimeCommand({
        kind: 'resolveRequest',
        requestId: 'r6',
        nativeRequestId: 'nr-1',
        generation: 1,
        decision: { action: 'approve' },
      }).ok,
    ).toBe(false)

    expect(validateRuntimeCommand({ kind: 'send', requestId: 'r7', content: 'hi', extra: 1 }).ok).toBe(false)
    expect(validateRuntimeCommand({ kind: 'bogus', requestId: 'r8' }).ok).toBe(false)

    // Validation rejections must never echo prompt/message payloads (CODE_STYLE §10).
    const secret = 'SENTINEL_SECRET_VALUE_999'
    const rejected = validateRuntimeCommand({ kind: 'send', requestId: '', content: secret })
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(JSON.stringify(rejected.error)).not.toContain(secret)
    }
  })
})
