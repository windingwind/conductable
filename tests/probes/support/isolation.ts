/**
 * Harness home isolation guards for L3 real-model probes.
 *
 * Enforces the hard rule that probes never read, write, or copy `~/.dsh`, `~/.codex`, or
 * `~/.claude`. Credentials must be explicitly provisioned in an isolated test home.
 */
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'

/** Supported harnesses whose owner home directories are strictly off-limits. */
export type HarnessName = 'dsh' | 'codex' | 'claude'

const OWNER_DIR_NAMES: Readonly<Record<HarnessName, string>> = {
  dsh: '.dsh',
  codex: '.codex',
  claude: '.claude',
}

/** Typed error thrown when a probe attempts to use an owner harness home directory. */
export class HarnessIsolationError extends Error {
  /** Machine-readable error code. */
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'HarnessIsolationError'
    this.code = code
  }
}

/** Result of resolving an isolated harness home from an environment variable. */
export type IsolatedHarnessHomeResult =
  | { readonly ok: true; readonly homeDir: string }
  | { readonly ok: false; readonly reason: string }

function isDanglingSymlink(targetPath: string): boolean {
  try {
    return lstatSync(targetPath).isSymbolicLink()
  } catch {
    // ENOENT / ENOTDIR means no symlink exists at this path; safe to walk to parent.
    return false
  }
}

/** Resolves the real path of `targetPath`, walking up to the nearest existing ancestor. */
export function resolveCanonicalPath(targetPath: string): string {
  const abs = resolve(targetPath)
  const suffix: string[] = []
  let current = abs
  while (!existsSync(current)) {
    if (isDanglingSymlink(current)) {
      throw new HarnessIsolationError(
        'DANGLING_SYMLINK',
        `Refusing unresolved symlink "${current}" for isolated harness path.`,
      )
    }
    const parent = dirname(current)
    if (parent === current) return abs
    suffix.unshift(current.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)))
    current = parent
  }
  const realBase = realpathSync(current)
  return suffix.length > 0 ? join(realBase, ...suffix) : realBase
}

/**
 * Throws `HarnessIsolationError` if `candidatePath` resolves inside `~/.dsh`, `~/.codex`, or
 * `~/.claude`. Returns the canonical path when safe.
 */
export function assertNotOwnerHarnessHome(
  candidatePath: string,
  harness?: HarnessName,
  ownerHomeDir: string = homedir(),
): string {
  const realTarget = resolveCanonicalPath(candidatePath)
  const checks: readonly HarnessName[] = harness ? [harness] : ['dsh', 'codex', 'claude']
  for (const name of checks) {
    const forbidden = resolveCanonicalPath(join(ownerHomeDir, OWNER_DIR_NAMES[name]))
    if (realTarget === forbidden || realTarget.startsWith(forbidden + sep)) {
      throw new HarnessIsolationError(
        'OWNER_HOME_FORBIDDEN',
        `Refusing owner ${name} home directory for isolated probe.`,
      )
    }
  }
  return realTarget
}

/**
 * Reads an isolated harness home path from `envVar`. Returns `{ ok: false, reason }` when unset
 * so callers record `NOT_VERIFIED`, and throws `HarnessIsolationError` if it targets `~/.<harness>`.
 */
export function resolveIsolatedHarnessHome(
  envVar: string,
  harness: HarnessName,
  env: NodeJS.ProcessEnv = process.env,
  ownerHomeDir: string = homedir(),
): IsolatedHarnessHomeResult {
  const raw = env[envVar]?.trim()
  if (!raw) {
    return {
      ok: false,
      reason: `${envVar} is not set; isolated ${harness} credentials are required (never ~/.${harness}).`,
    }
  }
  const homeDir = assertNotOwnerHarnessHome(raw, harness, ownerHomeDir)
  return { ok: true, homeDir }
}
