/**
 * @conductable/api-v1/organization — public v1 contract entry point.
 *
 * Exports the Cordis service key, ids, records, change-set commands, authority queries, the bound
 * organization view and the policy registration SPI (spec pp.17-19; ADR-0007).
 */

/** Cordis service key under which `OrganizationRegistryV1` is provided (spec pp.15-16). */
export const ORGANIZATION_SERVICE_KEY = 'conductableOrganizationV1' as const

export * from './types.js'
export * from './endpoint-ref.js'
export * from './records.js'
export * from './requests.js'
export * from './pairing.js'
export * from './templates.js'
export * from './template-validation.js'
export * from './client.js'
