/**
 * @conductable/api-v1/messaging — public v1 contract entry point.
 *
 * Exports the Cordis service key, message/delivery records, the bound messaging view with its inbox
 * subscription, and the endpoint transport / wakeup registration SPIs (spec pp.17, 26, 29; ADR-0007).
 */

/** Cordis service key under which `MessagingRegistryV1` is provided (spec pp.15-16). */
export const MESSAGING_SERVICE_KEY = 'conductableMessagingV1' as const

export * from './types.js'
export * from './records.js'
export * from './requests.js'
export * from './client.js'
export * from './hop.js'
export * from './channel-commands.js'
