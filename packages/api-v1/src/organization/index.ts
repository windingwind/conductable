/**
 * @conductable/api-v1/organization — public v1 contract entry point.
 *
 * Exports the Cordis service key, DTOs, change-set commands, authority queries,
 * and policy registration SPI for `@conductable/organization` (spec pp.17-19).
 */

/** Cordis service key under which the v1 organization facade is provided (spec pp.15-16). */
export const ORGANIZATION_SERVICE_KEY = 'conductableOrganizationV1' as const

export * from './types.js'
