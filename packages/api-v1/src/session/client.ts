/**
 * Bound session view (`BoundClientV1.session`, ADR-0007 §2). No method takes a caller: identity is
 * the principal the access service bound this view to. Every call re-checks binding validity and
 * authority, and returns a `ResultV1`; expected failures never reject.
 */
import type { Disposer, PageQueryV1, PageV1, RequestId, ResultV1 } from '../common/index.js'
import type { CreateSessionInputV1, HistoryEntryV1, HistoryQueryV1, MessageAttachmentV1, RequestDecisionV1 } from './commands.js'
import type { RuntimeEventKind, RuntimeEventV1 } from './events.js'
import type { ExecutionRef, ProviderInstanceId, SessionId } from './ids.js'
import type { SessionCommandReceiptV1, SessionCommandRecordV1 } from './ledger.js'
import type { CapabilitySet, SessionConnectivity, SessionObservation } from './observation.js'
import type { DiscoverQueryV1 } from './provider.js'
import type { ToolAttachmentRef } from './tool-attachment.js'

/** Paged session listing across one or all providers; only sessions the principal may read are returned. */
export interface SessionListQueryV1 extends DiscoverQueryV1 {
  /** Optional provider instance filter. */
  readonly providerInstanceId?: ProviderInstanceId
}

/** Paged query input for listing registered runtime provider instances. */
export interface ListProvidersQueryV1 extends PageQueryV1 {
  /** Optional harness kind filter (e.g. `'dsh'`, `'codex'`, `'claude'`). */
  readonly harnessKind?: string
}

/** Read-only summary of one registered runtime provider instance (`session.query('providers', ...)`). */
export interface ProviderSummaryV1 {
  /** Registered provider instance identifier (e.g. `'dsh:local'`, `'codex:local'`, `'claude:local'`). */
  readonly providerInstanceId: ProviderInstanceId
  /** Harness / runtime kind reported by the provider (e.g. `'dsh'`, `'codex'`, `'claude'`). */
  readonly harnessKind: string
  /** Optional runtime version reported by the provider. */
  readonly runtimeVersion?: string
  /** Current transport connectivity of the provider instance. */
  readonly connectivity: SessionConnectivity
  /** Three-axis capability set evaluated for the bound principal. */
  readonly capabilities: CapabilitySet
}

/** Named read-only queries of the bound session view. */
export interface SessionClientQueriesV1 {
  /** Lists registered provider instances visible to the bound principal without waking cold agents. */
  providers: { readonly input: ListProvidersQueryV1; readonly output: PageV1<ProviderSummaryV1> }
  /** Lists readable sessions without waking cold agents. */
  list: { readonly input: SessionListQueryV1; readonly output: PageV1<SessionObservation> }
  /** Latest projection of one session; `NOT_FOUND` also when the principal may not read it. */
  get: { readonly input: { readonly sessionId: SessionId }; readonly output: SessionObservation }
  /** Paged native history (`session.history`). */
  history: { readonly input: { readonly sessionId: SessionId } & HistoryQueryV1; readonly output: PageV1<HistoryEntryV1> }
  /** Three-axis capabilities of a session or provider instance, `authorized` evaluated for the principal. */
  capabilities: {
    readonly input: { readonly sessionId?: SessionId; readonly providerInstanceId?: ProviderInstanceId }
    readonly output: CapabilitySet
  }
  /** Ledger record of one of the principal's own commands; another identity's requestId is `NOT_FOUND`. */
  commandStatus: { readonly input: { readonly requestId: RequestId }; readonly output: SessionCommandRecordV1 }
}

/** Named side-effecting commands of the bound session view; each is recorded in the session ledger. */
export interface SessionClientCommandsV1 {
  /**
   * Creates a managed session; with `toolAttachmentRef`, the ADR-0006 resolve → create → confirm → prompt
   * order applies and the resolver sees the bound principal's namespace as `requester`.
   */
  create: { readonly input: { readonly providerInstanceId: ProviderInstanceId } & CreateSessionInputV1 }
  /**
   * Resumes a cold session or adopts an observed one; an adopting resume may attach tools via
   * `toolAttachmentRef`, checked against the bound principal's namespace exactly as on create.
   */
  resume: {
    readonly input: {
      readonly sessionId: SessionId
      readonly requestId: RequestId
      readonly adopt?: boolean
      readonly toolAttachmentRef?: ToolAttachmentRef
    }
  }
  /** Sends a message to a live session. */
  send: {
    readonly input: {
      readonly sessionId: SessionId
      readonly requestId: RequestId
      readonly content: string
      readonly attachments?: readonly MessageAttachmentV1[]
    }
  }
  /** Steers an in-flight execution. */
  steer: { readonly input: { readonly sessionId: SessionId; readonly requestId: RequestId; readonly content: string } }
  /** Interrupts an active execution. */
  interrupt: {
    readonly input: {
      readonly sessionId: SessionId
      readonly requestId: RequestId
      readonly execution?: ExecutionRef
      readonly reason?: string
    }
  }
  /** Detaches from a managed or adopted session without deleting its data. */
  detach: { readonly input: { readonly sessionId: SessionId; readonly requestId: RequestId; readonly reason?: string } }
  /** Resolves a pending native request bound by digest and generation; mismatches are `CONFLICT` or `EXPIRED`. */
  resolveRequest: {
    readonly input: {
      readonly sessionId: SessionId
      readonly requestId: RequestId
      readonly nativeRequestId: string
      readonly actionDigest: string
      readonly generation: number
      readonly decision: RequestDecisionV1
    }
  }
}

/** Subscription filter for `SessionClientV1.subscribe`; events outside the principal's read authority are never delivered. */
export interface SessionEventFilterV1 {
  /** Optional provider instance filter. */
  readonly providerInstanceId?: ProviderInstanceId
  /** Optional canonical session ID filter. */
  readonly sessionId?: SessionId
  /** Optional subset of event kinds to receive. */
  readonly kinds?: readonly RuntimeEventKind[]
}

/** Callback invoked for each matching `RuntimeEventV1`; a throwing listener never affects other subscribers. */
export type SessionEventListenerV1 = (event: RuntimeEventV1) => void

/** Session operations exposed to a bound client. */
export interface SessionClientV1 {
  /** Runs a read-only query; `FORBIDDEN` once the client is invalidated. */
  query<K extends keyof SessionClientQueriesV1>(
    name: K,
    input: SessionClientQueriesV1[K]['input'],
  ): Promise<ResultV1<SessionClientQueriesV1[K]['output']>>
  /**
   * Runs a command in ADR-0007 §7 order: verify binding, look up history (replay or `CONFLICT`),
   * authorize, reserve, dispatch, settle. Rejections before the reservation are errors with no record.
   */
  command<K extends keyof SessionClientCommandsV1>(
    name: K,
    input: SessionClientCommandsV1[K]['input'],
  ): Promise<ResultV1<SessionCommandReceiptV1>>
  /** Subscribes to readable runtime events; the subscription ends when the client is invalidated. */
  subscribe(filter: SessionEventFilterV1, listener: SessionEventListenerV1): Disposer
}
