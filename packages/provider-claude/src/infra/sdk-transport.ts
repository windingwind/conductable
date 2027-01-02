/**
 * Real `@anthropic-ai/claude-agent-sdk@0.3.358` transport for `@conductable/provider-claude`.
 *
 * Constructs child environments strictly from an allowlist (preventing other providers' credentials
 * from leaking into Claude's Bash tool), never mutates `process.env.CLAUDE_CONFIG_DIR` across
 * awaits (running cross-profile SDK reads in an isolated child Node process), and pins allocated
 * UUIDs via SDK `sessionId` on the first turn.
 */
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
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
import type { HistoryEntryV1, ResolvedToolAttachmentV1 } from '@conductable/api-v1/session'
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
import {
  readPendingSessions,
  removePendingSession,
  writePendingSession,
} from './pending-session-store.js'

/** Explicit environment allowlist passed to Claude Code subprocesses (m6). */
export const CLAUDE_SUBPROCESS_ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TZ',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'NO_COLOR',
  'FORCE_COLOR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
] as const

/** Typed error thrown when durable pending-session persistence has no configured profile dir. */
class PersistenceUnavailableError extends Error {
  readonly code = 'UNAVAILABLE'
  constructor() {
    super('Cannot persist pre-turn session without configDir or CLAUDE_CONFIG_DIR.')
    this.name = 'PersistenceUnavailableError'
  }
}

const SDK_ENTRY_PATH = createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk')

/**
 * Builds an allowlisted subprocess environment (no other providers' credentials leak to Claude)
 * and always honors explicit `configDir` regardless of auth method.
 */
export function buildSubprocessEnv(
  configDir: string | null,
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {}
  for (const key of CLAUDE_SUBPROCESS_ENV_ALLOWLIST) {
    if (baseEnv[key] !== undefined) env[key] = baseEnv[key]
  }
  if (configDir !== null) {
    env['CLAUDE_CONFIG_DIR'] = configDir
  }
  return env
}

/**
 * Merges static config MCP servers with an optional per-dispatch stdio `ResolvedToolAttachmentV1`.
 * Never mutates `baseMcpServers` and never copies `launch.env` into Claude's subprocess environment.
 */
export function buildMcpServers(
  baseMcpServers: Readonly<Record<string, unknown>>,
  toolAttachment?: ResolvedToolAttachmentV1,
): NonNullable<Options['mcpServers']> | undefined {
  const merged: Record<string, unknown> = { ...baseMcpServers }
  if (toolAttachment?.launch.kind === 'mcp-stdio') {
    const { serverName, command, args, env } = toolAttachment.launch
    merged[serverName] = {
      type: 'stdio',
      command,
      args: [...args],
      env: { ...env },
    }
  }
  return Object.keys(merged).length > 0 ? (merged as NonNullable<Options['mcpServers']>) : undefined
}

/** Builds minimal env `{ CLAUDE_CONFIG_DIR, PATH, HOME }` for local transcript-read child processes. */
export function buildScopedReadEnv(
  configDir: string,
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string | undefined> {
  return {
    CLAUDE_CONFIG_DIR: configDir,
    ...(baseEnv['PATH'] !== undefined ? { PATH: baseEnv['PATH'] } : {}),
    ...(baseEnv['HOME'] !== undefined ? { HOME: baseEnv['HOME'] } : {}),
  }
}

/** Runs an SDK history/discovery read in a child Node process when `configDir` differs from host env. */
function runScopedSdkRead<T>(
  configDir: string,
  op: 'listHistory' | 'discoverPersisted',
  payload: Readonly<Record<string, unknown>>,
): Promise<T> {
  const script = [
    `const sdk = await import(${JSON.stringify(SDK_ENTRY_PATH)});`,
    `const arg = JSON.parse(process.argv[1]);`,
    op === 'listHistory'
      ? `const out = await sdk.getSessionMessages(arg.nativeId, { dir: arg.cwd });`
      : `const out = await sdk.listSessions(arg.workspaceRoot ? { dir: arg.workspaceRoot } : undefined);`,
    `process.stdout.write(JSON.stringify(out));`,
  ].join(' ')
  return new Promise<T>((resolve, reject) => {
    execFile(
      process.execPath,
      ['--input-type=module', '-e', script, JSON.stringify(payload)],
      { env: buildScopedReadEnv(configDir), maxBuffer: 10 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          reject(err)
          return
        }
        try {
          resolve(JSON.parse(stdout) as T)
        } catch (parseErr) {
          reject(parseErr)
        }
      },
    )
  })
}

/** Production `ClaudeRuntimeTransport` backed by the pinned Claude Agent SDK (0.3.358). */
export class ClaudeSdkTransport implements ClaudeRuntimeTransport {
  constructor(
    private readonly config: ResolvedClaudeProviderConfig,
    private readonly logger: ClaudeLogger = NOOP_LOGGER,
    private readonly queryFn: typeof query = query,
  ) {}

  /** Starts a real Claude Code turn via `sdk.query()` with explicit preset and settingSources. */
  startTurn(params: ClaudeTurnParams): ClaudeTurnHandle {
    const options = this.buildQueryOptions(params)
    const activeQuery = this.queryFn({ prompt: params.prompt, options })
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

  /** Persists pre-turn session identity under a durable profile dir, or rejects if unavailable. */
  async persistPendingSession(session: PersistedClaudeSession): Promise<void> {
    const dir = this.resolveDurableConfigDir()
    if (!dir) throw new PersistenceUnavailableError()
    writePendingSession(dir, { ...session, pending: true })
  }

  /** Clears pre-turn pending entry once SDK `init` confirms native transcript persistence. */
  async clearPendingSession(nativeId: string): Promise<void> {
    const dir = this.resolveDurableConfigDir()
    if (dir) removePendingSession(dir, nativeId)
  }

  /** Reads native persisted transcript messages without mutating host `process.env.CLAUDE_CONFIG_DIR`. */
  async listHistory(nativeId: string, cwd: string): Promise<readonly HistoryEntryV1[]> {
    try {
      const messages = await this.readMessages(nativeId, cwd)
      return messages.map(toHistoryEntry)
    } catch (err) {
      // Documented fallback: unreadable or not-yet-flushed transcript returns empty history.
      this.logger.warn('claude-sdk listHistory failed; returning empty list', {
        nativeId,
        reason: err instanceof Error ? err.name : 'unknown',
      })
      return []
    }
  }

  /** Discovers persisted Claude sessions on disk (preserving pending provenance) without waking agents. */
  async discoverPersisted(workspaceRoot?: string): Promise<readonly PersistedClaudeSession[]> {
    const byId = new Map<string, PersistedClaudeSession>()
    const durableDir = this.resolveDurableConfigDir()
    if (durableDir) {
      for (const pending of readPendingSessions(durableDir)) {
        if (!workspaceRoot || pending.cwd === workspaceRoot) {
          byId.set(pending.nativeId, { ...pending, pending: true })
        }
      }
    }
    try {
      const sessions = await this.readSessionList(workspaceRoot)
      for (const s of sessions) {
        byId.set(s.sessionId, {
          nativeId: s.sessionId,
          cwd: s.cwd ?? workspaceRoot ?? process.cwd(),
          ...(s.customTitle ?? s.summary ? { title: s.customTitle ?? s.summary } : {}),
          pending: false,
        })
      }
    } catch (err) {
      // Documented fallback: missing/empty config dir returns only pending/empty list.
      this.logger.warn('claude-sdk discoverPersisted failed; returning partial list', {
        reason: err instanceof Error ? err.name : 'unknown',
      })
    }
    return [...byId.values()]
  }

  private resolveDurableConfigDir(): string | null {
    const candidate = this.config.configDir ?? process.env['CLAUDE_CONFIG_DIR'] ?? null
    return candidate && candidate.trim().length > 0 ? candidate : null
  }

  private async readMessages(nativeId: string, cwd: string): Promise<SessionMessage[]> {
    if (this.config.configDir !== null && this.config.configDir !== process.env['CLAUDE_CONFIG_DIR']) {
      return runScopedSdkRead<SessionMessage[]>(this.config.configDir, 'listHistory', { nativeId, cwd })
    }
    return getSessionMessages(nativeId, { dir: cwd })
  }

  private async readSessionList(
    workspaceRoot?: string,
  ): Promise<Array<{ sessionId: string; cwd?: string; customTitle?: string; summary?: string }>> {
    if (this.config.configDir !== null && this.config.configDir !== process.env['CLAUDE_CONFIG_DIR']) {
      return runScopedSdkRead(
        this.config.configDir,
        'discoverPersisted',
        workspaceRoot ? { workspaceRoot } : {},
      )
    }
    return listSessions(workspaceRoot ? { dir: workspaceRoot } : undefined)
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

    const mcpServers = buildMcpServers(this.config.mcpServers, params.toolAttachment)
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
      ...(mcpServers ? { mcpServers } : {}),
      canUseTool,
    }
  }
}

async function* streamSdkMessages(activeQuery: Query): AsyncGenerator<ClaudeStreamEvent, void> {
  let sawExplicitCancellation = false
  try {
    for await (const msg of activeQuery) {
      for (const ev of mapSdkMessage(msg)) {
        if (
          ev.kind === 'result' &&
          (ev.stopReason === 'interrupted' ||
            ev.terminalReason === 'aborted_streaming' ||
            ev.terminalReason === 'aborted_tools')
        ) {
          sawExplicitCancellation = true
        }
        yield ev
      }
    }
  } catch (err) {
    // Claude Code 2.1.358 yields an explicit aborted_streaming/aborted_tools result before
    // throwing a trailing "returned an error result" Error; preserve that explicit cancellation
    // while letting any error without explicit cancellation evidence propagate as uncertain.
    if (sawExplicitCancellation) return
    throw err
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
