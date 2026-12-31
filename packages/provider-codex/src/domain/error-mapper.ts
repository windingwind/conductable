/**
 * Maps internal Codex client/RPC errors to stable `ConductableErrorV1` DTOs without
 * echoing raw upstream error messages or payloads (CODE_STYLE §10, audit M11).
 */
import { conductableError, type ConductableErrorV1 } from '@conductable/api-v1/common'
import { CodexClientError, CodexRpcError } from '../infra/app-server-client.js'

/** Returns true when `err` indicates an uncertain post-dispatch transport or timeout outcome. */
export function isAmbiguousCodexError(err: unknown): boolean {
  return (
    err instanceof CodexClientError &&
    (err.code === 'CLOSED' || err.code === 'WRITE_FAILED' || err.code === 'TIMEOUT')
  )
}

/** Maps a Codex client or JSON-RPC error to a safe v1 error carrying only stable codes. */
export function mapCodexErrorToV1(err: unknown, operation: string): ConductableErrorV1 {
  if (err instanceof CodexClientError) {
    switch (err.code) {
      case 'CLOSED':
      case 'WRITE_FAILED':
      case 'TIMEOUT':
        return conductableError('IN_DOUBT', `Codex ${operation} outcome is uncertain (${err.code})`)
      case 'STALE_GENERATION':
        return conductableError('EXPIRED', `Stale provider generation for ${operation}`)
      case 'NOT_PENDING':
      case 'AMBIGUOUS_DUPLICATE':
        return conductableError('CONFLICT', `Server request conflict during ${operation}`)
      case 'INVALID_ID':
        return conductableError('INVALID', `Invalid request identifier for ${operation}`)
    }
  }
  if (err instanceof CodexRpcError) {
    if (err.code === -32602) {
      return conductableError('INVALID', `Codex rejected ${operation} parameters`, { rpcCode: err.code })
    }
    if (err.code === -32601) {
      return conductableError('UNSUPPORTED', `Codex does not support ${operation}`, { rpcCode: err.code })
    }
    if (err.code === -32004) {
      return conductableError('NOT_FOUND', `Codex target not found for ${operation}`, { rpcCode: err.code })
    }
    return conductableError('UNAVAILABLE', `Codex RPC failed during ${operation}`, { rpcCode: err.code })
  }
  return conductableError('UNAVAILABLE', `Codex ${operation} failed`)
}
