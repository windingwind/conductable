/**
 * @conductable/api-v1/organization — public contract (NOT YET DEFINED, W0 scaffold).
 *
 * Owner: W3 (R02). Spec pp.17, 18, 19, 30, 31.
 *
 * To define:
 * - Query: participants, relations, explainAuthority
 * - Command: commit (typed change set + expectedRevision), bindEndpoint, revoke
 * - Registration: register('policy', ...)
 * - DTOs: Participant (id, kind agent|human|service, name, rev), Unit/Scope, EndpointBinding
 *   (participantId, endpointRef, primary?, epoch, status), Relation (from, kind, to, scopeId, rev), Grant.
 *
 * Contract rules: DTOs are JSON-serializable, carry stable ids / revision / pagination, contain no
 * live handles or secrets. Request schemas are strict; response/event readers tolerate new optional
 * fields. Freeze only after the three real providers validate the shape (docs/adr/0004).
 */

/** Cordis service key under which the v1 organization facade is provided (spec pp.15-16). Part of the v1 contract. */
export const ORGANIZATION_SERVICE_KEY = 'conductableOrganizationV1' as const
