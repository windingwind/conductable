/**
 * Shared DTO and receipt assertions used by `runProviderContractSuite` (spec pp.20, 24-25).
 * Centralizes JSON-serializability and schema checks so individual contract cases stay concise.
 */
import { expect } from 'vitest'
import {
  isCommandReceiptStatus,
  isConductableErrorCode,
  isConductableErrorV1,
  isIsoTimestamp,
  type CommandReceiptV1,
} from '../../../packages/api-v1/src/common/index.js'
import {
  OBSERVATION_CONFIDENCES,
  OBSERVATION_SOURCES,
  SESSION_ACTIVITIES,
  SESSION_CONNECTIVITIES,
  SESSION_LIFECYCLES,
  SESSION_OWNERSHIPS,
  makeSessionRef,
  type CapabilitySet,
  isPendingCreate,
  type CreateSessionOutcomeV1,
  type SessionObservation,
  type SessionRef,
} from '../../../packages/api-v1/src/session/index.js'

/** Asserts `value` survives JSON round-trip without live handles or functions. */
export function assertJsonSerializable(value: unknown, label: string): void {
  const serialized = JSON.stringify(value)
  expect(typeof serialized, `${label} must serialize to JSON`).toBe('string')
  expect(JSON.parse(serialized), `${label} must round-trip cleanly`).toEqual(value)
}

/** Asserts `ref` has non-empty fields and matches the canonical opaque `SessionId`. */
export function assertValidSessionRef(ref: SessionRef, expectedProviderId?: string): void {
  expect(ref.id.length).toBeGreaterThan(0)
  expect(ref.providerInstanceId.length).toBeGreaterThan(0)
  expect(ref.nativeId.length).toBeGreaterThan(0)
  if (expectedProviderId !== undefined) expect(ref.providerInstanceId).toBe(expectedProviderId)
  expect(ref.id).toBe(makeSessionRef(ref.providerInstanceId, ref.nativeId).id)
}

/** Asserts `obs` is JSON-serializable and satisfies all normalized observation invariants. */
export function assertValidObservation(obs: SessionObservation, expectedProviderId?: string): void {
  assertJsonSerializable(obs, 'SessionObservation')
  assertValidSessionRef(obs.ref, expectedProviderId)
  expect(SESSION_LIFECYCLES).toContain(obs.lifecycle)
  expect(SESSION_OWNERSHIPS).toContain(obs.ownership)
  expect(SESSION_ACTIVITIES).toContain(obs.activity)
  expect(SESSION_CONNECTIVITIES).toContain(obs.connectivity)
  expect(OBSERVATION_SOURCES).toContain(obs.source)
  expect(OBSERVATION_CONFIDENCES).toContain(obs.confidence)
  expect(isIsoTimestamp(obs.observedAt)).toBe(true)
  expect(Number.isSafeInteger(obs.generation) && obs.generation >= 0).toBe(true)
  expect(Array.isArray(obs.pendingRequests)).toBe(true)
}

/** Asserts `receipt` has a valid status, matching `requestId`, and structured error if rejected. */
export function assertValidReceipt(receipt: CommandReceiptV1<unknown>, expectedRequestId?: string): void {
  assertJsonSerializable(receipt, 'CommandReceiptV1')
  expect(isCommandReceiptStatus(receipt.status)).toBe(true)
  if (expectedRequestId !== undefined) expect(receipt.requestId).toBe(expectedRequestId)
  if (receipt.status === 'rejected') {
    expect(isConductableErrorV1(receipt.error)).toBe(true)
    expect(isConductableErrorCode(receipt.error?.code)).toBe(true)
  }
}

/** Asserts `caps` reports explicit boolean supported/available/authorized axes. */
export function assertValidCapabilities(caps: CapabilitySet, expectedProviderId: string): void {
  assertJsonSerializable(caps, 'CapabilitySet')
  expect(caps.providerInstanceId).toBe(expectedProviderId)
  expect(isIsoTimestamp(caps.observedAt)).toBe(true)
  for (const [name, state] of Object.entries(caps.capabilities)) {
    expect(typeof state.supported, `${name}.supported`).toBe('boolean')
    expect(typeof state.available, `${name}.available`).toBe('boolean')
    expect(typeof state.authorized, `${name}.authorized`).toBe('boolean')
  }
}

/** Extracts `sessionRef` from an accepted `create` receipt or throws an assertion failure. */
export function requireCreatedRef(
  receipt: CommandReceiptV1<CreateSessionOutcomeV1>,
): SessionRef {
  expect(receipt.status).toBe('accepted')
  const data = receipt.data
  if (!data || isPendingCreate(data)) throw new TypeError('Expected accepted create receipt to include a native data.sessionRef')
  return data.sessionRef
}
