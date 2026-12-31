/**
 * @conductable/api-v1 — root entry. Re-exports the shared common contract and the cross-domain
 * access contract (every consumer authenticates first, ADR-0007 §2); domain contracts are consumed
 * through their subpaths ('@conductable/api-v1/session', ...).
 */
export * from './common/index.js'
export * from './access/index.js'
