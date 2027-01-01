/**
 * Ed25519 signature verification for Discord webhook interactions (ADR-0013 §4, spec p.29).
 *
 * Uses Node's built-in `node:crypto` Ed25519 verifier with DER SPKI wrapping for raw 32-byte
 * Discord application public keys.
 */
import { createPublicKey, verify } from 'node:crypto'

// ASN.1 SPKI prefix for a raw 32-byte Ed25519 public key (RFC 8410).
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const HEX_64_RE = /^[0-9a-fA-F]{64}$/
const HEX_128_RE = /^[0-9a-fA-F]{128}$/

/** Parameters for verifying a Discord Ed25519 interaction signature. */
export interface DiscordSignatureVerificationInput {
  readonly publicKeyHex: string
  readonly timestamp: string
  readonly rawBody: string
  readonly signatureHex: string
}

/**
 * Verify a Discord Ed25519 interaction webhook signature.
 * Fails closed (`false`) on malformed keys, malformed signatures, or cryptographic mismatch.
 */
export function verifyDiscordSignature(input: DiscordSignatureVerificationInput): boolean {
  if (!HEX_64_RE.test(input.publicKeyHex) || !HEX_128_RE.test(input.signatureHex)) {
    return false
  }
  if (input.timestamp.length === 0) return false
  try {
    const rawKey = Buffer.from(input.publicKeyHex, 'hex')
    const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, rawKey])
    const keyObj = createPublicKey({ key: spkiDer, format: 'der', type: 'spki' })
    const message = Buffer.from(input.timestamp + input.rawBody, 'utf8')
    const signature = Buffer.from(input.signatureHex, 'hex')
    return verify(null, message, keyObj, signature)
  } catch {
    // Fail closed on any crypto parsing error.
    return false
  }
}
