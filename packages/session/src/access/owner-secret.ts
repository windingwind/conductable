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

const MIN_SECRET_LENGTH = 32

/** File-backed local owner secret stored with mode 0600 inside a 0700 parent directory. */
export class FileOwnerSecretStore implements OwnerSecretStore {
  private cached: string | null = null

  constructor(private readonly filePath: string) {}

  private writeSecret(secret: string, flag: 'wx' | 'w'): string {
    writeFileSync(this.filePath, `${secret}\n`, { encoding: 'utf8', mode: 0o600, flag })
    chmodSync(this.filePath, 0o600)
    this.cached = secret
    return secret
  }

  getOrCreateSecret(): string {
    if (this.cached !== null) return this.cached
    if (existsSync(this.filePath)) {
      chmodSync(this.filePath, 0o600)
      const existing = readFileSync(this.filePath, 'utf8').trim()
      if (existing.length >= MIN_SECRET_LENGTH) {
        this.cached = existing
        return existing
      }
      // Pre-existing empty or undersized file: replace with a fresh 256-bit secret at mode 0600.
      return this.writeSecret(generateOwnerSecret(), 'w')
    }
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 })
    const secret = generateOwnerSecret()
    try {
      return this.writeSecret(secret, 'wx')
    } catch (err) {
      // Only recover from an EEXIST startup race; propagate real FS errors (EACCES, ENOSPC, EROFS).
      if (!err || typeof err !== 'object' || (err as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw err
      }
      chmodSync(this.filePath, 0o600)
      const raced = readFileSync(this.filePath, 'utf8').trim()
      if (raced.length >= MIN_SECRET_LENGTH) {
        this.cached = raced
        return raced
      }
      return this.writeSecret(secret, 'w')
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
