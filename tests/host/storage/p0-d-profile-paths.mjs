/**
 * Profile-scoped storage path resolution and typed errors for the P0-D probe.
 *
 * Enforces fail-closed profile isolation under `$DSH_HOME/data/profiles/<name>/`
 * and `$DSH_HOME/backup/profiles/<name>/` using the host's `profileContext` and
 * `dshPath` services, preventing two profiles in one `DSH_HOME` from sharing a DB.
 */
import { relative, resolve } from 'node:path'

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** Typed error thrown when trusted host profile scope cannot be established. */
export class StorageScopeError extends Error {
  /** Machine-readable error code for structured diagnostics. */
  code = 'INVALID_PROFILE_SCOPE'

  constructor(reason) {
    super(reason)
    this.name = 'StorageScopeError'
  }
}

/** Typed error thrown deliberately to verify transactional rollback behavior. */
export class InjectedFaultError extends Error {
  /** Machine-readable error code for structured diagnostics. */
  code = 'INJECTED_FAULT'

  /** Logical fault point identifier. */
  stage

  constructor(stage) {
    super(`injected fault at ${stage}`)
    this.name = 'InjectedFaultError'
    this.stage = stage
  }
}

function assertSafeSegment(value, label) {
  if (typeof value !== 'string' || !SAFE_SEGMENT_RE.test(value) || value.includes('..')) {
    throw new StorageScopeError(`invalid ${label}`)
  }
}

function isInsideDir(parentDir, targetPath) {
  const rel = relative(resolve(parentDir), resolve(targetPath))
  return rel.length > 0 && !rel.startsWith('..') && !resolve(rel).startsWith(resolve(parentDir))
}

/**
 * Resolve profile-scoped database and backup paths from host context.
 * Fails closed with `StorageScopeError` if `profileContext` or `dshPath` is absent or invalid.
 */
export function resolveProfileStoragePaths(ctx, packageSegment, dbFilename) {
  assertSafeSegment(packageSegment, 'packageSegment')
  assertSafeSegment(dbFilename, 'dbFilename')

  const profileContext = ctx.get('profileContext')
  const dshPath = ctx.get('dshPath')
  if (!profileContext || typeof profileContext !== 'object') {
    throw new StorageScopeError('missing host profileContext')
  }
  if (typeof dshPath !== 'function') {
    throw new StorageScopeError('missing host dshPath')
  }

  const profileName = profileContext.name
  const home = profileContext.home
  assertSafeSegment(profileName, 'profileContext.name')
  if (typeof home !== 'string' || home.trim().length === 0) {
    throw new StorageScopeError('missing profileContext.home')
  }

  const dbPath = resolve(dshPath('data', 'profiles', profileName, packageSegment, dbFilename))
  const backupDir = resolve(dshPath('backup', 'profiles', profileName, packageSegment))
  const expectedDataRoot = resolve(home, 'data', 'profiles', profileName)
  const expectedBackupRoot = resolve(home, 'backup', 'profiles', profileName)

  if (!isInsideDir(expectedDataRoot, dbPath) || !isInsideDir(expectedBackupRoot, backupDir)) {
    throw new StorageScopeError('resolved path escapes profile root')
  }

  return {
    profileName,
    runtimeVersion: typeof profileContext.runtimeVersion === 'string' ? profileContext.runtimeVersion : 'unknown',
    dbPath,
    backupDir,
    pathResolver: 'dshPath',
    resolvedInsideProfileDataDir: true,
  }
}
