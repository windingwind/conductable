/**
 * Session identifiers, canonical opaque SessionRef mapping, and execution/workspace references.
 * Separating IDs from observations and commands keeps each session contract module focused (spec p.20).
 */
import { isNonEmptyString, type Brand } from '../common/index.js'

/** Cordis service key under which the v1 session facade is provided (spec pp.15-16). */
export const SESSION_SERVICE_KEY = 'conductableSessionV1' as const

/** Semantic version of the v1 session contract served by this package build (A-L1-01). */
export const SESSION_API_VERSION = '1.0.0' as const

/** Stable, persisted identifier for a configured provider runtime instance (e.g. "codex:local"). */
export type ProviderInstanceId = Brand<string, 'ProviderInstanceId'>

/** Harness-native session identifier (thread id, Claude session id, DSH session id). */
export type NativeSessionId = Brand<string, 'NativeSessionId'>

/** Opaque canonical session identifier derived from `(providerInstanceId, nativeId)` (A-L1-02). */
export type SessionId = Brand<string, 'SessionId'>

/** Canonical native session reference; callers must treat `id` as opaque and never parse it. */
export interface SessionRef {
  /** Opaque canonical identifier derived from `(providerInstanceId, nativeId)`. */
  readonly id: SessionId
  /** Stable identifier of the provider runtime instance owning or observing the session. */
  readonly providerInstanceId: ProviderInstanceId
  /** Native session identifier assigned by the underlying harness. */
  readonly nativeId: NativeSessionId
}

/** Reference to a specific native execution or turn within a session. */
export interface ExecutionRef {
  /** Provider instance running this execution. */
  readonly providerInstanceId: ProviderInstanceId
  /** Harness-native execution identifier. */
  readonly nativeExecutionId: string
  /** Optional harness-native turn identifier. */
  readonly turnId?: string
  /** Monotonic provider generation that fenced this execution. */
  readonly generation: number
}

/** Reference to the workspace directory associated with a session. */
export interface WorkspaceRef {
  /** Absolute path to the workspace root directory. */
  readonly rootPath: string
  /** Optional human-readable workspace label. */
  readonly label?: string
  /** Optional version-control repository root path. */
  readonly vcsRoot?: string
  /** Optional active VCS branch name. */
  readonly branch?: string
}

/** Returns true when `value` contains no lone UTF-16 surrogates (UTF-8 encoding is lossless). */
export function isWellFormedUnicode(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false
    }
  }
  return true
}

function assertWellFormedId(value: string, label: string): void {
  if (!isNonEmptyString(value)) {
    throw new RangeError(`${label} must be a non-empty string`)
  }
  if (!isWellFormedUnicode(value)) {
    throw new RangeError(`${label} must be well-formed Unicode (no lone surrogates)`)
  }
}

/** Brands a non-empty well-formed string as `ProviderInstanceId`; throws `RangeError` otherwise. */
export function asProviderInstanceId(value: string): ProviderInstanceId {
  assertWellFormedId(value, 'ProviderInstanceId')
  return value as ProviderInstanceId
}

/** Brands a non-empty well-formed string as `NativeSessionId`; throws `RangeError` otherwise. */
export function asNativeSessionId(value: string): NativeSessionId {
  assertWellFormedId(value, 'NativeSessionId')
  return value as NativeSessionId
}

/** Brands a non-empty well-formed string as `SessionId`; throws `RangeError` otherwise. */
export function asSessionId(value: string): SessionId {
  assertWellFormedId(value, 'SessionId')
  return value as SessionId
}

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const UTF8_ENCODER = new TextEncoder()

function encodeBase64Url(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0
    const b1 = bytes[i + 1] ?? 0
    const b2 = bytes[i + 2] ?? 0
    out += BASE64URL_ALPHABET[b0 >> 2] ?? ''
    out += BASE64URL_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)] ?? ''
    if (i + 1 < bytes.length) out += BASE64URL_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)] ?? ''
    if (i + 2 < bytes.length) out += BASE64URL_ALPHABET[b2 & 63] ?? ''
  }
  return out
}

/** Deterministically maps `(providerInstanceId, nativeId)` to a collision-free opaque `SessionId`. */
export function toSessionId(
  providerInstanceId: ProviderInstanceId,
  nativeId: NativeSessionId,
): SessionId {
  assertWellFormedId(providerInstanceId, 'ProviderInstanceId')
  assertWellFormedId(nativeId, 'NativeSessionId')
  // Length-prefixed encoding prevents collisions when either component contains ':'.
  const payload = `${providerInstanceId.length}:${providerInstanceId}:${nativeId}`
  return `sess_v1_${encodeBase64Url(UTF8_ENCODER.encode(payload))}` as SessionId
}

/** Constructs a `SessionRef` with its canonical opaque `SessionId`. */
export function makeSessionRef(
  providerInstanceId: ProviderInstanceId,
  nativeId: NativeSessionId,
): SessionRef {
  return { id: toSessionId(providerInstanceId, nativeId), providerInstanceId, nativeId }
}
