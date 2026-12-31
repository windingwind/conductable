/**
 * Shared v1 contract primitives. Only semantics reused across services belong here
 * (errors, IDs, pagination, revisions, lifecycle, strict validation). No base classes (spec p.17).
 */
export * from './errors.js'
export * from './primitives.js'
export * from './validation.js'
export * from './semver.js'
