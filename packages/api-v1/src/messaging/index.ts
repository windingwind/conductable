/**
 * @conductable/api-v1/messaging — public v1 contract entry point.
 *
 * Exports the Cordis service key, message/delivery DTOs, authenticated messaging
 * commands, and endpoint/wakeup registration SPIs (spec pp.17, 26, 29).
 */

/** Cordis service key under which the v1 messaging facade is provided (spec pp.15-16). */
export const MESSAGING_SERVICE_KEY = 'conductableMessagingV1' as const

export * from './types.js'
