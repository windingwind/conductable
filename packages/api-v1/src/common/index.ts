/**
 * Shared v1 contract primitives. Only semantics reused across services belong here
 * (errors, results, IDs, time, pagination, revisions, digests, ledger keys, strict validation).
 * No base classes (spec p.17). Browser-safe: no Node-only modules or `Buffer`.
 */
export * from './errors.js'
export * from './result.js'
export * from './boundary-error.js'
export * from './primitives.js'
export * from './time.js'
export * from './validation.js'
export * from './digest.js'
export * from './ledger.js'
export * from './semver.js'
