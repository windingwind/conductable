/**
 * @conductable/api-v1/coordination — public contract (NOT YET DEFINED, W0 scaffold).
 *
 * Owner: W4 (R04, R05). Spec pp.17, 27, 28.
 *
 * To define:
 * - Query: tasks, pendingDecisions
 * - Command: delegate, report, complete, request, respond, escalate
 * - Registration: register('reportingPolicy', ...), register('escalationPolicy', ...)
 * - DTOs: Task, Assignment (exclusive | collaborative), Run, Attempt, Turn ref, Decision
 *   (status pending|approved|denied|expired|cancelled; applyState not-applied|pending|applied|in-doubt).
 *
 * Contract rules: DTOs are JSON-serializable, carry stable ids / revision / pagination, contain no
 * live handles or secrets. Request schemas are strict; response/event readers tolerate new optional
 * fields. Freeze only after the three real providers validate the shape (docs/adr/0004).
 */

/** Cordis service key under which the v1 coordination facade is provided (spec pp.15-16). Part of the v1 contract. */
export const COORDINATION_SERVICE_KEY = 'conductableCoordinationV1' as const
