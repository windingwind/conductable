import { describe, expect, it } from 'vitest'
import {
  HOST_DSH_PATH_KEY,
  HOST_PROFILE_CONTEXT_KEY,
  INTERNAL_RECOVERY_PROTOCOL_VERSION,
  KNOWN_STAGE1_OWNER_PLUGINS,
  KNOWN_STAGE1_OWNER_PLUGIN_SET,
  RECOVERY_GATE_REPORTER_REGISTRY_KEY,
  resolveInternalRecoveryReporterRegistry,
  UI_SERVICE_KEY,
} from './index.js'

describe('@conductable/api-v1/internal protocol single source', () => {
  it('exports stable Tier 2 and Tier 3 keys and protocol version', () => {
    expect(RECOVERY_GATE_REPORTER_REGISTRY_KEY).toBe('__conductableRecoveryGateReporterRegistry')
    expect(INTERNAL_RECOVERY_PROTOCOL_VERSION).toBe(1)
    expect(UI_SERVICE_KEY).toBe('conductableUiV1')
    expect(HOST_PROFILE_CONTEXT_KEY).toBe('profileContext')
    expect(HOST_DSH_PATH_KEY).toBe('dshPath')
    expect(KNOWN_STAGE1_OWNER_PLUGINS).toEqual([
      'conductable-organization',
      'conductable-messaging',
      'conductable-coordination',
    ])
    expect(KNOWN_STAGE1_OWNER_PLUGIN_SET.has('conductable-coordination')).toBe(true)
  })

  it('accepts a valid protocolVersion=1 reporter registry', () => {
    const reg = {
      protocolVersion: INTERNAL_RECOVERY_PROTOCOL_VERSION,
      registerOwner: () => ({ start: () => {}, complete: () => {} }),
    }
    const res = resolveInternalRecoveryReporterRegistry(reg, 'test-consumer')
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.value).toBe(reg)
  })

  it('fails closed with UNAVAILABLE when absent, malformed, missing version, or version mismatched', () => {
    const absent = resolveInternalRecoveryReporterRegistry(undefined, 'test-consumer')
    expect(absent.ok).toBe(false)
    if (!absent.ok) {
      expect(absent.error.code).toBe('UNAVAILABLE')
      expect(absent.error.message).toContain('absent')
    }

    const wrongType = resolveInternalRecoveryReporterRegistry('not-an-object', 'test-consumer')
    expect(wrongType.ok).toBe(false)
    if (!wrongType.ok) expect(wrongType.error.code).toBe('UNAVAILABLE')

    const missingVersion = resolveInternalRecoveryReporterRegistry(
      { registerOwner: () => ({ start: () => {}, complete: () => {} }) },
      'test-consumer',
    )
    expect(missingVersion.ok).toBe(false)
    if (!missingVersion.ok) {
      expect(missingVersion.error.code).toBe('UNAVAILABLE')
      expect(missingVersion.error.message).toContain('protocolVersion')
    }

    const mismatch = resolveInternalRecoveryReporterRegistry(
      { protocolVersion: 2, registerOwner: () => ({ start: () => {}, complete: () => {} }) },
      'test-consumer',
    )
    expect(mismatch.ok).toBe(false)
    if (!mismatch.ok) {
      expect(mismatch.error.code).toBe('UNAVAILABLE')
      expect(mismatch.error.message).toContain('mismatch')
      expect(mismatch.error.message).toContain('got 2')
    }

    const missingFn = resolveInternalRecoveryReporterRegistry(
      { protocolVersion: INTERNAL_RECOVERY_PROTOCOL_VERSION },
      'test-consumer',
    )
    expect(missingFn.ok).toBe(false)
    if (!missingFn.ok) {
      expect(missingFn.error.code).toBe('UNAVAILABLE')
      expect(missingFn.error.message).toContain('registerOwner')
    }

    const throwingVersionGetter = Object.defineProperty({}, 'protocolVersion', {
      get() {
        throw new TypeError('boom')
      },
    })
    const getterFailure = resolveInternalRecoveryReporterRegistry(throwingVersionGetter, 'test-consumer')
    expect(getterFailure.ok).toBe(false)
    if (!getterFailure.ok) {
      expect(getterFailure.error.code).toBe('UNAVAILABLE')
      expect(getterFailure.error.message).toContain('TypeError')
    }
  })
})
