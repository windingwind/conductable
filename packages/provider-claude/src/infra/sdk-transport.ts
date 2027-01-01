/**
 * Real `@anthropic-ai/claude-agent-sdk@0.3.358` transport for `@conductable/provider-claude`.
 *
 * Always honors explicit `configDir` regardless of auth method, serializes in-process
 * `process.env.CLAUDE_CONFIG_DIR` reads so overlapping operations never leak profiles, and pins
 * the pre-allocated UUID via SDK `sessionId` on the first turn (`resume` thereafter).
 */
import {
  getSessionMessages,
  listSessions,
  query,
  type CanUseTool,
  type Options,
  type Query,
  type SDKMessage,
  type SessionMessage,
} from '@anthropic-ai/claude-agent-sdk'
import type { HistoryEntryV1 } from '@conductable/api-v1/session'
import {
  NOOP_LOGGER,
  type ClaudeLogger,
  type ClaudeRuntimeTransport,
  type ClaudeStreamEvent,
  type ClaudeTurnHandle,
  type ClaudeTurnParams,
  type PersistedClaudeSession,
  type ResolvedClaudeProviderConfig,
} from '../domain/types.js'

let configDirQueue: Promise<void> = Promise.resolve()
let activeConfigDirOverride: { readonly saved: string | undefined } | null = null
const noopRelease = (): void => undefined

/**
 * Serializes in-process operations that read `process.env.CLAUDE_CONFIG_DIR` (`getSessionMessages`,
 * `listSessions`) so overlapping scoped and unscoped reads cannot observe or leave stale values.
 */
export async function withSerializedConfigDir<T>(
  configDir: string | null,
  fn: () => Promise<T>,
): Promise<T> {
  const previousTurn = configDirQueue
  let release: () => void = noopRelease
  configDirQueue = new Promise<void>((resolve) => {
    release = resolve
  })
  await previousTurn
  const saved = process.env['CLAUDE_CONFIG_DIR']
  if (configDir !== null) {
    activeConfigDirOverride = { saved }
    process.env['CLAUDE_CONFIG_DIR'] = configDir
  }
  try {
    return await fn()
  } finally {
    if (configDir !== null) {
      if (saved === undefined) delete process.env['CLAUDE_CONFIG_DIR']
      else process.env['CLAUDE_CONFIG_DIR'] = saved
      activeConfigDirOverride = null
    }
    release()
  }
}

/**
 * Builds subprocess environment, always honoring explicit `configDir` regardless of auth method,
 * and shielding unscoped turns from any temporary in-process `CLAUDE_CONFIG_DIR` override.
 */
export function buildSubprocessEnv(
  configDir: string | null,
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...baseEnv }
  if (configDir !== null) {
    env['CLAUDE_CONFIG_DIR'] = configDir
  } else if (baseEnv === process.env && activeConfigDirOverride !== null) {
    if (activeConfigDirOverride.saved === undefined) delete env['CLAUDE_CONFIG_DIR']
    else env['CLAUDE_CONFIG_DIR'] = activeConfigDirOverride.saved
  }
  return env
}

/** Production `ClaudeRuntimeTransport` backed by the pinned Claude Agent SDK (0.3.358). */
export class ClaudeSdkTransport implements ClaudeRuntimeTransport {
  constructor(
    private readonly config: ResolvedClaudeProviderConfig,
    private readonly logger: ClaudeLogger = NOOP_LOGGER,
  ) {}

  /** Starts a real Claude Code turn via `sdk.query()` with explicit preset and settingSources. */
  startTurn(params: ClaudeTurnParams): ClaudeTurnHandle {
    const options = this.buildQueryOptions(params)
    const activeQuery = query({ prompt: params.prompt, options })
    return {
      events: streamSdkMessages(activeQuery),
      interrupt: async () => {
        await activeQuery.interrupt()
      },
      close: () => {
        activeQuery.close()
      },
    }
  }

  /** Reads native persisted transcript messages via serialized `getSessionMessages`. */
  async listHistory(nativeId: string, cwd: string): Promise<readonly HistoryEntryV1[]> {
    return withSerializedConfigDir(this.config.configDir, async () => {
      try {
        const messages = await getSessionMessages(nativeId, { dir: cwd })
        return messages.map(toHistoryEntry)
      } catch (err) {
        // Documented fallback: unreadable or not-yet-flushed transcript returns empty history.
        this.logger.warn('claude-sdk listHistory failed; returning empty list', {
          nativeId,
          reason: err instanceof Error ? err.name : 'unknown',
        })
        return []
      }
    })
  }

  /** Discovers persisted Claude sessions on disk without waking cold processes. */
  async discoverPersisted(workspaceRoot?: string): Promise<readonly PersistedClaudeSession[]> {
    return withSerializedConfigDir(this.config.configDir, async () => {
      try {
        const sessions = await listSessions(workspaceRoot ? { dir: workspaceRoot } : undefined)
        return sessions.map((s) => ({
          nativeId: s.sessionId,
          cwd: s.cwd ?? workspaceRoot ?? process.cwd(),
          ...(s.customTitle ?? s.summary ? { title: s.customTitle ?? s.summary } : {}),
        }))
      } catch (err) {
        // Documented fallback: missing/empty config dir returns no discovered sessions.
        this.logger.warn('claude-sdk discoverPersisted failed; returning empty list', {
          reason: err instanceof Error ? err.name : 'unknown',
        })
        return []
      }
    })
  }

  private buildQueryOptions(params: ClaudeTurnParams): Options {
    const env = buildSubprocessEnv(this.config.configDir)
    const canUseTool: CanUseTool = async (toolName, input, opts) => {
      const outcome = await params.onPermissionRequest({
        requestId: opts.requestId,
        toolUseId: opts.toolUseID,
        toolName,
        input,
        ...(opts.title ? { title: opts.title } : {}),
        ...(opts.decisionReason ? { decisionReason: opts.decisionReason } : {}),
        ...(opts.mcpServer ? { mcpServer: opts.mcpServer } : {}),
        signal: opts.signal,
      })
      return outcome.kind === 'allow'
        ? { behavior: 'allow' }
        : { behavior: 'deny', message: outcome.message }
    }

    return {
      cwd: params.cwd,
      env,
      ...(params.resumeNativeId
        ? { resume: params.resumeNativeId }
        : params.sessionId
          ? { sessionId: params.sessionId }
          : {}),
      ...(this.config.model ? { model: this.config.model } : {}),
      systemPrompt: {
        type: 'preset',
        preset: 'claude_code',
        ...(this.config.appendSystemPrompt ? { append: this.config.appendSystemPrompt } : {}),
      },
      settingSources: [...this.config.settingSources],
      permissionMode: this.config.permissionMode,
      persistSession: true,
      ...(Object.keys(this.config.mcpServers).length > 0
        ? { mcpServers: this.config.mcpServers as NonNullable<Options['mcpServers']> }
        : {}),
      canUseTool,
    }
  }
}

async function* streamSdkMessages(activeQuery: Query): AsyncGenerator<ClaudeStreamEvent, void> {
  for await (const msg of activeQuery) {
    for (const ev of mapSdkMessage(msg)) yield ev
  }
}

function mapSdkMessage(msg: SDKMessage): readonly ClaudeStreamEvent[] {
  if (msg.type === 'system' && msg.subtype === 'init') {
    return [
      {
        kind: 'init',
        nativeSessionId: msg.session_id,
        model: msg.model,
        claudeCodeVersion: msg.claude_code_version,
      },
    ]
  }
  if (msg.type === 'system' && (msg.subtype === 'hook_started' || msg.subtype === 'hook_response')) {
    return [{ kind: 'hook_observation', hookEvent: msg.hook_event }]
  }
  if (msg.type === 'assistant') {
    return extractAssistantText(msg.message.content)
  }
  if (msg.type === 'result') {
    const out: ClaudeStreamEvent[] = []
    if ('deferred_tool_use' in msg && msg.deferred_tool_use) {
      out.push({
        kind: 'deferred_tool_use',
        toolUseId: msg.deferred_tool_use.id,
        toolName: msg.deferred_tool_use.name,
        input: msg.deferred_tool_use.input,
      })
    }
    out.push({
      kind: 'result',
      isError: msg.is_error,
      stopReason: msg.stop_reason,
      ...(msg.terminal_reason ? { terminalReason: msg.terminal_reason } : {}),
      ...('result' in msg && typeof msg.result === 'string' ? { resultText: msg.result } : {}),
    })
    return out
  }
  return []
}

function extractAssistantText(content: unknown): readonly ClaudeStreamEvent[] {
  if (!Array.isArray(content)) return []
  const events: ClaudeStreamEvent[] = []
  for (const block of content) {
    if (isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string') {
      events.push({ kind: 'assistant_text', text: block['text'] })
    }
  }
  return events
}

/** Maps an SDK `SessionMessage` into a v1 `HistoryEntryV1`, preserving correlated `tool_result` IDs. */
export function toHistoryEntry(msg: SessionMessage): HistoryEntryV1 {
  const role = msg.type === 'user' || msg.type === 'assistant' ? msg.type : 'unknown'
  const completedToolUseIds = extractCompletedToolUseIds(msg.message)
  return {
    id: msg.uuid,
    role,
    content: extractMessageText(msg.message),
    ...(completedToolUseIds.length > 0 ? { metadata: { completedToolUseIds } } : {}),
  }
}

function extractCompletedToolUseIds(message: unknown): readonly string[] {
  if (!isRecord(message)) return []
  const content = message['content']
  if (!Array.isArray(content)) return []
  const ids: string[] = []
  for (const block of content) {
    if (isRecord(block) && block['type'] === 'tool_result' && typeof block['tool_use_id'] === 'string') {
      ids.push(block['tool_use_id'])
    }
  }
  return ids
}

function extractMessageText(message: unknown): string {
  if (typeof message === 'string') return message
  if (!isRecord(message)) return ''
  const content = message['content']
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (isRecord(block) && typeof block['text'] === 'string' ? block['text'] : ''))
    .filter((s) => s.length > 0)
    .join('\n')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
