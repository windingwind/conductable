/**
 * Bound conductor configuration view (`BoundClientV1.conductor`, D327, PI-04).
 *
 * Views take no caller: identity is the principal the access service bound this client to.
 * When `@conductable/conductor` is absent or uninstalled, `BoundClientV1.conductor` answers
 * `UNAVAILABLE` (preserving R05 optionality).
 */
import type { Disposer, ResultV1 } from '../common/index.js'
import type {
  ConductorCommandReceiptV1,
  ConductorConfigEventV1,
  ConductorConfigSnapshotV1,
  ConductorSubscriptionV1,
  RemoveConductorBindingInputV1,
  SetConductorEnabledInputV1,
  UpsertConductorBindingInputV1,
} from './types.js'

/**
 * Named read-only queries of the bound conductor view.
 * Requires `conductor.read` authority (owner or authorized administrator; lower-privileged
 * principals receive `FORBIDDEN`).
 */
export interface ConductorQueriesV1 {
  /** Fetches the current conductor configuration snapshot and lifecycle status (`conductor.read`). */
  getConfig: { readonly input: Record<string, never>; readonly output: ConductorConfigSnapshotV1 }
}

/**
 * Named commands of the bound conductor view (idempotent via `requestId`).
 * Every mutation requires `conductor.configure` authority on the host's personal/admin scope
 * (owner or explicitly granted administrator; non-owner agents cannot redirect conductor bindings).
 */
export interface ConductorCommandsV1 {
  /** Enables or disables conductor automation without touching durable business truth (`conductor.configure`). */
  setEnabled: { readonly input: SetConductorEnabledInputV1; readonly output: ConductorCommandReceiptV1 }
  /** Adds or updates a serializable conductor level binding keyed by `binding.participantId` (`conductor.configure`). */
  upsertBinding: { readonly input: UpsertConductorBindingInputV1; readonly output: ConductorCommandReceiptV1 }
  /** Removes a conductor level binding by `participantId` (`conductor.configure`). */
  removeBinding: { readonly input: RemoveConductorBindingInputV1; readonly output: ConductorCommandReceiptV1 }
}

/** Conductor configuration operations exposed on `BoundClientV1.conductor`. */
export interface ConductorClientV1 {
  /** Runs a read-only query (`conductor.read`); `FORBIDDEN` once invalidated, `UNAVAILABLE` if conductor is absent. */
  query<K extends keyof ConductorQueriesV1>(
    name: K,
    input: ConductorQueriesV1[K]['input'],
  ): Promise<ResultV1<ConductorQueriesV1[K]['output']>>
  /** Runs a command (`conductor.configure`); a reused `requestId` with another payload returns `CONFLICT`. */
  command<K extends keyof ConductorCommandsV1>(
    name: K,
    input: ConductorCommandsV1[K]['input'],
  ): Promise<ResultV1<ConductorCommandsV1[K]['output']>>
  /** Subscribes to conductor config and status events (`conductor.read`, with optional cursor replay); ends when invalidated. */
  subscribe(listener: (event: ConductorConfigEventV1) => void, filter?: ConductorSubscriptionV1): Disposer
}
