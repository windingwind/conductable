/**
 * Core domain types, configuration defaults, transport SPI, and action-digest helper for
 * @conductable/provider-claude. Keeps internal transport abstractions decoupled from Cordis.
 */
import { createHash } from 'node:crypto'
import { canonicalJson, type JsonValue } from '@conductable/api-v1/common'
import type {
  HistoryEntryV1,
  ProviderInstanceId,
  ResolvedToolAttachmentV1,
  SessionCapability,
  WorkspaceRef,
} from '@conductable/api-v1/session'
import { asProviderInstanceId } from '@conductable/api-v1/session'

/** Supported Claude Code filesystem setting sources. */
export type ClaudeSettingSource = 'user' | 'project' | 'local'

/** Supported Claude Code permission modes (never expands beyond user-configured policy). */
export type ClaudePermissionMode = 'default' | 'acceptEdits' | 'plan'

/** Logger interface injected from Cordis `ctx.logger` (never uses `console.*`). */
export interface ClaudeLogger {
  /** Logs an informational message with optional safe metadata. */
  info(message: string, detail?: Readonly<Record<string, unknown>>): void
  /** Logs a warning message with optional safe metadata. */
  warn(message: string, detail?: Readonly<Record<string, unknown>>): void
  /** Logs an error message with optional safe metadata. */
  error(message: string, detail?: Readonly<Record<string, unknown>>): void
}

/** Package-private no-op logger used as default when no host logger is injected. */
export const NOOP_LOGGER: ClaudeLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

/** Configuration options for creating a `@conductable/provider-claude` runtime provider. */
export interface ClaudeProviderConfig {
  /** Stable, persisted provider instance ID (default: `'claude:local'`). */
  readonly providerInstanceId?: ProviderInstanceId
  /** Human-readable provider display name. */
  readonly displayName?: string
  /** Explicit filesystem settings sources (default: `['user', 'project', 'local']`). */
  readonly settingSources?: readonly ClaudeSettingSource[]
  /** Optional text appended to the `claude_code` system prompt preset. */
  readonly appendSystemPrompt?: string
  /** Permission mode passed to Claude Code (default: `'default'`). */
  readonly permissionMode?: ClaudePermissionMode
  /** Optional model override (defaults to Claude Code's configured model). */
  readonly model?: string
  /** Optional `CLAUDE_CONFIG_DIR` override for isolated test/dev profiles. */
  readonly configDir?: string
  /** Optional default workspace root when `create()` omits `workspace`. */
  readonly defaultWorkspace?: WorkspaceRef
  /** Optional in-process SDK MCP server configs injected into every managed turn. */
  readonly mcpServers?: Readonly<Record<string, unknown>>
  /** Maximum ms `create({ initialPrompt })` waits for SDK `init` before returning `IN_DOUBT` (default: `15000`). */
  readonly initTimeoutMs?: number
}

/** Resolved, immutable configuration with all defaults applied once at construction. */
export interface ResolvedClaudeProviderConfig {
  /** Stable provider instance ID. */
  readonly providerInstanceId: ProviderInstanceId
  /** Human-readable provider display name. */
  readonly displayName: string
  /** Explicit filesystem settings sources. */
  readonly settingSources: readonly ClaudeSettingSource[]
  /** Optional text appended to the `claude_code` preset. */
  readonly appendSystemPrompt: string | null
  /** Permission mode passed to Claude Code. */
  readonly permissionMode: ClaudePermissionMode
  /** Optional model override. */
  readonly model: string | null
  /** Optional `CLAUDE_CONFIG_DIR` override. */
  readonly configDir: string | null
  /** Optional default workspace root. */
  readonly defaultWorkspace: WorkspaceRef | null
  /** In-process SDK MCP server configs. */
  readonly mcpServers: Readonly<Record<string, unknown>>
  /** Maximum ms `create({ initialPrompt })` waits for SDK `init` confirmation. */
  readonly initTimeoutMs: number
}

/** Pinned SDK / bundled CLI runtime version identifier reported in `ProviderDescriptorV1`. */
export const CLAUDE_RUNTIME_VERSION = 'sdk-0.3.358/cli-2.1.358' as const

/** Package version reported in `ProviderDescriptorV1`. */
export const CLAUDE_PROVIDER_VERSION = '0.0.0' as const

/** Static capabilities supported by `@conductable/provider-claude`. */
export const CLAUDE_SUPPORTED_CAPABILITIES: readonly SessionCapability[] = [
  'session.discover',
  'session.create',
  'session.createEmpty',
  'session.resume',
  'session.send',
  'session.interrupt',
  'session.detach',
  'session.adopt',
  'session.history',
  'session.toolAttachment',
  'request.approval',
] as const

/** Default configuration values declared once alongside their types. */
export const DEFAULT_CLAUDE_PROVIDER_CONFIG: ResolvedClaudeProviderConfig = {
  providerInstanceId: asProviderInstanceId('claude:local'),
  displayName: 'Claude Code',
  settingSources: ['user', 'project', 'local'],
  appendSystemPrompt: null,
  permissionMode: 'default',
  model: null,
  configDir: null,
  defaultWorkspace: null,
  mcpServers: {},
  initTimeoutMs: 15_000,
}

/** Resolves optional user config into a fully defaulted immutable config record. */
export function resolveClaudeConfig(input?: ClaudeProviderConfig): ResolvedClaudeProviderConfig {
  return {
    providerInstanceId: input?.providerInstanceId ?? DEFAULT_CLAUDE_PROVIDER_CONFIG.providerInstanceId,
    displayName: input?.displayName ?? DEFAULT_CLAUDE_PROVIDER_CONFIG.displayName,
    settingSources: input?.settingSources ? [...input.settingSources] : DEFAULT_CLAUDE_PROVIDER_CONFIG.settingSources,
    appendSystemPrompt: input?.appendSystemPrompt ?? null,
    permissionMode: input?.permissionMode ?? DEFAULT_CLAUDE_PROVIDER_CONFIG.permissionMode,
    model: input?.model ?? null,
    configDir: input?.configDir ?? null,
    defaultWorkspace: input?.defaultWorkspace ?? null,
    mcpServers: input?.mcpServers ? { ...input.mcpServers } : DEFAULT_CLAUDE_PROVIDER_CONFIG.mcpServers,
    initTimeoutMs: input?.initTimeoutMs ?? DEFAULT_CLAUDE_PROVIDER_CONFIG.initTimeoutMs,
  }
}

/** Permission request raised by a live `canUseTool` callback during a Claude turn. */
export interface ClaudePermissionPrompt {
  /** Native control request ID from Claude Code. */
  readonly requestId: string
  /** Tool use ID within the assistant message. */
  readonly toolUseId: string
  /** Tool name requested by Claude. */
  readonly toolName: string
  /** Raw tool arguments (used only to compute `actionDigest`; never echoed in errors). */
  readonly input: Readonly<Record<string, unknown>>
  /** Optional human-readable prompt title from the bridge. */
  readonly title?: string
  /** Optional reason why permission was requested. */
  readonly decisionReason?: string
  /** Optional MCP server provenance (`source: 'sdk'` for host-injected servers). */
  readonly mcpServer?: { readonly name: string; readonly source: string }
  /** Abort signal fired if the turn is interrupted or the process terminates. */
  readonly signal: AbortSignal
}

/** Decision returned back to the Claude Code `canUseTool` callback. */
export type ClaudePermissionOutcome =
  | { readonly kind: 'allow' }
  | { readonly kind: 'deny'; readonly message: string }

/** Normalized stream events emitted by `ClaudeRuntimeTransport.startTurn`. */
export type ClaudeStreamEvent =
  | {
      readonly kind: 'init'
      readonly nativeSessionId: string
      readonly model?: string
      readonly claudeCodeVersion?: string
    }
  | { readonly kind: 'assistant_text'; readonly text: string }
  | {
      readonly kind: 'deferred_tool_use'
      readonly toolUseId: string
      readonly toolName: string
      readonly input: Readonly<Record<string, unknown>>
    }
  | {
      /** Labelled observation from a Claude hook; never used to infer authorization. */
      readonly kind: 'hook_observation'
      readonly hookEvent: string
      readonly toolName?: string
      readonly toolUseId?: string
    }
  | {
      readonly kind: 'result'
      readonly isError: boolean
      readonly stopReason: string | null
      readonly terminalReason?: string
      readonly resultText?: string
    }

/** Parameters passed to `ClaudeRuntimeTransport.startTurn`. */
export interface ClaudeTurnParams {
  /** Prompt text sent to Claude Code. */
  readonly prompt: string
  /** Working directory for the Claude Code session. */
  readonly cwd: string
  /** Pre-allocated UUID pinned via SDK `sessionId` on the first turn of a new session. */
  readonly sessionId?: string
  /** Existing native session UUID passed via SDK `resume` on subsequent turns. */
  readonly resumeNativeId?: string
  /** Optional non-persisted stdio MCP tool attachment injected for this turn only (ADR-0006). */
  readonly toolAttachment?: ResolvedToolAttachmentV1
  /** Callback invoked when Claude Code requests live tool permission (`canUseTool`). */
  readonly onPermissionRequest: (prompt: ClaudePermissionPrompt) => Promise<ClaudePermissionOutcome>
}

/** Handle to an active Claude Code turn managed by the transport. */
export interface ClaudeTurnHandle {
  /** Stream of normalized events for this turn. */
  readonly events: AsyncIterable<ClaudeStreamEvent>
  /** Requests graceful interruption of the active turn. */
  interrupt(): Promise<void>
  /** Forcefully closes the underlying process/transport. */
  close(): void
}

/** Metadata for a persisted Claude session discovered on disk without waking the agent. */
export interface PersistedClaudeSession {
  /** Native Claude session UUID. */
  readonly nativeId: string
  /** Workspace root path where the session was created. */
  readonly cwd: string
  /** Optional human-readable session title. */
  readonly title?: string
  /** True when discovered from pre-turn pending storage (no native SDK transcript yet). */
  readonly pending?: boolean
}

/** Injected transport seam decoupling `ClaudeRuntimeProvider` from SDK subprocess I/O. */
export interface ClaudeRuntimeTransport {
  /** Starts a new or resumed Claude turn and returns its stream + control handle. */
  startTurn(params: ClaudeTurnParams): ClaudeTurnHandle
  /** Reads persisted native transcript messages for `nativeId` in `cwd`. */
  listHistory(nativeId: string, cwd: string): Promise<readonly HistoryEntryV1[]>
  /** Optional cold discovery of persisted sessions on disk. */
  discoverPersisted?(workspaceRoot?: string): Promise<readonly PersistedClaudeSession[]>
  /** Optional pre-turn persistence for `create()` without `initialPrompt` so restarts never return NOT_FOUND. */
  persistPendingSession?(session: PersistedClaudeSession): Promise<void>
  /** Optional cleanup once the first SDK `init` confirms native transcript persistence on disk. */
  clearPendingSession?(nativeId: string): Promise<void>
}

function toCanonicalJsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : toCanonicalJsonValue(item)))
  if (typeof value === 'object') {
    const out: Record<string, JsonValue> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        Object.defineProperty(out, k, {
          value: toCanonicalJsonValue(v),
          enumerable: true,
          configurable: true,
          writable: true,
        })
      }
    }
    return out
  }
  return String(value)
}

/**
 * Computes a deterministic `sha256:<hex>` action digest using RFC 8785 canonical JSON
 * (`@conductable/api-v1/common`'s `canonicalJson`), binding `(toolName, input)` without leaking payloads.
 */
export function computeActionDigest(toolName: string, input: Readonly<Record<string, unknown>>): string {
  const canonical = canonicalJson(toCanonicalJsonValue({ toolName, input }))
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`
}
