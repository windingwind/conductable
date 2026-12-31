/**
 * Three-axis capability matrix (`supported`, `available`, `authorized`) for `@conductable/provider-dsh`.
 *
 * Declares every required R01/R03/R05 capability honestly and derives per-session availability
 * and authorization from live vs cold lifecycle and managed/adopted vs observed ownership.
 */
import { nowIsoTimestamp } from '@conductable/api-v1/common'
import type {
  CapabilitySet,
  CapabilityState,
  ProviderInstanceId,
  SessionCapability,
  SessionLifecycle,
  SessionOwnership,
  SessionRef,
} from '@conductable/api-v1/session'

/** Static capability list supported by the native DSH provider. */
export const SUPPORTED_DSH_CAPABILITIES: readonly SessionCapability[] = [
  'session.discover',
  'session.create',
  'session.createEmpty',
  'session.resume',
  'session.send',
  'session.steer',
  'session.interrupt',
  'session.detach',
  'session.adopt',
  'session.history',
  'request.approval',
  'request.question',
  'tools.active',
] as const

function cap(
  supported: boolean,
  available: boolean,
  authorized: boolean,
  reason?: string,
): CapabilityState {
  return reason !== undefined ? { supported, available, authorized, reason } : { supported, available, authorized }
}

/** Builds a three-axis `CapabilitySet` for either the provider globally or one specific session. */
export function buildDshCapabilities(params: {
  readonly providerInstanceId: ProviderInstanceId
  readonly disposed: boolean
  readonly sessionRef?: SessionRef
  readonly lifecycle?: SessionLifecycle
  readonly ownership?: SessionOwnership
}): CapabilitySet {
  const { providerInstanceId, disposed, sessionRef, lifecycle, ownership } = params
  const online = !disposed
  const isObserved = ownership === 'observed'
  const isLive = lifecycle === undefined || lifecycle === 'live'
  const canMutate = online && !isObserved
  const canDriveLive = canMutate && isLive

  const observedReason = isObserved ? 'Observed sessions are read-only; adopt before mutating' : undefined
  const coldReason = !isLive ? 'Session is cold; resume before sending or interrupting' : undefined
  const offlineReason = disposed ? 'Provider is disposed' : undefined

  return {
    providerInstanceId,
    ...(sessionRef !== undefined ? { sessionRef } : {}),
    observedAt: nowIsoTimestamp(),
    capabilities: {
      'session.discover': cap(true, online, online, offlineReason),
      'session.create': cap(true, online, online, offlineReason),
      'session.createEmpty': cap(true, online, online, offlineReason),
      'session.resume': cap(true, online, online, offlineReason),
      'session.send': cap(true, online && isLive, canMutate, offlineReason ?? observedReason ?? coldReason),
      'session.steer': cap(true, online && isLive, canMutate, offlineReason ?? observedReason ?? coldReason),
      'session.interrupt': cap(true, online && isLive, canMutate, offlineReason ?? observedReason ?? coldReason),
      'session.detach': cap(true, online && isLive, canMutate, offlineReason ?? observedReason ?? coldReason),
      'session.adopt': cap(true, online, online, offlineReason),
      'session.history': cap(true, online, online, offlineReason),
      'request.approval': cap(true, canDriveLive, canMutate, offlineReason ?? observedReason ?? coldReason),
      'request.question': cap(true, canDriveLive, canMutate, offlineReason ?? observedReason ?? coldReason),
      'session.toolAttachment': cap(
        false,
        false,
        false,
        'DSH uses native host tools; MCP toolAttachment is not required',
      ),
      'tools.active': cap(true, online, online, offlineReason),
    },
  }
}
