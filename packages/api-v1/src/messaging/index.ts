/**
 * @conductable/api-v1/messaging — public contract (NOT YET DEFINED, W0 scaffold).
 *
 * Owner: W3 (R03). Spec pp.17, 26, 29.
 *
 * To define:
 * - Query: inbox, deliveryStatus
 * - Command: send, reply, ack (sender identity bound by host at authenticated ingress, never a payload field)
 * - Registration: register('endpoint', EndpointProviderV1), register('wakeupPolicy', ...)
 * - DTOs: Message (id, from, to, scopeId, taskId?, replyTo?, correlationId, causationId?, kind,
 *   content, delivery inbox|wake|batch), delivery states accepted / delivered / processed / IN_DOUBT.
 *
 * Contract rules: DTOs are JSON-serializable, carry stable ids / revision / pagination, contain no
 * live handles or secrets. Request schemas are strict; response/event readers tolerate new optional
 * fields. Freeze only after the three real providers validate the shape (docs/adr/0004).
 */

/** Cordis service key under which the v1 messaging facade is provided (spec pp.15-16). Part of the v1 contract. */
export const MESSAGING_SERVICE_KEY = 'conductableMessagingV1' as const
