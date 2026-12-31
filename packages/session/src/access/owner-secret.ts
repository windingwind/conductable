/**
 * Local owner secret storage and constant-time comparison (ADR-0007 §3).
 * Creates a random 256-bit secret on first start with mode 0600 in the profile data directory.
 * Secret material is never logged, serialized into DTOs, or echoed in error messages.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** Injected store providing the local owner secret (file-backed in production, in-memory in tests). */
export interface OwnerSecretStore {
  /** Returns the existing local owner secret, creating and persisting one on first call. */
  getOrCreateSecret(): string
}

/** Generates a fresh 256-bit random URL-safe secret. */
export function generateOwnerSecret(): string {
  return randomBytes(32).toString('base64url')
}

/** Constant-time string comparison via SHA-256 digests so length differences never leak timing. */
export function timingSafeEqualSecret(candidate: string, expected: string): boolean {
  const a = createHash('sha256').update(candidate, 'utf8').digest()
  const b = createHash('sha256').update(expected, 'utf8').digest()
  return timingSafeEqual(a, b)
}

/** File-backed local owner secret stored with mode 0600 inside a 0700 parent directory. */
export class FileOwnerSecretStore implements OwnerSecretStore {
  private cached: string | null = null

  constructor(private readonly filePath: string) {}

  getOrCreateSecret(): string {
    if (this.cached !== null) return this.cached
    if (existsSync(this.filePath)) {
      const existing = readFileSync(this.filePath, 'utf8').trim()
      if (existing.length > 0) {
        this.cached = existing
        return existing
      }
    }
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 })
    const secret = generateOwnerSecret()
    try {
      writeFileSync(this.filePath, `${secret}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      chmodSync(this.filePath, 0o600)
      this.cached = secret
      return secret
    } catch {
      // Another startup racer created the file first; read the persisted value.
      const raced = readFileSync(this.filePath, 'utf8').trim()
      this.cached = raced
      return raced
    }
  }
}

/** In-memory owner secret store for deterministic unit and contract tests. */
export class InMemoryOwnerSecretStore implements OwnerSecretStore {
  private secret: string

  constructor(initialSecret?: string) {
    this.secret = initialSecret ?? generateOwnerSecret()
  }

  getOrCreateSecret(): string {
    return this.secret
  }
}
