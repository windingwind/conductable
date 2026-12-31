/**
 * Managed stdio child-process transport for the Codex App Server.
 *
 * Keeps process spawning, stderr draining, error propagation, and teardown separate
 * from JSON-RPC framing so `CodexAppServerClient` can be tested with stream fakes.
 */
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'

const SIGKILL_GRACE_MS = 3000

/** Bidirectional byte stream transport backing a Codex App Server connection. */
export interface CodexTransport {
  /** Writable stream carrying client-to-server JSON-RPC frames. */
  readonly stdin: Writable
  /** Readable stream carrying server-to-client JSON-RPC frames. */
  readonly stdout: Readable
  /** Optional diagnostic stderr stream from a child process. */
  readonly stderr?: Readable
  /** Optional listener registration for process-level transport errors (e.g. spawn ENOENT). */
  onError?(listener: (err: Error) => void): void
  /** Releases the underlying transport or terminates the owned child process; idempotent. */
  close(): void | Promise<void>
}

/** Configuration for spawning a managed `codex app-server --stdio` child process. */
export interface SpawnCodexOptions {
  /** Executable name or path for the Codex CLI; defaults to `"codex"`. */
  readonly codexBin?: string
  /** Extra CLI arguments appended after `app-server --stdio`. */
  readonly args?: readonly string[]
  /** Working directory for the spawned App Server process. */
  readonly cwd?: string
  /** Environment variables for the child process; defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv
  /** Optional callback receiving UTF-8 stderr chunks from the child process. */
  readonly onStderr?: (chunk: string) => void
}

function terminateChild(child: ChildProcessByStdio<Writable, Readable, Readable>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
      }
    }, SIGKILL_GRACE_MS)
    timer.unref()
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    try {
      child.stdin.end()
    } catch {
      // Stdin may already be destroyed if the child exited concurrently; proceed to SIGTERM.
    }
    child.kill('SIGTERM')
  })
}

/** Spawns a managed `codex app-server --stdio` child process tied to the caller's lifecycle. */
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
  } else {
    // Always drain stderr so noisy child output cannot fill the OS pipe buffer and stall.
    child.stderr.resume()
  }

  const errorListeners = new Set<(err: Error) => void>()
  let deferredError: Error | null = null
  const dispatchError = (err: Error) => {
    if (errorListeners.size === 0) {
      deferredError = err
      return
    }
    for (const listener of errorListeners) listener(err)
  }

  child.on('error', dispatchError)
  child.stdin.on('error', dispatchError)

  let closed = false
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    onError(listener: (err: Error) => void): void {
      errorListeners.add(listener)
      if (deferredError) {
        const err = deferredError
        deferredError = null
        listener(err)
      }
    },
    close(): Promise<void> {
      if (closed) return Promise.resolve()
      closed = true
      return terminateChild(child)
    },
  }
}
