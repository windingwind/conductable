/**
 * Core isolation, verification, launch-spec, and profile snapshot/rollback helpers for
 * ADR-0014 (`INSTALL-01`, R08) on the unmodified packaged DeepSeek Harness Desktop.
 *
 * All host-binary invocations are injectable so decision logic is unit-tested deterministically.
 */
import { spawnSync as nodeSpawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** Pinned DSH Desktop/CLI version (docs/upstream-matrix.md). */
export const PINNED_DSH_VERSION = '0.4.1-alpha.1'

/** Pinned Apple Developer ID TeamIdentifier for official DeepSeek Harness Desktop builds. */
export const PINNED_DSH_TEAM_ID = 'NAN929V4UM'

const DEVTOOLS_READY_RE = /^DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+)$/
const SEED_DB_REL = join('data', 'conductable-install-seed.sqlite')
const SEED_CONFIG_REL = 'conductable.user.json'
const SNAPSHOT_MANIFEST = 'snapshot-manifest.json'

function resolveTarget(targetPath) {
  if (existsSync(targetPath)) return realpathSync(targetPath)
  try {
    if (lstatSync(targetPath).isSymbolicLink()) {
      throw new Error(`Refusing unresolved symlink for isolated Desktop path: ${targetPath}`)
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Refusing unresolved symlink')) throw err
  }
  const parent = dirname(targetPath)
  const realParent = existsSync(parent) ? realpathSync(parent) : resolve(parent)
  return resolve(realParent, targetPath.slice(parent.length).replace(/^[/\\]+/, ''))
}

function isInsideOrEqual(candidate, root) {
  return candidate === root || candidate.startsWith(root + sep)
}

function forbiddenRoots(homeDir) {
  const realHome = resolveTarget(homeDir)
  return [
    resolve(realHome, '.dsh'),
    resolve(realHome, '.codex'),
    resolve(realHome, '.claude'),
    resolve(realHome, 'Library', 'Application Support', 'DeepSeek Harness'),
    resolve(realHome, '.config', 'DeepSeek Harness'),
  ]
}

/**
 * Verifies that `dshHome` and `userDataDir` are distinct paths strictly inside `workDir`
 * and never resolve into owner home or default Electron `userData` directories.
 * @param {{ workDir: string, dshHome: string, userDataDir: string }} paths
 * @param {{ homeDir?: string }} [deps]
 */
export function assertIsolatedDesktopPaths({ workDir, dshHome, userDataDir }, deps = {}) {
  const realWork = resolveTarget(workDir)
  const realDsh = resolveTarget(dshHome)
  const realUserData = resolveTarget(userDataDir)
  const forbidden = forbiddenRoots(deps.homeDir ?? homedir())

  for (const [label, target] of [['dshHome', realDsh], ['userDataDir', realUserData]]) {
    for (const root of forbidden) {
      if (isInsideOrEqual(target, root)) {
        throw new Error(`Refusing owner/forbidden directory "${root}" for isolated ${label}`)
      }
    }
    if (!isInsideOrEqual(target, realWork)) {
      throw new Error(`Isolated ${label} (${target}) must be inside workDir (${realWork})`)
    }
  }
  if (isInsideOrEqual(realDsh, realUserData) || isInsideOrEqual(realUserData, realDsh)) {
    throw new Error('Isolated dshHome and userDataDir must be distinct directories')
  }
}

/**
 * Fails closed before any destructive step if isolation cannot be confirmed on disk and in env.
 * @param {{ workDir: string, dshHome: string, userDataDir: string, env: Record<string, string | undefined> }} state
 * @param {{ homeDir?: string }} [deps]
 */
export function verifyEffectiveIsolation({ workDir, dshHome, userDataDir, env }, deps = {}) {
  assertIsolatedDesktopPaths({ workDir, dshHome, userDataDir }, deps)
  if (!existsSync(dshHome)) throw new Error(`Isolated dshHome does not exist: ${dshHome}`)
  if (!existsSync(userDataDir)) throw new Error(`Isolated userDataDir does not exist: ${userDataDir}`)
  if (env.DSH_HOME !== dshHome) {
    throw new Error(`Effective DSH_HOME mismatch: expected "${dshHome}", got "${env.DSH_HOME ?? ''}"`)
  }
}

function defaultExec(cmd, args) {
  const res = nodeSpawnSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  if (res.error) throw res.error
  if (res.status !== 0) {
    throw new Error(`${cmd} exited with ${res.status}: ${(res.stderr || res.stdout || '').trim()}`)
  }
  return `${res.stdout ?? ''}${res.stderr ?? ''}`
}

/**
 * Verifies the unmodified packaged macOS `.app` bundle: version pin, executable/CLI presence,
 * deep Developer ID codesign, expected TeamIdentifier, and Gatekeeper (`spctl`) acceptance.
 * @param {string} appPath
 * @param {{ expectedVersion?: string, expectedTeamId?: string }} [options]
 * @param {{
 *   platform?: string,
 *   fileExists?: (path: string) => boolean,
 *   execFileSync?: (cmd: string, args: string[]) => string,
 * }} [deps]
 */
export function verifyPackagedDesktopApp(appPath, options = {}, deps = {}) {
  const platform = deps.platform ?? process.platform
  if (platform !== 'darwin') throw new Error(`Packaged Desktop verification requires macOS (got ${platform})`)
  const fileExists = deps.fileExists ?? existsSync
  const run = deps.execFileSync ?? defaultExec
  const expectedVersion = options.expectedVersion ?? PINNED_DSH_VERSION
  const expectedTeamId = options.expectedTeamId ?? PINNED_DSH_TEAM_ID

  const plistPath = join(appPath, 'Contents', 'Info.plist')
  if (!fileExists(appPath) || !fileExists(plistPath)) {
    throw new Error(`Packaged Desktop .app or Info.plist not found at ${appPath}`)
  }
  const version = run('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', plistPath]).trim()
  if (version !== expectedVersion) {
    throw new Error(`Packaged Desktop version mismatch: expected ${expectedVersion}, got ${version}`)
  }
  const bundleExec = run('plutil', ['-extract', 'CFBundleExecutable', 'raw', plistPath]).trim()
  const executable = join(appPath, 'Contents', 'MacOS', bundleExec)
  const dshCli = join(appPath, 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh')
  if (!fileExists(executable)) throw new Error(`Packaged Desktop executable missing: ${executable}`)
  if (!fileExists(dshCli)) throw new Error(`Packaged DSH CLI missing: ${dshCli}`)

  run('codesign', ['--verify', '--deep', '--strict', appPath])
  const signInfo = run('codesign', ['-dv', appPath])
  const teamMatch = /^TeamIdentifier=(.+)$/m.exec(signInfo)
  const teamId = teamMatch?.[1]?.trim() ?? ''
  if (teamId !== expectedTeamId) {
    throw new Error(`Packaged Desktop TeamIdentifier mismatch: expected ${expectedTeamId}, got "${teamId}"`)
  }
  try {
    run('spctl', ['--assess', '--type', 'execute', appPath])
  } catch (err) {
    throw new Error(`Gatekeeper (spctl) rejected packaged Desktop: ${err instanceof Error ? err.message : String(err)}`)
  }
  return { appPath, executable, dshCli, version, teamId }
}

/**
 * Builds the isolated launch command, args, and env for the packaged Desktop executable.
 * @param {{ executable: string, userDataDir: string, dshHome: string, env: Record<string, string | undefined> }} params
 */
export function buildDesktopLaunchSpec({ executable, userDataDir, dshHome, env }) {
  return {
    command: executable,
    args: ['--remote-debugging-port=0', `--user-data-dir=${userDataDir}`, '--lang=en-US'],
    env: { ...env, DSH_HOME: dshHome, DSH_TELEMETRY_DISABLED: '1' },
  }
}

/**
 * Parses Electron's DevTools readiness banner from a stderr line.
 * @param {string} line
 * @returns {string | null}
 */
export function parseDevToolsReadyLine(line) {
  const match = DEVTOOLS_READY_RE.exec(line.trim())
  return match?.[1] ?? null
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function collectDurableFiles(profileDir) {
  const files = []
  for (const name of ['cordis.patch.yml', SEED_CONFIG_REL]) {
    const full = join(profileDir, name)
    if (existsSync(full)) files.push(name)
  }
  const dataDir = join(profileDir, 'data')
  if (existsSync(dataDir)) {
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (entry.isFile()) files.push(relative(profileDir, full))
      }
    }
    walk(dataDir)
  }
  return files.toSorted()
}

/**
 * Seeds a profile-local SQLite record and user config file to verify upgrade and rollback survival.
 * @param {{ profileDir: string, markerKey: string, markerValue: string }} params
 */
export function seedUserProfileData({ profileDir, markerKey, markerValue }) {
  const dbPath = join(profileDir, SEED_DB_REL)
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('CREATE TABLE IF NOT EXISTS install_seed (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    db.prepare('INSERT OR REPLACE INTO install_seed (key, value) VALUES (?, ?)').run(markerKey, markerValue)
  } finally {
    db.close()
  }
  writeFileSync(join(profileDir, SEED_CONFIG_REL), `${JSON.stringify({ markerKey, markerValue }, null, 2)}\n`, 'utf8')
}

/**
 * Verifies that seeded SQLite state and user config survived an upgrade or rollback intact.
 * @param {{ profileDir: string, markerKey: string, markerValue: string }} params
 */
export function verifyUserProfileData({ profileDir, markerKey, markerValue }) {
  const dbPath = join(profileDir, SEED_DB_REL)
  const cfgPath = join(profileDir, SEED_CONFIG_REL)
  if (!existsSync(dbPath)) throw new Error(`Seeded SQLite database missing: ${dbPath}`)
  if (!existsSync(cfgPath)) throw new Error(`Seeded user config missing: ${cfgPath}`)
  const db = new DatabaseSync(dbPath, { readOnly: true })
  let sqliteValue = null
  try {
    const row = db.prepare('SELECT value FROM install_seed WHERE key = ?').get(markerKey)
    sqliteValue = typeof row?.value === 'string' ? row.value : null
  } finally {
    db.close()
  }
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'))
  const configPreserved = cfg.markerKey === markerKey && cfg.markerValue === markerValue
  const ok = sqliteValue === markerValue && configPreserved
  return { ok, sqliteValue, configPreserved }
}

/**
 * Snapshots durable profile files (SQLite DBs, `cordis.patch.yml`, user config) with SHA-256 digests.
 * @param {{ profileDir: string, snapshotDir: string }} params
 */
export function snapshotProfileState({ profileDir, snapshotDir }) {
  mkdirSync(snapshotDir, { recursive: true })
  const relFiles = collectDurableFiles(profileDir)
  const entries = relFiles.map((relPath) => {
    const src = join(profileDir, relPath)
    const dst = join(snapshotDir, 'files', relPath)
    mkdirSync(dirname(dst), { recursive: true })
    cpSync(src, dst)
    return { path: relPath, sha256: sha256File(dst) }
  })
  const manifest = { createdAt: new Date().toISOString(), files: entries }
  writeFileSync(join(snapshotDir, SNAPSHOT_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return manifest
}

/**
 * Restores a pre-upgrade profile snapshot and verifies restored SHA-256 digests match.
 * @param {{ profileDir: string, snapshotDir: string }} params
 */
export function restoreProfileSnapshot({ profileDir, snapshotDir }) {
  const manifest = JSON.parse(readFileSync(join(snapshotDir, SNAPSHOT_MANIFEST), 'utf8'))
  for (const entry of manifest.files) {
    const src = join(snapshotDir, 'files', entry.path)
    const dst = join(profileDir, entry.path)
    mkdirSync(dirname(dst), { recursive: true })
    cpSync(src, dst, { force: true })
    const actual = sha256File(dst)
    if (actual !== entry.sha256) {
      throw new Error(`Snapshot restore SHA-256 mismatch for ${entry.path}`)
    }
  }
  return manifest
}
