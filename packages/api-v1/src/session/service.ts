/**
 * Session service under Cordis key `conductableSessionV1` (spec pp.16-17, ADR-0007 §2).
 * The service object carries registrations only; session operations are reachable solely through a
 * bound client (`AccessServiceV1.authenticate(...).session`), so no consumer gets a default owner view.
 */
import type { Disposer } from '../common/index.js'
import type { ProviderRegistrationV1 } from './provider.js'
import type { ToolAttachmentResolverV1 } from './tool-attachment.js'

/** Registrations accepted by the session service; each returns an idempotent disposer. */
export interface SessionRegistryV1 {
  /** Exact semantic version of the v1 session contract served by this instance. */
  readonly apiVersion: string
  /**
   * Registers a runtime provider. The registration handle binds the provider's event source:
   * session checks instance, generation, session and command ownership of every event (M3), then
   * restores persisted ownership (`RuntimeProviderV1.restoreOwnership`) before reconciling (M4, M15).
   * A duplicate active id throws a `CONFLICT` `ConductableErrorV1`; the disposer fences the generation.
   */
  register(kind: 'provider', spec: ProviderRegistrationV1): Disposer
  /** Registers the single tool attachment resolver (ADR-0006 §3); a second active resolver throws `CONFLICT`. */
  register(kind: 'toolAttachmentResolver', resolver: ToolAttachmentResolverV1): Disposer
}
