/**
 * Pure normalization mappers from Codex App Server thread/turn payloads to v1 Session DTOs.
 */
import {
  asCursor,
  conductableError,
  type ConductableErrorV1,
  type IsoTimestamp,
  type PageV1,
} from '@conductable/api-v1/common'
import {
  asNativeSessionId,
  makeSessionRef,
  type CapabilitySet,
  type CapabilityState,
  type ExecutionRef,
  type HistoryEntryV1,
  type HistoryQueryV1,
  type NativeSessionState,
  type ObservationConfidence,
  type ObservationSource,
  type PendingRequest,
  type ProviderInstanceId,
  type ResolvedToolAttachmentV1,
  type SessionActivity,
  type SessionCapability,
  type SessionConnectivity,
  type SessionLifecycle,
  type SessionObservation,
  type SessionOwnership,
  type SessionRef,
  type WorkspaceRef,
} from '@conductable/api-v1/session'
import type { JsonValue } from '../infra/protocol/serde_json/JsonValue.js'
import type { Thread } from '../infra/protocol/v2/Thread.js'
import type { ThreadItem } from '../infra/protocol/v2/ThreadItem.js'
import type { Turn } from '../infra/protocol/v2/Turn.js'

/** Static set of v1 capabilities implemented by `@conductable/provider-codex`. */
export const CODEX_SUPPORTED_CAPABILITIES: readonly SessionCapability[] = [
  'session.discover',
  'session.create',
  'session.createEmpty',
  'session.resume',
  'session.send',
  'session.steer',
  'session.interrupt',
  'session.detach',
  'session.adopt',
  'session.history',
  'session.toolAttachment',
  'request.approval',
  'request.question',
] as const

/** Local session tracking state merged with Codex thread snapshots to form `SessionObservation`. */
export interface TrackedSessionState {
  /** Canonical session reference. */
  readonly ref: SessionRef
  /** Current lifecycle state (`cold`, `live`, or `archived`). */
  lifecycle: SessionLifecycle
  /** Ownership mode (`managed`, `adopted`, or `observed`). */
  ownership: SessionOwnership
  /** Current turn execution activity. */
  activity: SessionActivity
  /** Native session state (`reserved` before first native write, `created` once allocated). */
  nativeState?: NativeSessionState
  /** Optional workspace bound to this thread. */
  workspace?: WorkspaceRef
  /** Optional active turn execution reference. */
  execution?: ExecutionRef
  /** Optional human-readable thread title. */
  title?: string
}

/** Builds a normalized `SessionObservation` from tracked session state and active pending requests. */
export function buildSessionObservation(
  state: TrackedSessionState,
  connectivity: SessionConnectivity,
  pendingRequests: readonly PendingRequest[],
  generation: number,
  observedAt: IsoTimestamp,
  source: ObservationSource,
  confidence: ObservationConfidence,
  sequence?: number,
): SessionObservation {
  return {
    ref: state.ref,
    lifecycle: state.lifecycle,
    ownership: state.ownership,
    activity: state.activity,
    connectivity,
    ...(state.nativeState ? { nativeState: state.nativeState } : {}),
    ...(state.workspace ? { workspace: state.workspace } : {}),
    ...(state.execution ? { execution: state.execution } : {}),
    pendingRequests,
    ...(state.title !== undefined ? { title: state.title } : {}),
    observedAt,
    source,
    confidence,
    generation,
    ...(sequence !== undefined ? { sequence } : {}),
  }
}

/** Extracts a `TrackedSessionState` from a Codex `Thread` snapshot while preserving ownership. */
export function trackedStateFromThread(
  providerInstanceId: ProviderInstanceId,
  thread: Thread,
  existing?: TrackedSessionState,
): TrackedSessionState {
  const ref = existing?.ref ?? makeSessionRef(providerInstanceId, asNativeSessionId(thread.id))
  const isActive = thread.status.type === 'active'
  const lifecycle: SessionLifecycle =
    thread.status.type === 'notLoaded' ? 'cold' : 'live'
  const title = existing?.title ?? (thread.name ?? undefined)
  const workspace: WorkspaceRef | undefined =
    existing?.workspace ?? (thread.cwd ? { rootPath: thread.cwd } : undefined)

  return {
    ref,
    lifecycle,
    ownership: existing?.ownership ?? 'observed',
    activity: isActive ? 'running' : 'idle',
    nativeState: 'created',
    ...(workspace ? { workspace } : {}),
    ...(isActive && existing?.execution ? { execution: existing.execution } : {}),
    ...(title !== undefined ? { title } : {}),
  }
}

/** Builds Codex per-thread `mcp_servers` config from a resolved `mcp-stdio` tool attachment. */
export function buildToolAttachmentConfig(
  attachment: ResolvedToolAttachmentV1,
): { ok: true; config: { [key in string]?: JsonValue } } | { ok: false; error: ConductableErrorV1 } {
  const { launch } = attachment
  if (launch.kind !== 'mcp-stdio' || !launch.serverName || !launch.command) {
    return {
      ok: false,
      error: conductableError('UNSUPPORTED', 'Codex supports only mcp-stdio tool attachments'),
    }
  }
  return {
    ok: true,
    config: {
      mcp_servers: {
        [launch.serverName]: {
          command: launch.command,
          args: [...launch.args],
          env: { ...launch.env },
        },
      },
    },
  }
}

function capState(
  supported: boolean,
  available: boolean,
  authorized: boolean,
  reason?: string,
): CapabilityState {
  return reason !== undefined
    ? { supported, available, authorized, reason }
    : { supported, available, authorized }
}

/** Evaluates three-axis `CapabilitySet` for the Codex provider or a specific tracked session. */
export function buildCodexCapabilities(
  providerInstanceId: ProviderInstanceId,
  observedAt: IsoTimestamp,
  connectivity: SessionConnectivity,
  session?: TrackedSessionState,
): CapabilitySet {
  const connected = connectivity === 'connected'
  const isObserved = session?.ownership === 'observed'
  const isRunning = session?.activity === 'running'
  const isLive = session?.lifecycle === 'live'
  const canMutate = !isObserved
  const obsReason = isObserved ? 'Observed sessions are read-only until explicitly adopted' : undefined

  const capabilities: Record<string, CapabilityState> = {
    'session.discover': capState(true, connected, true),
    'session.create': capState(true, connected, true),
    'session.createEmpty': capState(true, connected, true),
    'session.resume': capState(true, connected, true),
    'session.adopt': capState(true, connected, true),
    'session.history': capState(true, connected, true),
    'session.toolAttachment': capState(true, connected, true),
    'session.send': capState(true, connected && (!session || isLive), canMutate, obsReason),
    'session.steer': capState(true, connected && isRunning, canMutate, obsReason),
    'session.interrupt': capState(
      true,
      connected && isRunning,
      canMutate,
      obsReason ?? (!isRunning ? 'No active turn to interrupt' : undefined),
    ),
    'session.detach': capState(true, connected && (!session || isLive), canMutate, obsReason),
    'request.approval': capState(true, connected, canMutate, obsReason),
    'request.question': capState(true, connected, canMutate, obsReason),
    'request.replay': capState(false, false, false, 'Stdio App Server restart invalidates in-memory callbacks'),
  }

  return {
    providerInstanceId,
    ...(session ? { sessionRef: session.ref } : {}),
    capabilities,
    observedAt,
  }
}

function itemToHistoryEntry(item: ThreadItem, turnId: string): HistoryEntryV1 | null {
  if (item.type === 'userMessage') {
    const text = item.content
      .map((part) => (part.type === 'text' ? part.text : `[${part.type}]`))
      .join('\n')
    return { id: item.id, role: 'user', content: text, turnId }
  }
  if (item.type === 'agentMessage') {
    return { id: item.id, role: 'assistant', content: item.text, turnId }
  }
  if (item.type === 'mcpToolCall') {
    return {
      id: item.id,
      role: 'tool',
      content: `${item.server}.${item.tool} (${item.status})`,
      turnId,
    }
  }
  return null
}

/** Converts Codex thread turns into a cursor-paginated `PageV1<HistoryEntryV1>`. */
export function mapTurnsToHistoryPage(
  turns: readonly Turn[],
  query?: HistoryQueryV1,
): PageV1<HistoryEntryV1> {
  const entries: HistoryEntryV1[] = []
  for (const turn of turns) {
    for (const item of turn.items) {
      const entry = itemToHistoryEntry(item, turn.id)
      if (entry) entries.push(entry)
    }
  }

  const offset = query?.cursor ? Number.parseInt(query.cursor, 10) : 0
  const safeOffset = Number.isFinite(offset) && offset >= 0 ? offset : 0
  const limit = query?.limit ?? entries.length
  const slice = entries.slice(safeOffset, safeOffset + limit)
  const nextOffset = safeOffset + slice.length
  return nextOffset < entries.length
    ? { items: slice, nextCursor: asCursor(String(nextOffset)) }
    : { items: slice }
}
