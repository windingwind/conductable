/**
 * Typed JSON-RPC client for the Codex App Server stdio protocol.
 *
 * Enforces exact `RequestId` typing (no string/number aliasing), fail-closed duplicate
 * server-request handling, native `serverRequest/resolved` invalidation, generation
 * fencing, streaming UTF-8 decoding, listener exception isolation, per-request timeouts,
 * `stdin.write()` back-pressure queuing, and post-close frame rejection.
 */
import { StringDecoder } from 'node:string_decoder'
import type { Disposer } from '@conductable/api-v1/common'
import type { InitializeParams } from './protocol/InitializeParams.js'
import type { InitializeResponse } from './protocol/InitializeResponse.js'
import type { RequestId } from './protocol/RequestId.js'
import type { ServerNotification } from './protocol/ServerNotification.js'
import type { ServerRequest } from './protocol/ServerRequest.js'
import type { ThreadReadParams } from './protocol/v2/ThreadReadParams.js'
import type { ThreadReadResponse } from './protocol/v2/ThreadReadResponse.js'
import type { ThreadResumeParams } from './protocol/v2/ThreadResumeParams.js'
import type { ThreadResumeResponse } from './protocol/v2/ThreadResumeResponse.js'
import type { ThreadStartParams } from './protocol/v2/ThreadStartParams.js'
import type { ThreadStartResponse } from './protocol/v2/ThreadStartResponse.js'
import type { TurnInterruptParams } from './protocol/v2/TurnInterruptParams.js'
import type { TurnInterruptResponse } from './protocol/v2/TurnInterruptResponse.js'
import type { TurnStartParams } from './protocol/v2/TurnStartParams.js'
import type { TurnStartResponse } from './protocol/v2/TurnStartResponse.js'
import type { TurnSteerParams } from './protocol/v2/TurnSteerParams.js'
import type { TurnSteerResponse } from './protocol/v2/TurnSteerResponse.js'
import type { CodexTransport } from './stdio-transport.js'

export { spawnCodexAppServer, type CodexTransport, type SpawnCodexOptions } from './stdio-transport.js'

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000

/** Wire-level JSON-RPC trace entry emitted when `onTrace` is configured. */
export interface TraceFrame {
  /** ISO-8601 timestamp when the frame was sent or received. */
  readonly ts: string
  /** Direction relative to this client (`"out"` sent, `"in"` received). */
  readonly dir: 'in' | 'out'
  /** Client connection generation that observed the frame. */
  readonly generation: number
  /** Raw JSON-RPC frame payload. */
  readonly frame: Record<string, unknown>
}

/** Server notification paired with its connection generation and monotonic sequence number. */
export interface NotificationEnvelope {
  /** Connection generation that received the notification. */
  readonly generation: number
  /** Strictly increasing per-connection event sequence number. */
  readonly sequence: number
  /** Typed Codex App Server notification payload. */
  readonly notification: ServerNotification
}

/** Server-initiated request paired with its generation and sequence for fenced resolution. */
export interface ServerRequestEnvelope {
  /** Connection generation that owns this pending request. */
  readonly generation: number
  /** Strictly increasing per-connection event sequence number. */
  readonly sequence: number
  /** Typed Codex App Server request payload. */
  readonly request: ServerRequest
}

/** Metadata emitted once when the underlying App Server transport closes. */
export interface CloseInfo {
  /** Generation of the closed client. */
  readonly generation: number
  /** Reason the transport closed (e.g. `"stdout_end"`, `"disposed"`). */
  readonly reason: string
  /** Server request IDs that were still pending at close and are now invalidated. */
  readonly expiredServerRequestIds: readonly RequestId[]
}

/** Options for constructing a `CodexAppServerClient`. */
export interface CodexAppServerClientOptions {
  /** Injected stdio or fake transport backing this client. */
  readonly transport: CodexTransport
  /** Monotonic connection generation for fencing responses; defaults to `1`. */
  readonly generation?: number
  /** Default per-request RPC timeout in milliseconds; defaults to `30_000` (0 disables). */
  readonly requestTimeoutMs?: number
  /** Optional observer invoked for every outbound and inbound JSON-RPC frame. */
  readonly onTrace?: (frame: TraceFrame) => void
}

interface PendingClientRequest {
  readonly method: string
  readonly resolve: (value: unknown) => void
  readonly reject: (err: Error) => void
  readonly timer: ReturnType<typeof setTimeout> | null
}

/** Stable internal error codes raised by `CodexAppServerClient` on invalid state or calls. */
export type CodexClientErrorCode =
  | 'CLOSED'
  | 'TIMEOUT'
  | 'STALE_GENERATION'
  | 'NOT_PENDING'
  | 'AMBIGUOUS_DUPLICATE'
  | 'INVALID_ID'
  | 'WRITE_FAILED'

/** Typed client-side error carrying safe operational context (never secrets or payloads). */
export class CodexClientError extends Error {
  /** Machine-readable client error classification. */
  readonly code: CodexClientErrorCode

  /** Creates a typed client error with a stable code and safe diagnostic message. */
  constructor(code: CodexClientErrorCode, message: string) {
    super(message)
    this.name = 'CodexClientError'
    this.code = code
  }
}

/** Error raised when the Codex App Server returns a JSON-RPC error object. */
export class CodexRpcError extends Error {
  /** Numeric JSON-RPC error code. */
  readonly code: number
  /** Optional structured error data from the server. */
  readonly data?: unknown

  /** Creates a typed RPC error carrying the server's code, message, and optional data. */
  constructor(code: number, message: string, data?: unknown) {
    super(`Codex RPC error (${code}): ${message}`)
    this.name = 'CodexRpcError'
    this.code = code
    this.data = data
  }
}

function isRequestId(value: unknown): value is RequestId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))
}

function errorTag(err: Error): string {
  const code = (err as NodeJS.ErrnoException).code
  return typeof code === 'string' && code.length > 0 ? code : err.name
}

function safeInvoke<T>(fn: (arg: T) => void, arg: T): void {
  try {
    fn(arg)
  } catch {
    // Isolate failing subscribers so one throwing listener never halts frame dispatch or crashes the host.
  }
}

/** Typed JSON-RPC client for a single Codex App Server connection generation. */
export class CodexAppServerClient {
  /** Connection generation used to fence server-request responses. */
  readonly generation: number
  private readonly transport: CodexTransport
  private readonly requestTimeoutMs: number
  private readonly onTrace: ((frame: TraceFrame) => void) | null
  private readonly decoder = new StringDecoder('utf8')
  private readonly pendingClient = new Map<RequestId, PendingClientRequest>()
  private readonly pendingServer = new Map<RequestId, RequestId>()
  private readonly ambiguousServerIds = new Set<RequestId>()
  private readonly notificationListeners = new Set<(ev: NotificationEnvelope) => void>()
  private readonly serverRequestListeners = new Set<(ev: ServerRequestEnvelope) => void>()
  private readonly closeListeners = new Set<(info: CloseInfo) => void>()
  private readonly writeQueue: Array<{ readonly payload: string; readonly requestId?: RequestId }> = []
  private writePaused = false
  private nextId = 1
  private sequence = 0
  private buffer = ''
  private closed = false

  /** Binds the client to an injected transport and starts reading newline-delimited frames. */
  constructor(options: CodexAppServerClientOptions) {
    this.transport = options.transport
    this.generation = options.generation ?? 1
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.onTrace = options.onTrace ?? null

    this.transport.stdout.on('data', (chunk: Buffer | string) => {
      if (this.closed) return
      const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk)
      this.handleData(text)
    })
    this.transport.stdout.on('end', () => this.handleClose('stdout_end'))
    this.transport.stdout.on('close', () => this.handleClose('stdout_close'))
    this.transport.stdout.on('error', (err: Error) => this.handleClose(`stdout_error:${errorTag(err)}`))
    this.transport.stdin.on('error', (err: Error) => this.handleClose(`stdin_error:${errorTag(err)}`))
    this.transport.stdin.on('drain', () => this.handleDrain())
    this.transport.onError?.((err: Error) => this.handleClose(`transport_error:${errorTag(err)}`))
  }

  /** Returns `true` once the transport has closed or `dispose()` has been called. */
  get isClosed(): boolean {
    return this.closed
  }

  /** Subscribes to server notifications; returns an idempotent disposer. */
  onNotification(listener: (ev: NotificationEnvelope) => void): Disposer {
    this.notificationListeners.add(listener)
    return () => { this.notificationListeners.delete(listener) }
  }

  /** Subscribes to server-initiated requests; returns an idempotent disposer. */
  onServerRequest(listener: (ev: ServerRequestEnvelope) => void): Disposer {
    this.serverRequestListeners.add(listener)
    return () => { this.serverRequestListeners.delete(listener) }
  }

  /** Subscribes to transport close notifications; returns an idempotent disposer. */
  onClose(listener: (info: CloseInfo) => void): Disposer {
    this.closeListeners.add(listener)
    return () => { this.closeListeners.delete(listener) }
  }

  /** Performs the `initialize` request followed by the `initialized` notification. */
  async initialize(params: InitializeParams): Promise<InitializeResponse> {
    const response = await this.request<InitializeResponse>('initialize', params)
    this.notify('initialized')
    return response
  }

  /** Starts a new Codex thread with optional per-thread configuration overrides. */
  threadStart(params: ThreadStartParams = {}): Promise<ThreadStartResponse> {
    return this.request<ThreadStartResponse>('thread/start', params)
  }

  /** Resumes an existing Codex thread by native thread ID. */
  threadResume(params: ThreadResumeParams): Promise<ThreadResumeResponse> {
    return this.request<ThreadResumeResponse>('thread/resume', params)
  }

  /** Reads thread metadata and optional turn history for a native thread ID. */
  threadRead(params: ThreadReadParams): Promise<ThreadReadResponse> {
    return this.request<ThreadReadResponse>('thread/read', params)
  }

  /** Starts a new turn on the specified thread. */
  turnStart(params: TurnStartParams): Promise<TurnStartResponse> {
    return this.request<TurnStartResponse>('turn/start', params)
  }

  /** Steers an already-active turn with additional user input. */
  turnSteer(params: TurnSteerParams): Promise<TurnSteerResponse> {
    return this.request<TurnSteerResponse>('turn/steer', params)
  }

  /** Requests interruption of an active turn. */
  turnInterrupt(params: TurnInterruptParams): Promise<TurnInterruptResponse> {
    return this.request<TurnInterruptResponse>('turn/interrupt', params)
  }

  /** Sends a JSON-RPC request and resolves with its `result` or rejects on RPC/timeout/close error. */
  request<T = unknown>(method: string, params?: unknown, timeoutMs = this.requestTimeoutMs): Promise<T> {
    if (this.closed) {
      return Promise.reject(new CodexClientError('CLOSED', `CodexAppServerClient is closed (method=${method})`))
    }
    const id: RequestId = this.nextId++
    const frame: Record<string, unknown> =
      params === undefined ? { jsonrpc: '2.0', id, method } : { jsonrpc: '2.0', id, method, params }

    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              const pending = this.pendingClient.get(id)
              if (!pending) return
              this.pendingClient.delete(id)
              pending.reject(new CodexClientError('TIMEOUT', `Codex RPC timed out (method=${method})`))
            }, timeoutMs)
          : null
      timer?.unref()

      this.pendingClient.set(id, { method, resolve: (v) => resolve(v as T), reject, timer })
      try {
        this.writeFrame(frame, id)
      } catch (err) {
        if (timer) clearTimeout(timer)
        this.pendingClient.delete(id)
        const tag = err instanceof Error ? errorTag(err) : 'unknown'
        this.handleClose(`write_error:${tag}`)
        reject(new CodexClientError('WRITE_FAILED', `Failed to write RPC frame (method=${method}, reason=${tag})`))
      }
    })
  }

  /** Sends a fire-and-forget JSON-RPC notification; throws if the client is closed. */
  notify(method: string, params?: unknown): void {
    if (this.closed) {
      throw new CodexClientError('CLOSED', `CodexAppServerClient is closed (notify=${method})`)
    }
    const frame: Record<string, unknown> =
      params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params }
    this.writeFrame(frame)
  }

  /** Resolves a pending server request; throws if closed, stale generation, or not pending. */
  respondToServerRequest(id: RequestId, generation: number, result: unknown): void {
    this.consumePendingServerRequest(id, generation)
    this.writeFrame({ jsonrpc: '2.0', id, result })
  }

  /** Rejects a pending server request with a JSON-RPC error; throws if closed or stale. */
  failServerRequest(id: RequestId, generation: number, code: number, message: string): void {
    this.consumePendingServerRequest(id, generation)
    this.writeFrame({ jsonrpc: '2.0', id, error: { code, message } })
  }

  /** Closes the client, invalidates pending requests, and closes the owned transport. */
  async dispose(): Promise<void> {
    this.handleClose('disposed')
    await this.transport.close()
  }

  private consumePendingServerRequest(id: RequestId, generation: number): void {
    if (!isRequestId(id)) {
      throw new CodexClientError('INVALID_ID', 'Server request id must be a string or finite number')
    }
    if (this.closed) {
      throw new CodexClientError('CLOSED', `CodexAppServerClient is closed; cannot resolve server request ${JSON.stringify(id)}`)
    }
    if (generation !== this.generation) {
      throw new CodexClientError('STALE_GENERATION', `Stale generation ${generation} for server request ${JSON.stringify(id)} (current=${this.generation})`)
    }
    if (this.ambiguousServerIds.has(id)) {
      throw new CodexClientError('AMBIGUOUS_DUPLICATE', `Server request ${JSON.stringify(id)} was invalidated by a duplicate arrival`)
    }
    if (!this.pendingServer.has(id)) {
      throw new CodexClientError('NOT_PENDING', `Server request ${JSON.stringify(id)} is not pending`)
    }
    this.pendingServer.delete(id)
  }

  private writeFrame(frame: Record<string, unknown>, requestId?: RequestId): void {
    if (this.onTrace) {
      safeInvoke(this.onTrace, { ts: new Date().toISOString(), dir: 'out', generation: this.generation, frame })
    }
    this.writeQueue.push(
      requestId !== undefined
        ? { payload: `${JSON.stringify(frame)}\n`, requestId }
        : { payload: `${JSON.stringify(frame)}\n` },
    )
    this.flushWrites()
  }

  private flushWrites(): void {
    while (!this.closed && !this.writePaused && this.writeQueue.length > 0) {
      const next = this.writeQueue.shift()
      if (next === undefined) break
      // Discard unsent request frames whose timeout already expired before reaching the wire.
      if (next.requestId !== undefined && !this.pendingClient.has(next.requestId)) continue
      const canContinue = this.transport.stdin.write(next.payload)
      if (!canContinue) this.writePaused = true
    }
  }

  private handleDrain(): void {
    this.writePaused = false
    try {
      this.flushWrites()
    } catch (err) {
      const tag = err instanceof Error ? errorTag(err) : 'unknown'
      this.handleClose(`write_error:${tag}`)
    }
  }

  private handleData(chunk: string): void {
    if (this.closed) return
    this.buffer += chunk
    let idx: number
    while (!this.closed && (idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx).trim()
      this.buffer = this.buffer.slice(idx + 1)
      if (!line) continue
      const parsed = parseJsonObject(line)
      if (parsed) this.handleMessage(parsed)
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    if (this.closed) return
    if (this.onTrace) {
      safeInvoke(this.onTrace, { ts: new Date().toISOString(), dir: 'in', generation: this.generation, frame: msg })
    }
    const hasId = isRequestId(msg['id'])
    const hasMethod = typeof msg['method'] === 'string'

    if (hasId && hasMethod) this.handleServerRequest(msg['id'] as RequestId, msg)
    else if (hasId && ('result' in msg || 'error' in msg)) this.handleClientResponse(msg['id'] as RequestId, msg)
    else if (hasMethod) this.handleNotification(msg)
  }

  private handleServerRequest(id: RequestId, msg: Record<string, unknown>): void {
    if (this.pendingServer.has(id) || this.ambiguousServerIds.has(id)) {
      this.pendingServer.delete(id)
      this.ambiguousServerIds.add(id)
      return
    }
    this.pendingServer.set(id, id)
    const envelope: ServerRequestEnvelope = {
      generation: this.generation,
      sequence: ++this.sequence,
      request: msg as unknown as ServerRequest,
    }
    for (const listener of this.serverRequestListeners) safeInvoke(listener, envelope)
  }

  private handleClientResponse(id: RequestId, msg: Record<string, unknown>): void {
    const pending = this.pendingClient.get(id)
    if (!pending) return
    this.pendingClient.delete(id)
    if (pending.timer) clearTimeout(pending.timer)

    if ('error' in msg && msg['error'] && typeof msg['error'] === 'object') {
      const errObj = msg['error'] as { code?: unknown; message?: unknown; data?: unknown }
      pending.reject(
        new CodexRpcError(
          typeof errObj.code === 'number' ? errObj.code : -32000,
          typeof errObj.message === 'string' ? errObj.message : 'Unknown RPC error',
          errObj.data,
        ),
      )
      return
    }
    pending.resolve(msg['result'])
  }

  private handleNotification(msg: Record<string, unknown>): void {
    if (msg['method'] === 'serverRequest/resolved' && msg['params'] && typeof msg['params'] === 'object') {
      const reqId = (msg['params'] as Record<string, unknown>)['requestId']
      if (isRequestId(reqId)) {
        this.pendingServer.delete(reqId)
        this.ambiguousServerIds.delete(reqId)
      }
    }
    const envelope: NotificationEnvelope = {
      generation: this.generation,
      sequence: ++this.sequence,
      notification: msg as unknown as ServerNotification,
    }
    for (const listener of this.notificationListeners) safeInvoke(listener, envelope)
  }

  private handleClose(reason: string): void {
    if (this.closed) return
    this.closed = true
    this.writeQueue.length = 0
    this.writePaused = false
    this.decoder.end()

    const expiredServerRequestIds = Array.from(this.pendingServer.values())
    this.pendingServer.clear()
    this.ambiguousServerIds.clear()

    const err = new CodexClientError('CLOSED', `CodexAppServerClient closed (${reason})`)
    for (const pending of this.pendingClient.values()) {
      if (pending.timer) clearTimeout(pending.timer)
      pending.reject(err)
    }
    this.pendingClient.clear()

    const info: CloseInfo = { generation: this.generation, reason, expiredServerRequestIds }
    for (const listener of this.closeListeners) safeInvoke(listener, info)
  }
}

function parseJsonObject(line: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(line)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    // Ignore non-JSON diagnostic lines written to stdout by the child process.
    return null
  }
}
