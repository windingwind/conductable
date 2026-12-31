/**
 * Public SessionServiceV1 facade contract exposed under Cordis service key `conductableSessionV1` (spec pp.16-17).
 * Consumers use this facade exclusively and never import provider or session implementations.
 */
import type {
  CommandReceiptStatus,
  CommandReceiptV1,
  ConductableErrorV1,
  Disposer,
  IsoTimestamp,
  Page,
  RequestId,
} from '../common/index.js'
import type {
  CreateSessionInputV1,
  CreateSessionReceiptDataV1,
  HistoryEntryV1,
  HistoryQueryV1,
  MessageAttachmentV1,
  RequestDecisionV1,
  RuntimeCommandKind,
} from './commands.js'
import type { RuntimeEventKind, RuntimeEventV1 } from './events.js'
import type { ExecutionRef, ProviderInstanceId, SessionId } from './ids.js'
import type { CapabilitySet, SessionObservation } from './observation.js'
import type { DiscoverQueryV1, ProviderRegistrationV1 } from './provider.js'

/** Query parameters for listing sessions across one or all registered providers. */
export interface ListSessionsQueryV1 extends DiscoverQueryV1 {
  /** Optional provider instance filter. */
  readonly providerInstanceId?: ProviderInstanceId
}

/** Durable command ledger record returned by `SessionServiceV1.query('commandStatus', ...)`. */
export interface CommandStatusV1 {
  /** Caller-supplied idempotency key. */
  readonly requestId: RequestId
  /** Operation name (`create` or a `RuntimeCommandKind`). */
  readonly operation: 'create' | RuntimeCommandKind
  /** Canonical session ID if known. */
  readonly sessionId?: SessionId
  /** Target provider instance ID. */
  readonly providerInstanceId: ProviderInstanceId
  /** Initial synchronous receipt status returned to the caller. */
  readonly receiptStatus: CommandReceiptStatus
  /** Current reconciled ledger state (`accepted` != `completed`). */
  readonly state: 'accepted' | 'completed' | 'failed' | 'rejected' | 'in-doubt'
  /** Timestamp when the command was first recorded. */
  readonly createdAt: IsoTimestamp
  /** Timestamp of the latest ledger transition. */
  readonly updatedAt: IsoTimestamp
  /** Structured error when `state` is `rejected`, `failed`, or `in-doubt`. */
  readonly error?: ConductableErrorV1
  /** Optional JSON-serializable settlement details. */
  readonly detail?: Readonly<Record<string, unknown>>
}

/** Named read-only queries supported by `SessionServiceV1.query` (spec p.17). */
export interface SessionQueriesV1 {
  /** Lists sessions across registered providers without waking cold agents. */
  list: { readonly input: ListSessionsQueryV1; readonly output: Page<SessionObservation> }
  /** Retrieves the latest projection for a single session by canonical `SessionId`. */
  get: { readonly input: { readonly sessionId: SessionId }; readonly output: SessionObservation }
  /** Reads paginated native transcript history when the provider supports `session.history`. */
  history: { readonly input: { readonly sessionId: SessionId } & HistoryQueryV1; readonly output: Page<HistoryEntryV1> }
  /** Queries three-axis capabilities for a session or provider instance. */
  capabilities: {
    readonly input: { readonly sessionId?: SessionId; readonly providerInstanceId?: ProviderInstanceId }
    readonly output: CapabilitySet
  }
  /** Queries durable command ledger status by `requestId`. */
  commandStatus: { readonly input: { readonly requestId: RequestId }; readonly output: CommandStatusV1 }
}

/** Named side-effecting commands supported by `SessionServiceV1.command` (spec p.17). */
export interface SessionCommandsV1 {
  /** Creates a managed session on the target provider instance. */
  create: {
    readonly input: { readonly providerInstanceId: ProviderInstanceId } & CreateSessionInputV1
    readonly output: CommandReceiptV1<CreateSessionReceiptDataV1>
  }
  /** Resumes a cold session or adopts an observed session. */
  resume: {
    readonly input: { readonly sessionId: SessionId; readonly requestId: RequestId; readonly adopt?: boolean }
    readonly output: CommandReceiptV1
  }
  /** Sends a message to a live session. */
  send: {
    readonly input: {
      readonly sessionId: SessionId
      readonly requestId: RequestId
      readonly content: string
      readonly attachments?: readonly MessageAttachmentV1[]
    }
    readonly output: CommandReceiptV1
  }
  /** Steers an in-flight execution. */
  steer: {
    readonly input: { readonly sessionId: SessionId; readonly requestId: RequestId; readonly content: string }
    readonly output: CommandReceiptV1
  }
  /** Interrupts an active execution. */
  interrupt: {
    readonly input: {
      readonly sessionId: SessionId
      readonly requestId: RequestId
      readonly execution?: ExecutionRef
      readonly reason?: string
    }
    readonly output: CommandReceiptV1
  }
  /** Detaches from a managed or adopted session without deleting its data. */
  detach: {
    readonly input: { readonly sessionId: SessionId; readonly requestId: RequestId; readonly reason?: string }
    readonly output: CommandReceiptV1
  }
  /** Resolves an active pending native request bound by digest and generation. */
  resolveRequest: {
    readonly input: {
      readonly sessionId: SessionId
      readonly requestId: RequestId
      readonly nativeRequestId: string
      readonly actionDigest: string
      readonly generation: number
      readonly decision: RequestDecisionV1
    }
    readonly output: CommandReceiptV1
  }
}

/** Subscription filter for `SessionServiceV1.subscribe`. */
export interface SessionEventFilterV1 {
  /** Optional provider instance filter. */
  readonly providerInstanceId?: ProviderInstanceId
  /** Optional canonical session ID filter. */
  readonly sessionId?: SessionId
  /** Optional subset of event kinds to receive. */
  readonly kinds?: readonly RuntimeEventKind[]
}

/** Callback invoked for each matching `RuntimeEventV1`. */
export type SessionEventListenerV1 = (event: RuntimeEventV1) => void

/** Versioned v1 session service contract (spec p.16). */
export interface SessionServiceV1 {
  /** Exact semantic version of the v1 session contract served by this instance. */
  readonly apiVersion: string
  /** Executes a read-only named query. */
  query<K extends keyof SessionQueriesV1>(
    name: K,
    input: SessionQueriesV1[K]['input'],
  ): Promise<SessionQueriesV1[K]['output']>
  /** Executes a side-effecting named command and returns its immediate receipt. */
  command<K extends keyof SessionCommandsV1>(
    name: K,
    input: SessionCommandsV1[K]['input'],
  ): Promise<SessionCommandsV1[K]['output']>
  /** Registers a runtime provider and returns an idempotent disposer that fences its generation. */
  register(kind: 'provider', spec: ProviderRegistrationV1): Disposer
  /** Subscribes to normalized runtime events matching `filter`; returns an idempotent disposer. */
  subscribe(filter: SessionEventFilterV1, listener: SessionEventListenerV1): Disposer
}
