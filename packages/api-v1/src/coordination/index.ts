/**
 * @conductable/api-v1/coordination — public v1 contract entry point (R04; spec pp.14, 27; ADR-0010).
 *
 * Exports the Cordis service key, branded IDs, distinct Task/Assignment/ExecutionLease/Run/Attempt/
 * TaskReport records, identity-free queries/commands/validators, the bound coordination view, and
 * the reporting policy registration SPI.
 */

/** Cordis service key under which `CoordinationRegistryV1` is provided (spec pp.15-16). Part of the v1 contract. */
export const COORDINATION_SERVICE_KEY = 'conductableCoordinationV1' as const

export * from './types.js'
export * from './validation.js'
export * from './records.js'
export * from './requests.js'
export * from './client.js'
export * from './decisions.js'
export * from './decision-validation.js'
