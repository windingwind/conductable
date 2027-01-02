/**
 * D309 read-only DSH credential-copy and preflight helper for live `mode=real` probes.
 *
 * Enforces:
 * - Only `CONDUCTABLE_TEST_DSH_HOME` is consulted (never guesses `~/.dsh` or any other home).
 * - Never boots a DSH host directly in `CONDUCTABLE_TEST_DSH_HOME` or `~/.dsh`.
 * - Copies only regular non-symlink `.credentials.yaml` with mode `0600` into a disposable
 *   mode-`0700` host directory under `artifacts/tmp/`, and never writes back to the source home.
 */
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import {
  getDshVersion,
  resolveDshCli,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import { isReadableDirectory } from '../codex/codex-env-isolation.mjs'
import { hasUsableDshCredentials } from '../ring/ring-preflight.js'
import {
  HarnessIsolationError,
  assertNotOwnerHarnessHome,
  resolveCanonicalPath,
} from '../support/index.js'

export const DEFAULT_EXPECTED_DSH_VERSION = '0.4.1-alpha.1'

/** Result of preflighting `CONDUCTABLE_TEST_DSH_HOME` without launching any subprocess. */
export type IsolatedDshHomePreflight =
  | {
      readonly ok: true
      readonly dshHome: string
      readonly dshVersion: string
      readonly expectedDshVersion: string
      readonly cliPath: string
      readonly sourceCredsSha256: string
      readonly sourceEntries: readonly string[]
    }
  | {
      readonly ok: false
      readonly reasons: readonly string[]
      readonly dshVersion: string | null
    }

function isSameOrInside(candidate: string, base: string): boolean {
  return candidate === base || candidate.startsWith(base + sep)
}

/**
 * Throws `HarnessIsolationError` if `destHostHome` resolves to `~/.dsh`, `sourceDshHome`, or any
 * path inside `CONDUCTABLE_TEST_DSH_HOME`.
 */
export function assertDisposableDshHostDir(
  destHostHome: string,
  sourceDshHome: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const canonicalDest = assertNotOwnerHarnessHome(destHostHome, 'dsh')
  const canonicalSource = resolveCanonicalPath(sourceDshHome)
  if (isSameOrInside(canonicalDest, canonicalSource)) {
    throw new HarnessIsolationError(
      'TEST_DSH_HOME_DIRECT_USE_FORBIDDEN',
      'Refusing to boot DSH host directly inside source CONDUCTABLE_TEST_DSH_HOME; use a disposable copy.',
    )
  }
  const envRaw = env['CONDUCTABLE_TEST_DSH_HOME']?.trim()
  if (envRaw) {
    const canonicalEnvHome = resolveCanonicalPath(envRaw)
    if (isSameOrInside(canonicalDest, canonicalEnvHome)) {
      throw new HarnessIsolationError(
        'TEST_DSH_HOME_DIRECT_USE_FORBIDDEN',
        'Refusing to boot DSH host directly inside CONDUCTABLE_TEST_DSH_HOME; use a disposable copy.',
      )
    }
  }
  return canonicalDest
}

/**
 * Preflights `CONDUCTABLE_TEST_DSH_HOME` strictly without guessing any fallback directory or
 * mutating the source home. Fails closed when unset, unreadable, symlinked, or lacking usable
 * credentials.
 */
export function preflightDshTestHome(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): IsolatedDshHomePreflight {
  const reasons: string[] = []
  const rawDshHome = sourceEnv['CONDUCTABLE_TEST_DSH_HOME']?.trim() ?? ''
  if (!rawDshHome) {
    reasons.push('CONDUCTABLE_TEST_DSH_HOME is not set')
    return { ok: false, reasons, dshVersion: null }
  }

  const dshHome = resolve(rawDshHome)
  if (!isReadableDirectory(dshHome)) {
    reasons.push('Unreadable CONDUCTABLE_TEST_DSH_HOME')
    return { ok: false, reasons, dshVersion: null }
  }

  const credsPath = join(dshHome, '.credentials.yaml')
  if (!existsSync(credsPath)) {
    reasons.push('CONDUCTABLE_TEST_DSH_HOME lacks .credentials.yaml')
    return { ok: false, reasons, dshVersion: null }
  }
  const credsStat = lstatSync(credsPath)
  if (credsStat.isSymbolicLink() || !credsStat.isFile()) {
    reasons.push('CONDUCTABLE_TEST_DSH_HOME/.credentials.yaml must be a regular non-symlink file')
    return { ok: false, reasons, dshVersion: null }
  }
  if (!hasUsableDshCredentials(dshHome)) {
    reasons.push('CONDUCTABLE_TEST_DSH_HOME lacks usable .credentials.yaml credentials')
    return { ok: false, reasons, dshVersion: null }
  }

  let cliPath: string
  let dshVersion: string | null = null
  const expectedDshVersion = sourceEnv['DSH_EXPECTED_VERSION']?.trim() || DEFAULT_EXPECTED_DSH_VERSION
  try {
    cliPath = sourceEnv['DSH_CLI']?.trim() || resolveDshCli()
    dshVersion = getDshVersion(cliPath)
  } catch (err) {
    reasons.push(`Pinned DSH CLI unavailable: ${err instanceof Error ? err.message : String(err)}`)
    return { ok: false, reasons, dshVersion }
  }
  if (!dshVersion) {
    reasons.push('Unable to determine pinned DSH CLI version')
    return { ok: false, reasons, dshVersion: null }
  }
  if (dshVersion !== expectedDshVersion) {
    reasons.push(
      `Observed DSH CLI version "${dshVersion}" does not match pinned DSH_EXPECTED_VERSION "${expectedDshVersion}"`,
    )
    return { ok: false, reasons, dshVersion }
  }

  const sourceCredsSha256 = createHash('sha256').update(readFileSync(credsPath)).digest('hex')
  const sourceEntries = readdirSync(dshHome).toSorted()

  return {
    ok: true,
    dshHome,
    dshVersion,
    expectedDshVersion,
    cliPath,
    sourceCredsSha256,
    sourceEntries,
  }
}

/**
 * Verifies that `sourceDshHome` and its `.credentials.yaml` digest and directory entries are
 * unchanged relative to the preflight snapshot.
 */
export function verifyDshSourceHomeUntouched(
  dshHome: string,
  expectedCredsSha256: string,
  expectedEntries: readonly string[],
): boolean {
  const credsPath = join(resolve(dshHome), '.credentials.yaml')
  if (!existsSync(credsPath)) return false
  const actualSha = createHash('sha256').update(readFileSync(credsPath)).digest('hex')
  if (actualSha !== expectedCredsSha256) return false
  const actualEntries = readdirSync(dshHome).toSorted()
  if (actualEntries.length !== expectedEntries.length) return false
  return actualEntries.every((entry, idx) => entry === expectedEntries[idx])
}

/**
 * Unconditionally cleans up a credential-bearing disposable DSH host directory even when
 * `KEEP_DSH_TMP=1` is set in the environment, returning `true` only if the host directory no
 * longer exists on disk.
 */
export async function cleanupDisposableDshHost(host: Pick<IsolatedDshHost, 'homeDir' | 'cleanup'>): Promise<boolean> {
  try {
    await host.cleanup()
  } finally {
    rmSync(host.homeDir, { recursive: true, force: true })
  }
  return !existsSync(host.homeDir)
}

/**
 * Copies ONLY `.credentials.yaml` (regular non-symlink file) from `sourceDshHome` into
 * `destHostHome` with mode `0600` (and sets `destHostHome` to `0700`), rejecting `~/.dsh` or any
 * path inside `sourceDshHome` / `CONDUCTABLE_TEST_DSH_HOME`.
 */
export function copyDshCredentialsReadOnly(
  sourceDshHome: string,
  destHostHome: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const canonicalDest = assertDisposableDshHostDir(destHostHome, sourceDshHome, env)
  const sourceCreds = join(resolve(sourceDshHome), '.credentials.yaml')
  if (!existsSync(sourceCreds)) {
    throw new HarnessIsolationError(
      'MISSING_DSH_CREDENTIALS',
      'Source CONDUCTABLE_TEST_DSH_HOME does not contain .credentials.yaml',
    )
  }
  const st = lstatSync(sourceCreds)
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new HarnessIsolationError(
      'SYMLINK_CREDENTIALS_FORBIDDEN',
      'Refusing symlink or non-regular .credentials.yaml in CONDUCTABLE_TEST_DSH_HOME',
    )
  }
  chmodSync(canonicalDest, 0o700)
  const destCreds = join(canonicalDest, '.credentials.yaml')
  copyFileSync(sourceCreds, destCreds)
  chmodSync(destCreds, 0o600)
  return destCreds
}
