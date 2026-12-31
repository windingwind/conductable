/**
 * Typed domain errors for `@conductable/messaging`.
 *
 * Maps validation, spoofing, authorization, state-transition, and storage errors
 * onto the stable v1 `ConductableErrorCode` vocabulary (spec p.16, CODE_STYLE §10).
 */
import type { ConductableErrorCode } from '@conductable/api-v1'

/** Typed error thrown by `@conductable/messaging` operations. */
export class MessagingError extends Error {
  /** Stable public v1 error code. */
  readonly code: ConductableErrorCode

  /** Optional structured diagnostic context (never contains secrets). */
  readonly detail?: Readonly<Record<string, unknown>>

  constructor(code: ConductableErrorCode, message: string, detail?: Readonly<Record<string, unknown>>) {
    super(message)
    this.name = 'MessagingError'
    this.code = code
    if (detail !== undefined) this.detail = detail
  }
}
