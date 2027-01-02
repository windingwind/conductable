/**
 * D309 read-only DSH credential-copy and preflight helper for live `mode=real` probes.
 *
 * Enforces:
 * - Only `CONDUCTABLE_TEST_DSH_HOME` is consulted (never guesses `~/.dsh` or any other home).
 * - Never boots a DSH host directly in `CONDUCTABLE_TEST_DSH_HOME` or `~/.dsh`.
 * - Copies only regular non-symlink `.credentials.yaml` with mode `0600` into a disposable
 *   mode-`0700` host directory under `artifacts/tmp/`, and never writes back to the source home.
 */
import { chmodSync, copyFileSync, existsSync, lstatSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { getDshVersion, resolveDshCli } from '../../integration/support/index.js'
import { isReadableDirectory } from '../codex/codex-env-isolation.mjs'
import { hasUsableDshCredentials } from '../ring/ring-preflight.js'
import {
  HarnessIsolationError,
  assertNotOwnerHarnessHome,
  resolveCanonicalPath,
} from '../support/index.js'

/** Result of preflighting `CONDUCTABLE_TEST_DSH_HOME` without launching any subprocess. */
export type IsolatedDshHomePreflight =
  | {
      readonly ok: true
      readonly dshHome: string
      readonly dshVersion: string
      readonly cliPath: string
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
  try {
    cliPath = resolveDshCli()
    dshVersion = getDshVersion(cliPath)
  } catch (err) {
    reasons.push(`Pinned DSH CLI unavailable: ${err instanceof Error ? err.message : String(err)}`)
    return { ok: false, reasons, dshVersion }
  }
  if (!dshVersion) {
    reasons.push('Unable to determine pinned DSH CLI version')
    return { ok: false, reasons, dshVersion: null }
  }

  return { ok: true, dshHome, dshVersion, cliPath }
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
