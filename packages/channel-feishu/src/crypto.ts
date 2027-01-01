/**
 * Cryptographic verification, AES-256-CBC decryption, constant-time token check, and fail-closed
 * full-window nonce replay cache for Feishu / Lark HTTP webhook mode (ADR-0013 §A.2).
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto'

const DEFAULT_MAX_SKEW_SECONDS = 300
const DEFAULT_MAX_NONCE_ENTRIES = 10_000
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i

/** Input for Feishu / Lark `X-Lark-Signature` verification. */
export interface FeishuSignatureVerificationInput {
  readonly timestamp: string
  readonly nonce: string
  readonly encryptKey: string
  readonly rawBody: string
  readonly signatureHex: string
  readonly nowMs?: number
  readonly maxSkewSeconds?: number
}

/** Result of Feishu / Lark `X-Lark-Signature` verification. */
export type FeishuSignatureVerificationResult =
  | { readonly ok: true; readonly timestampSec: number }
  | { readonly ok: false; readonly reason: string }

/**
 * Constant-time comparison of two UTF-8 strings (compares SHA-256 digests so length differences
 * never short-circuit timing).
 */
export function constantTimeStringEqual(a: string, b: string): boolean {
  if (a.length === 0 || b.length === 0) return false
  const digestA = createHash('sha256').update(a, 'utf8').digest()
  const digestB = createHash('sha256').update(b, 'utf8').digest()
  return timingSafeEqual(digestA, digestB) && a.length === b.length
}

/**
 * Verify Feishu / Lark `X-Lark-Signature`:
 * `SHA-256(X-Lark-Request-Timestamp + X-Lark-Request-Nonce + encryptKey + rawBody)`
 * with a `±300s` (default) timestamp freshness window.
 */
export function verifyFeishuWebhookSignature(
  input: FeishuSignatureVerificationInput,
): FeishuSignatureVerificationResult {
  if (!input.encryptKey || !input.timestamp || !input.nonce || !input.signatureHex) {
    return { ok: false, reason: 'missing required Feishu webhook signature parameters' }
  }
  if (!/^\d+$/.test(input.timestamp)) {
    return { ok: false, reason: 'malformed X-Lark-Request-Timestamp' }
  }
  const timestampSec = Number(input.timestamp)
  if (!Number.isSafeInteger(timestampSec) || timestampSec <= 0) {
    return { ok: false, reason: 'invalid X-Lark-Request-Timestamp' }
  }
  const maxSkew = input.maxSkewSeconds ?? DEFAULT_MAX_SKEW_SECONDS
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000)
  if (Math.abs(nowSec - timestampSec) > maxSkew) {
    return { ok: false, reason: 'Feishu webhook timestamp outside freshness window' }
  }
  if (!HEX_SHA256_RE.test(input.signatureHex)) {
    return { ok: false, reason: 'malformed X-Lark-Signature' }
  }

  const expected = createHash('sha256')
    .update(`${input.timestamp}${input.nonce}${input.encryptKey}${input.rawBody}`, 'utf8')
    .digest()
  const provided = Buffer.from(input.signatureHex, 'hex')
  if (provided.length !== expected.length || !timingSafeEqual(expected, provided)) {
    return { ok: false, reason: 'Feishu webhook signature mismatch' }
  }
  return { ok: true, timestampSec }
}

/**
 * Decrypt a Feishu / Lark `{ encrypt }` base64 payload using AES-256-CBC
 * (`key = SHA-256(encryptKey)`, `iv = raw[0..16]`).
 */
export function decryptFeishuPayload(encryptBase64: string, encryptKey: string): string | undefined {
  if (!encryptBase64 || !encryptKey) return undefined
  let raw: Buffer
  try {
    raw = Buffer.from(encryptBase64, 'base64')
  } catch {
    return undefined
  }
  if (raw.length < 32 || (raw.length - 16) % 16 !== 0) return undefined
  const key = createHash('sha256').update(encryptKey, 'utf8').digest()
  const iv = raw.subarray(0, 16)
  const ciphertext = raw.subarray(16)
  try {
    const decipher = createDecipheriv('aes-256-cbc', key, iv)
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    return decrypted.toString('utf8')
  } catch {
    return undefined
  }
}

/**
 * Encrypt a JSON payload into Feishu / Lark AES-256-CBC `{ encrypt }` base64 format (for tests).
 */
export function encryptFeishuPayloadForTest(
  plaintext: string,
  encryptKey: string,
  iv: Buffer = randomBytes(16),
): string {
  const key = createHash('sha256').update(encryptKey, 'utf8').digest()
  const cipher = createCipheriv('aes-256-cbc', key, iv)
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return Buffer.concat([iv, ciphertext]).toString('base64')
}

/**
 * Compute a valid Feishu / Lark `X-Lark-Signature` hex digest (for tests).
 */
export function signFeishuWebhookForTest(
  timestamp: string,
  nonce: string,
  encryptKey: string,
  rawBody: string,
): string {
  return createHash('sha256')
    .update(`${timestamp}${nonce}${encryptKey}${rawBody}`, 'utf8')
    .digest('hex')
}

/**
 * Bounded, fail-closed nonce replay cache (ADR-0013 §A.2).
 *
 * Retains every accepted nonce until `timestampSec + ttlSeconds`. Never evicts unexpired nonces:
 * if the cache is still at capacity after pruning expired entries, new requests are rejected.
 */
export class FeishuNonceCache {
  private readonly entries = new Map<string, number>()
  private readonly maxEntries: number
  private readonly ttlSeconds: number

  constructor(options?: { readonly maxEntries?: number; readonly ttlSeconds?: number }) {
    this.maxEntries = options?.maxEntries ?? DEFAULT_MAX_NONCE_ENTRIES
    this.ttlSeconds = options?.ttlSeconds ?? DEFAULT_MAX_SKEW_SECONDS
  }

  /**
   * Record `nonce` if unseen and capacity allows. Returns `{ ok: true }` on first sight, or
   * `{ ok: false, reason }` on replay or full cache.
   */
  consume(
    nonce: string,
    timestampSec: number,
    nowMs: number,
  ): { readonly ok: true } | { readonly ok: false; readonly reason: 'replay' | 'cache_full' } {
    const nowSec = Math.floor(nowMs / 1000)
    this.pruneExpired(nowSec)
    if (this.entries.has(nonce)) {
      return { ok: false, reason: 'replay' }
    }
    if (this.entries.size >= this.maxEntries) {
      return { ok: false, reason: 'cache_full' }
    }
    this.entries.set(nonce, timestampSec + this.ttlSeconds)
    return { ok: true }
  }

  clear(): void {
    this.entries.clear()
  }

  get size(): number {
    return this.entries.size
  }

  private pruneExpired(nowSec: number): void {
    for (const [key, expiresAtSec] of this.entries) {
      if (nowSec > expiresAtSec) {
        this.entries.delete(key)
      }
    }
  }
}
