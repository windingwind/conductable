/**
 * @conductable/api-v1/access — host-bound identity contract (ADR-0007 §1-6, §9; directive §3).
 * Trusted ingress turns a credential into a client bound to a principal; identity is a runtime
 * binding, never a DTO. Owner: coordinator contract baseline; implemented host-side.
 */

/** Cordis service key under which `AccessServiceV1` is provided. */
export const ACCESS_SERVICE_KEY = 'conductableAccessV1' as const

/** Semantic version of the v1 access contract served by this package build. */
export const ACCESS_API_VERSION = '1.0.0' as const

export * from './credentials.js'
export * from './principal.js'
export * from './authority.js'
export * from './service.js'
