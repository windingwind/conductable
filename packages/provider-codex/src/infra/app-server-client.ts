import { spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import type { Disposer } from '@fleet/api-v1/common'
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

export interface CodexTransport {
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr?: Readable
  close(): void | Promise<void>
}

export interface SpawnCodexOptions {
  readonly codexBin?: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  readonly onStderr?: (chunk: string) => void
}

export interface TraceFrame {
  readonly ts: string
  readonly dir: 'in' | 'out'
  readonly generation: number
  readonly frame: Record<string, unknown>
}

export interface NotificationEnvelope {
  readonly generation: number
  readonly sequence: number
  readonly notification: ServerNotification
}

export interface ServerRequestEnvelope {
  readonly generation: number
  readonly sequence: number
  readonly request: ServerRequest
}

export interface CloseInfo {
  readonly generation: number
  readonly reason: string
  readonly expiredServerRequestIds: readonly RequestId[]
}

export interface CodexAppServerClientOptions {
  readonly transport: CodexTransport
  readonly generation?: number
  readonly onTrace?: (frame: TraceFrame) => void
}

interface PendingClientRequest {
  readonly method: string
  readonly resolve: (value: unknown) => void
  readonly reject: (err: Error) => void
}

export class CodexRpcError extends Error {
  readonly code: number
  readonly data?: unknown

  constructor(code: number, message: string, data?: unknown) {
    super(`Codex RPC error (${code}): ${message}`)
    this.name = 'CodexRpcError'
    this.code = code
    this.data = data
  }
}

export function spawnCodexAppServer(options: SpawnCodexOptions = {}): CodexTransport {
  const bin = options.codexBin ?? 'codex'
  const args = ['app-server', '--stdio', ...(options.args ?? [])]
  const child: ChildProcessByStdio<Writable, Readable, Readable> = spawn(bin, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  if (options.onStderr) {
    const onStderr = options.onStderr
    child.stderr.on('data', (chunk: Buffer) => onStderr(chunk.toString('utf8')))
  }

  let closed = false
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    close(): Promise<void> {
      if (closed) return Promise.resolve()
      closed = true
      return new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve()
          return
        }
        const timer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL')
          }
        }, 3000)
        timer.unref()
        child.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
        try {
          child.stdin.end()
        } catch {
          // ignore if already ended
        }
        child.kill('SIGTERM')
      })
    },
  }
}

export class CodexAppServerClient {
  readonly generation: number
  private readonly transport: CodexTransport
  private readonly onTrace?: (frame: TraceFrame) => void
  private readonly pendingClient = new Map<string, PendingClientRequest>()
  private readonly pendingServer = new Map<string, RequestId>()
  private readonly notificationListeners = new Set<(ev: NotificationEnvelope) => void>()
  private readonly serverRequestListeners = new Set<(ev: ServerRequestEnvelope) => void>()
  private readonly closeListeners = new Set<(info: CloseInfo) => void>()
  private nextId = 1
  private sequence = 0
  private buffer = ''
  private closed = false

  constructor(options: CodexAppServerClientOptions) {
    this.transport = options.transport
    this.generation = options.generation ?? 1
    if (options.onTrace) this.onTrace = options.onTrace

    this.transport.stdout.on('data', (chunk: Buffer | string) => {
      this.handleData(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
    })
    this.transport.stdout.on('end', () => this.handleClose('stdout_end'))
    this.transport.stdout.on('close', () => this.handleClose('stdout_close'))
    this.transport.stdout.on('error', (err: Error) => this.handleClose(`stdout_error:${err.message}`))
  }

  get isClosed(): boolean {
    return this.closed
  }

  onNotification(listener: (ev: NotificationEnvelope) => void): Disposer {
    this.notificationListeners.add(listener)
    return () => {
      this.notificationListeners.delete(listener)
    }
  }

  onServerRequest(listener: (ev: ServerRequestEnvelope) => void): Disposer {
    this.serverRequestListeners.add(listener)
    return () => {
      this.serverRequestListeners.delete(listener)
    }
  }

  onClose(listener: (info: CloseInfo) => void): Disposer {
    this.closeListeners.add(listener)
    return () => {
      this.closeListeners.delete(listener)
    }
  }

  async initialize(params: InitializeParams): Promise<InitializeResponse> {
    const response = await this.request<InitializeResponse>('initialize', params)
    this.notify('initialized')
    return response
  }

  threadStart(params: ThreadStartParams = {}): Promise<ThreadStartResponse> {
    return this.request<ThreadStartResponse>('thread/start', params)
  }

  threadResume(params: ThreadResumeParams): Promise<ThreadResumeResponse> {
    return this.request<ThreadResumeResponse>('thread/resume', params)
  }

  threadRead(params: ThreadReadParams): Promise<ThreadReadResponse> {
    return this.request<ThreadReadResponse>('thread/read', params)
  }

  turnStart(params: TurnStartParams): Promise<TurnStartResponse> {
    return this.request<TurnStartResponse>('turn/start', params)
  }

  turnSteer(params: TurnSteerParams): Promise<TurnSteerResponse> {
    return this.request<TurnSteerResponse>('turn/steer', params)
  }

  turnInterrupt(params: TurnInterruptParams): Promise<TurnInterruptResponse> {
    return this.request<TurnInterruptResponse>('turn/interrupt', params)
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error(`CodexAppServerClient is closed (method=${method})`))
    }
    const id = this.nextId++
    const key = String(id)
    const frame: Record<string, unknown> =
      params === undefined
        ? { jsonrpc: '2.0', id, method }
        : { jsonrpc: '2.0', id, method, params }

    return new Promise<T>((resolve, reject) => {
      this.pendingClient.set(key, {
        method,
        resolve: (value) => resolve(value as T),
        reject,
      })
      try {
        this.writeFrame(frame)
      } catch (err) {
        this.pendingClient.delete(key)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) {
      throw new Error(`CodexAppServerClient is closed (notify=${method})`)
    }
    const frame: Record<string, unknown> =
      params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params }
    this.writeFrame(frame)
  }

  respondToServerRequest(id: RequestId, generation: number, result: unknown): void {
    if (this.closed) {
      throw new Error(`CodexAppServerClient is closed; cannot respond to server request ${String(id)}`)
    }
    if (generation !== this.generation) {
      throw new Error(
        `Stale generation ${generation} for server request ${String(id)} (current=${this.generation})`,
      )
    }
    const key = String(id)
    if (!this.pendingServer.has(key)) {
      throw new Error(`Server request ${String(id)} is not pending`)
    }
    this.pendingServer.delete(key)
    this.writeFrame({ jsonrpc: '2.0', id, result })
  }

  failServerRequest(id: RequestId, generation: number, code: number, message: string): void {
    if (this.closed) {
      throw new Error(`CodexAppServerClient is closed; cannot fail server request ${String(id)}`)
    }
    if (generation !== this.generation) {
      throw new Error(
        `Stale generation ${generation} for server request ${String(id)} (current=${this.generation})`,
      )
    }
    const key = String(id)
    if (!this.pendingServer.has(key)) {
      throw new Error(`Server request ${String(id)} is not pending`)
    }
    this.pendingServer.delete(key)
    this.writeFrame({ jsonrpc: '2.0', id, error: { code, message } })
  }

  async dispose(): Promise<void> {
    this.handleClose('disposed')
    await this.transport.close()
  }

  private writeFrame(frame: Record<string, unknown>): void {
    this.onTrace?.({
      ts: new Date().toISOString(),
      dir: 'out',
      generation: this.generation,
      frame,
    })
    this.transport.stdin.write(`${JSON.stringify(frame)}\n`)
  }

  private handleData(chunk: string): void {
    this.buffer += chunk
    let idx: number
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx).trim()
      this.buffer = this.buffer.slice(idx + 1)
      if (!line) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      this.handleMessage(parsed as Record<string, unknown>)
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    this.onTrace?.({
      ts: new Date().toISOString(),
      dir: 'in',
      generation: this.generation,
      frame: msg,
    })

    const hasId = 'id' in msg && msg['id'] !== undefined && msg['id'] !== null
    const hasMethod = typeof msg['method'] === 'string'

    if (hasId && hasMethod) {
      const id = msg['id'] as RequestId
      this.pendingServer.set(String(id), id)
      const seq = ++this.sequence
      const envelope: ServerRequestEnvelope = {
        generation: this.generation,
        sequence: seq,
        request: msg as unknown as ServerRequest,
      }
      for (const listener of this.serverRequestListeners) listener(envelope)
      return
    }

    if (hasId && ('result' in msg || 'error' in msg)) {
      const key = String(msg['id'])
      const pending = this.pendingClient.get(key)
      if (!pending) return
      this.pendingClient.delete(key)
      if ('error' in msg && msg['error'] && typeof msg['error'] === 'object') {
        const errObj = msg['error'] as { code?: unknown; message?: unknown; data?: unknown }
        pending.reject(
          new CodexRpcError(
            typeof errObj.code === 'number' ? errObj.code : -32000,
            typeof errObj.message === 'string' ? errObj.message : 'Unknown RPC error',
            errObj.data,
          ),
        )
      } else {
        pending.resolve(msg['result'])
      }
      return
    }

    if (hasMethod) {
      const seq = ++this.sequence
      const envelope: NotificationEnvelope = {
        generation: this.generation,
        sequence: seq,
        notification: msg as unknown as ServerNotification,
      }
      for (const listener of this.notificationListeners) listener(envelope)
    }
  }

  private handleClose(reason: string): void {
    if (this.closed) return
    this.closed = true

    const expiredServerRequestIds = Array.from(this.pendingServer.values())
    this.pendingServer.clear()

    const err = new Error(`CodexAppServerClient closed (${reason})`)
    for (const pending of this.pendingClient.values()) {
      pending.reject(err)
    }
    this.pendingClient.clear()

    const info: CloseInfo = {
      generation: this.generation,
      reason,
      expiredServerRequestIds,
    }
    for (const listener of this.closeListeners) listener(info)
  }
}
