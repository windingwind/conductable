/**
 * Typed errors and token redaction for the isolated DSH host test harness.
 *
 * Keeps raw diagnostics (stdout, stderr, startup log contents, plugin error payloads) out of
 * thrown errors so test failure serialization never leaks secrets (CODE_STYLE §10, AGENTS.md).
 */

/** Replaces query-string `token=` values with `[REDACTED]` for safe diagnostics. */
export function redactTokens(text: string): string {
  return text.replace(/([?&]token=)[^&\s]+/g, '$1[REDACTED]')
}

/** Safe, secret-free summary attached to `DshActivationError` (no raw logs or payloads). */
export interface ActivationErrorSummary {
  /** Profile name that failed clean activation. */
  readonly profile: string
  /** High-level boot outcome kind. */
  readonly outcomeKind: 'ready' | 'exited' | 'timeout'
  /** Child exit status if exited, otherwise `null`. */
  readonly exitCode: number | null
  /** Terminating signal if signalled, otherwise `null`. */
  readonly signal: NodeJS.Signals | null
  /** Number of inactive plugins reported on stderr. */
  readonly inactiveCount: number
  /** Safe plugin identifiers (id + name only, no raw error text). */
  readonly inactivePlugins: readonly { readonly id: string; readonly name: string }[]
  /** Basenames of newly created `startup-*.log` files (no file contents). */
  readonly startupLogNames: readonly string[]
  /** Absolute paths to newly created `startup-*.log` files (no file contents). */
  readonly startupLogPaths: readonly string[]
}

/** Base error for isolated DSH host harness failures. */
export class DshHostError extends Error {
  constructor(message: string) {
    super(redactTokens(message))
    this.name = 'DshHostError'
  }
}

/** Thrown when a caller supplies an invalid CLI path, home directory, or reserved env override. */
export class DshArgumentError extends DshHostError {
  constructor(message: string) {
    super(message)
    this.name = 'DshArgumentError'
  }
}

/** Thrown when a booted DSH profile fails clean activation; carries only safe structured summaries. */
export class DshActivationError extends DshHostError {
  /** Secret-free activation failure summary (no raw stdout, stderr, or log contents). */
  readonly summary: ActivationErrorSummary

  constructor(message: string, summary: ActivationErrorSummary) {
    super(message)
    this.name = 'DshActivationError'
    this.summary = Object.freeze({
      ...summary,
      inactivePlugins: Object.freeze(summary.inactivePlugins.map((p) => Object.freeze({ ...p }))),
      startupLogNames: Object.freeze([...summary.startupLogNames]),
      startupLogPaths: Object.freeze([...summary.startupLogPaths]),
    })
  }
}
