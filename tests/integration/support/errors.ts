/**
 * Typed errors and token redaction for the isolated DSH host test harness.
 *
 * Isolates error classes so every helper throws structured, context-bearing errors
 * instead of bare `Error` instances and never leaks `?token=` query values.
 */
import type { ActivationReport } from './dsh-process.js'

/** Replaces query-string `token=` values with `[REDACTED]` for safe diagnostics. */
export function redactTokens(text: string): string {
  return text.replace(/([?&]token=)[^&\s]+/g, '$1[REDACTED]')
}

/** Base error for isolated DSH host harness failures. */
export class DshHostError extends Error {
  constructor(message: string) {
    super(redactTokens(message))
    this.name = 'DshHostError'
  }
}

/** Thrown when a caller supplies an invalid CLI path, home directory, or option. */
export class DshArgumentError extends DshHostError {
  constructor(message: string) {
    super(message)
    this.name = 'DshArgumentError'
  }
}

/** Thrown when a booted DSH profile fails clean activation or reports inactive plugins. */
export class DshActivationError extends DshHostError {
  /** Structured activation diagnostics collected before shutdown. */
  readonly activation: ActivationReport
  /** Token-redacted stdout captured from the host process. */
  readonly stdout: string
  /** Token-redacted stderr captured from the host process. */
  readonly stderr: string

  constructor(message: string, activation: ActivationReport, stdout: string, stderr: string) {
    super(message)
    this.name = 'DshActivationError'
    this.activation = activation
    this.stdout = redactTokens(stdout)
    this.stderr = redactTokens(stderr)
  }
}
