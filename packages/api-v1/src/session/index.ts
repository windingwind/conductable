/**
 * @conductable/api-v1/session — public contract (NOT YET DEFINED, W0 scaffold).
 *
 * Owner: W1 (R01). Spec pp.16, 17, 20, 24, 25.
 *
 * To define (draft until P0-A/B/C):
 * - Query: list, get, history, capabilities, commandStatus
 * - Command: create, resume, send, interrupt, resolveRequest (all carry requestId; receipt is
 *   accepted | rejected | in-doubt; final result is a separate event)
 * - Registration: register('provider', ProviderRegistrationV1) -> Disposer
 * - Provider SPI: RuntimeProviderV1 { describe, discover, snapshot, capabilities, create, execute, subscribe }
 * - DTOs: SessionRef (providerInstanceId + nativeId, opaque), ExecutionRef, WorkspaceRef,
 *   SessionObservation (lifecycle / ownership / activity / connectivity / attention), CapabilitySet
 *   (supported / available / authorized), RuntimeEvent (generation + sequence + source + confidence).
 *
 * Contract rules: DTOs are JSON-serializable, carry stable ids / revision / pagination, contain no
 * live handles or secrets. Request schemas are strict; response/event readers tolerate new optional
 * fields. Freeze only after the three real providers validate the shape (docs/adr/0004).
 */

/** Cordis service key under which the v1 session facade is provided (spec pp.15-16). Part of the v1 contract. */
export const SESSION_SERVICE_KEY = 'conductableSessionV1' as const
