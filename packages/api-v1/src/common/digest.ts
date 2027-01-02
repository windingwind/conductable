/**
 * Canonical JSON and payload digests for command ledgers (ADR-0007 §7: same requestId with a
 * different canonical payload → CONFLICT). Canonical form follows RFC 8785 (JCS) for JSON values:
 * object keys sorted by UTF-16 code units, ECMAScript number and string serialization, no whitespace.
 *
 * Digest algorithm: SHA-256 via Web Crypto (`crypto.subtle.digest`), hence an async API. Web Crypto
 * is built into browsers, Node >= 19, Deno and Bun, so api-v1 stays dependency-free and Buffer-free
 * without shipping a hand-written hash. It is the one implementation every consumer shares, so all
 * services produce identical digests. Limit: browsers expose `crypto.subtle` only in secure
 * contexts (https or localhost); elsewhere `payloadDigest` rejects with `UNSUPPORTED`.
 */
import { conductableError } from './errors.js'
import { isPlainRecord, type JsonValue } from './validation.js'
import { isWellFormedUnicode, type Brand } from './primitives.js'

/** Payload digest string `sha256:<64 lowercase hex>` over the canonical JSON of a payload. */
export type PayloadDigest = Brand<string, 'PayloadDigest'>

/** Action digest string `sha256:<64 lowercase hex>` over the RFC 8785 canonical JSON of an action payload. */
export type ActionDigest = Brand<string, 'ActionDigest'>

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/
const UTF8 = new TextEncoder()

/** Returns true when `value` has the `sha256:<64 lowercase hex>` payload digest form. */
export function isPayloadDigest(value: unknown): value is PayloadDigest {
  return typeof value === 'string' && DIGEST_RE.test(value)
}

/** Returns true when `value` has the `sha256:<64 lowercase hex>` action digest form. */
export function isActionDigest(value: unknown): value is ActionDigest {
  return typeof value === 'string' && DIGEST_RE.test(value)
}

function canonicalString(value: string): string {
  if (!isWellFormedUnicode(value)) throw new RangeError('canonical JSON strings must be well-formed Unicode')
  return JSON.stringify(value)
}

function canonicalNumber(value: number): string {
  if (!Number.isFinite(value)) throw new RangeError('canonical JSON numbers must be finite')
  return JSON.stringify(value)
}

// Array.prototype.map skips holes; every index is visited so a sparse array is rejected, not shortened.
function canonicalArray(value: readonly unknown[], ancestors: Set<object>): string {
  const parts: string[] = []
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i)) throw new RangeError('canonical JSON arrays must not contain holes')
    parts.push(canonicalize(value[i], ancestors))
  }
  return `[${parts.join(',')}]`
}

function canonicalComposite(value: object, ancestors: Set<object>): string {
  if (ancestors.has(value)) throw new RangeError('canonical JSON values must be acyclic')
  ancestors.add(value)
  try {
    if (Array.isArray(value)) return canonicalArray(value, ancestors)
    if (!isPlainRecord(value)) throw new RangeError('canonical JSON objects must be plain objects')
    // Default sort compares UTF-16 code units, which is the order RFC 8785 §3.2.3 requires.
    const keys = Object.keys(value).toSorted()
    return `{${keys.map(k => `${canonicalString(k)}:${canonicalize(value[k], ancestors)}`).join(',')}}`
  } finally {
    ancestors.delete(value)
  }
}

function canonicalize(value: unknown, ancestors: Set<object>): string {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'string') return canonicalString(value)
  if (typeof value === 'number') return canonicalNumber(value)
  if (typeof value === 'object') return canonicalComposite(value, ancestors)
  throw new RangeError('canonical JSON accepts only JSON values')
}

/**
 * Serializes a JSON value in RFC 8785 canonical form.
 * Throws `RangeError` (without echoing content) for non-finite numbers, lone surrogates, cycles,
 * array holes, `undefined`, functions, bigints, symbols or non-plain objects.
 */
export function canonicalJson(value: JsonValue): string {
  return canonicalize(value, new Set())
}

function toHex(bytes: Uint8Array): string {
  let out = ''
  for (const b of bytes) out += b.toString(16).padStart(2, '0')
  return out
}

/**
 * Computes `sha256:<hex>` over the UTF-8 canonical JSON of `value`.
 * Rejects with `RangeError` for non-canonicalizable input and with a `ConductableErrorV1`
 * (`UNSUPPORTED`) when Web Crypto is unavailable.
 */
export async function payloadDigest(value: JsonValue): Promise<PayloadDigest> {
  const bytes = UTF8.encode(canonicalJson(value))
  const subtle = globalThis.crypto?.subtle
  if (subtle === undefined) {
    throw conductableError('UNSUPPORTED', 'Web Crypto (crypto.subtle) is unavailable in this context')
  }
  const hash = await subtle.digest('SHA-256', bytes)
  return `sha256:${toHex(new Uint8Array(hash))}` as PayloadDigest
}

/**
 * Computes an `ActionDigest` (`sha256:<64 lowercase hex>`) over the UTF-8 RFC 8785 canonical JSON
 * of `value` (`canonicalJson(value)`). Rejects loudly with `RangeError` for non-finite numbers
 * (`NaN`, `Infinity`, `-Infinity`) and other non-canonicalizable inputs (never silently nulling
 * them), and rejects with `ConductableErrorV1` (`UNSUPPORTED`) when Web Crypto is unavailable.
 */
export async function computeActionDigest(value: JsonValue): Promise<ActionDigest> {
  return (await payloadDigest(value)) as unknown as ActionDigest
}
