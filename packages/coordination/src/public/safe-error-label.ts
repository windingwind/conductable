const KNOWN_ERROR_CODES = new Set([
  'UNAVAILABLE', 'NOT_FOUND', 'CONFLICT', 'EXPIRED', 'PERMISSION_DENIED',
  'INVALID_ARGUMENT', 'UNAUTHENTICATED', 'ALREADY_EXISTS', 'PRECONDITION_FAILED',
  'RATE_LIMITED', 'ABORTED', 'TIMEOUT', 'INTERNAL',
])

/** Maps an arbitrary thrown value to a closed allowlisted diagnostic label without reading Error.name/message. */
export function classifySafeErrorLabel(err: unknown): string {
  try {
    if (err && typeof err === 'object') {
      const code = (err as { code?: unknown }).code
      if (typeof code === 'string' && KNOWN_ERROR_CODES.has(code)) return code
    }
  } catch {
    // Isolate throwing getters on hostile error objects.
  }
  return 'INTERNAL'
}
