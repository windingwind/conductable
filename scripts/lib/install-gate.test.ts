/**
 * Behaviour tests for ADR-0014 (`INSTALL-01`) packaged-Desktop isolation, app signature/version
 * verification, Desktop launch spec, and profile snapshot/rollback survival helpers.
 * All host binary invocations are injected so these tests run deterministically without launching Electron.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  InstallGateError,
  PINNED_DSH_TEAM_ID,
  PINNED_DSH_UPGRADE_VERSION,
  PINNED_DSH_VERSION,
  assertIsolatedDesktopPaths,
  assertPathContainedIn,
  buildDesktopLaunchSpec,
  captureDirFreshness,
  formatFailureDiagnostic,
  hasFreshActivity,
  parseDevToolsReadyLine,
  prepareMessagingV3ForMigration,
  readCrossHostActivationProbeReport,
  readInstallStoreProbeReport,
  readIsolatedFile,
  resolveCrossHostUpgradeApp,
  restoreProfileSnapshot,
  sanitizeDiagnostic,
  seedUserProfileData,
  snapshotProfileState,
  verifyEffectiveIsolation,
  verifyInstalledPluginIds,
  verifyMessagingMigrationAndBackup,
  verifyMessagingMigrationIdempotentReopen,
  verifyPackagedDesktopApp,
  verifyUserProfileData,
  writeCrossHostActivationProbeOverlay,
  writeInstallStoreProbeOverlay,
  writeIsolatedFile,
} from './install-gate.mjs'
import { checkPackageHostEngine } from './install-neg-fixtures.mjs'
import { DatabaseSync } from 'node:sqlite'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('assertIsolatedDesktopPaths and verifyEffectiveIsolation', () => {
  it('accepts distinct dshHome and userDataDir strictly inside workDir', () => {
    const workDir = makeTempDir('install-gate-ok-')
    const dshHome = join(workDir, 'dsh-home')
    const userDataDir = join(workDir, 'user-data')
    mkdirSync(dshHome, { recursive: true })
    mkdirSync(userDataDir, { recursive: true })

    expect(() => assertIsolatedDesktopPaths({ workDir, dshHome, userDataDir })).not.toThrow()
    expect(() => verifyEffectiveIsolation({
      workDir,
      dshHome,
      userDataDir,
      env: { DSH_HOME: dshHome },
    })).not.toThrow()
  })

  it('rejects dshHome or userDataDir outside workDir or overlapping each other', () => {
    const workDir = makeTempDir('install-gate-scope-')
    const outside = makeTempDir('install-gate-outside-')
    const dshHome = join(workDir, 'dsh-home')
    mkdirSync(dshHome, { recursive: true })

    expect(() => assertIsolatedDesktopPaths({ workDir, dshHome, userDataDir: outside }))
      .toThrow(/must be inside workDir/i)
    expect(() => assertIsolatedDesktopPaths({ workDir, dshHome, userDataDir: join(dshHome, 'ud') }))
      .toThrow(/distinct/i)
  })

  it('rejects symlinks pointing into forbidden owner home or Electron userData directories', () => {
    const fakeHome = makeTempDir('install-gate-home-')
    const forbiddenUserData = join(fakeHome, 'Library', 'Application Support', 'DeepSeek Harness')
    mkdirSync(forbiddenUserData, { recursive: true })
    const workDir = makeTempDir('install-gate-work-')
    const dshHome = join(workDir, 'dsh-home')
    const userDataLink = join(workDir, 'user-data')
    mkdirSync(dshHome, { recursive: true })
    symlinkSync(forbiddenUserData, userDataLink)

    expect(() => assertIsolatedDesktopPaths(
      { workDir, dshHome, userDataDir: userDataLink },
      { homeDir: fakeHome },
    )).toThrow(/refusing owner|forbidden/i)
  })

  it('fails closed in verifyEffectiveIsolation when env.DSH_HOME mismatches or dirs do not exist', () => {
    const workDir = makeTempDir('install-gate-closed-')
    const dshHome = join(workDir, 'dsh-home')
    const userDataDir = join(workDir, 'user-data')

    expect(() => verifyEffectiveIsolation({
      workDir,
      dshHome,
      userDataDir,
      env: { DSH_HOME: dshHome },
    })).toThrow(/does not exist/i)

    mkdirSync(dshHome, { recursive: true })
    mkdirSync(userDataDir, { recursive: true })
    expect(() => verifyEffectiveIsolation({
      workDir,
      dshHome,
      userDataDir,
      env: { DSH_HOME: '/wrong/path' },
    })).toThrow(/DSH_HOME mismatch/i)
  })

  it('rejects symlinked nested profile directory escaping workDir before writes or restores', () => {
    const fakeHome = makeTempDir('install-gate-nested-home-')
    const fakeOwnerDsh = join(fakeHome, '.dsh')
    mkdirSync(fakeOwnerDsh, { recursive: true })
    const workDir = makeTempDir('install-gate-nested-work-')
    const dshHome = join(workDir, 'dsh-home')
    const userDataDir = join(workDir, 'user-data')
    mkdirSync(join(dshHome, 'profiles'), { recursive: true })
    mkdirSync(userDataDir, { recursive: true })
    const escapedProfile = join(dshHome, 'profiles', 'desktop')
    symlinkSync(fakeOwnerDsh, escapedProfile)

    expect(() => assertPathContainedIn(escapedProfile, workDir, 'profileDir', { homeDir: fakeHome }))
      .toThrow(/refusing owner|forbidden/i)
    expect(() => seedUserProfileData({ profileDir: escapedProfile, workDir, markerKey: 'k', markerValue: 'v' }, { homeDir: fakeHome }))
      .toThrow(/refusing owner|forbidden/i)
  })
})

describe('fresh per-boot activity, plugin-ID verification, WAL rollback, and sanitization', () => {
  it('detects stale prepopulated directory with no fresh per-boot writes', () => {
    const dir = makeTempDir('install-gate-fresh-')
    writeFileSync(join(dir, 'old-cache.bin'), 'stale', 'utf8')
    const before = captureDirFreshness(dir)
    expect(hasFreshActivity(dir, before)).toBe(false)

    writeFileSync(join(dir, 'new-state.bin'), 'fresh', 'utf8')
    expect(hasFreshActivity(dir, before)).toBe(true)
  })

  it('verifies installed plugin IDs from bundle and independent package patch manifests', () => {
    const profileDir = makeTempDir('install-gate-plugins-')
    const bundleDir = join(profileDir, 'node_modules', '@conductable', 'bundle')
    const sessDir = join(profileDir, 'node_modules', '@conductable', 'session')
    const exDir = join(profileDir, 'node_modules', '@conductable', 'example-provider')
    mkdirSync(bundleDir, { recursive: true })
    mkdirSync(sessDir, { recursive: true })
    mkdirSync(exDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
      dependencies: { '@conductable/bundle': '0.0.0', '@conductable/example-provider': '0.0.0' },
    }))
    writeFileSync(join(bundleDir, 'cordis.patch.yml'), '- id: conductable-session\n  use: "@conductable/session"\n')
    writeFileSync(join(sessDir, 'package.json'), JSON.stringify({ name: '@conductable/session', version: '0.0.0' }))
    writeFileSync(join(exDir, 'cordis.patch.yml'), '- id: conductable-example-provider\n')

    expect(verifyInstalledPluginIds(profileDir, ['conductable-session', 'conductable-example-provider'])).toEqual({
      ok: true,
      missing: [],
    })
    expect(verifyInstalledPluginIds(profileDir, ['conductable-session', 'conductable-missing'])).toEqual({
      ok: false,
      missing: ['conductable-missing'],
    })
  })

  it('removes post-upgrade WAL sidecars on snapshot restore so reopened DB returns base value', () => {
    const workDir = makeTempDir('install-gate-wal-')
    const profileDir = join(workDir, 'profile')
    const snapshotDir = join(workDir, 'snapshot')
    mkdirSync(join(profileDir, 'data'), { recursive: true })
    const dbPath = join(profileDir, 'data', 'conductable-install-seed.sqlite')

    const db1 = new DatabaseSync(dbPath)
    try {
      db1.exec('PRAGMA journal_mode=WAL; CREATE TABLE install_seed (key TEXT PRIMARY KEY, value TEXT NOT NULL);')
      db1.prepare('INSERT INTO install_seed (key, value) VALUES (?, ?)').run('k', 'base-val')
    } finally {
      db1.close()
    }
    writeFileSync(join(profileDir, 'conductable.user.json'), JSON.stringify({ markerKey: 'k', markerValue: 'base-val' }))
    snapshotProfileState({ profileDir, snapshotDir, workDir })

    // Simulate upgraded write with retained WAL sidecar (as after an interrupted shutdown)
    const db2 = new DatabaseSync(dbPath)
    try {
      db2.exec('PRAGMA wal_autocheckpoint=0;')
      db2.prepare('INSERT OR REPLACE INTO install_seed (key, value) VALUES (?, ?)').run('k', 'upgraded-val')
      // Copy WAL bytes aside before close so we can leave an uncheckpointed WAL after close
      const walPath = `${dbPath}-wal`
      const walBytes = readFileSync(walPath)
      db2.close()
      writeFileSync(walPath, walBytes)
    } catch {
      db2.close()
    }

    restoreProfileSnapshot({ profileDir, snapshotDir, workDir })
    expect(verifyUserProfileData({ profileDir, markerKey: 'k', markerValue: 'base-val' })).toEqual({
      ok: true,
      sqliteValue: 'base-val',
      configPreserved: true,
    })
  })

  it('redacts absolute paths (including spaces) and case-insensitive Bearer/Basic Authorization headers', () => {
    const raw = 'Failed at /tmp/install canary dir/Missing.app with Authorization: bearer syntheticTokenOnly12345 and Authorization: Basic dXNlcjpwYXNz'
    const clean = sanitizeDiagnostic(raw)
    expect(clean).not.toContain('/tmp/install canary dir')
    expect(clean).not.toContain('syntheticTokenOnly12345')
    expect(clean).not.toContain('dXNlcjpwYXNz')

    const rawErr = Object.assign(
      new Error('Authorization: bearer syntheticTokenOnly12345 at /tmp/private space/file'),
      { name: 'Authorization: bearer 123456789012345' },
    )
    const formatted = formatFailureDiagnostic(rawErr, 'verify-desktop-app')
    expect(formatted).toBe('verify-desktop-app:UNEXPECTED_ERROR')
    const serialized = JSON.stringify({ error: formatted, notes: `INSTALL-01 failed at ${formatted}` })
    expect(serialized).not.toContain('syntheticTokenOnly12345')
    expect(serialized).not.toContain('123456789012345')
    expect(serialized).not.toContain('private space')

    const structured = formatFailureDiagnostic(new InstallGateError('dsh-cli', 'DSH_CLI_FAILED', 'subcommand=plugin exit=1'))
    expect(structured).toBe('dsh-cli:DSH_CLI_FAILED (subcommand=plugin exit=1)')
  })

  it('rejects symlinked leaf cordis.patch.yml and symlinked snapshot destination without mutating outside bytes', () => {
    const outsideDir = makeTempDir('install-gate-leaf-outside-')
    const outsideFile = join(outsideDir, 'owner-patch.yml')
    writeFileSync(outsideFile, 'ORIGINAL_OWNER_BYTES', 'utf8')

    const workDir = makeTempDir('install-gate-leaf-work-')
    const profileDir = join(workDir, 'dsh-home', 'profiles', 'desktop')
    const snapshotDir = join(workDir, 'snapshot')
    mkdirSync(profileDir, { recursive: true })
    const leafLink = join(profileDir, 'cordis.patch.yml')
    symlinkSync(outsideFile, leafLink)

    expect(() => writeIsolatedFile(leafLink, '# overwritten\n', workDir, 'cordis.patch.yml')).toThrow(/must be inside workDir/i)
    expect(() => readIsolatedFile(leafLink, workDir, 'cordis.patch.yml')).toThrow(/must be inside workDir/i)
    expect(readFileSync(outsideFile, 'utf8')).toBe('ORIGINAL_OWNER_BYTES')

    // Now test symlinked snapshot destination leaving outside bytes intact
    rmSync(leafLink)
    writeFileSync(leafLink, '# safe local patch\n', 'utf8')
    mkdirSync(join(snapshotDir, 'files'), { recursive: true })
    symlinkSync(outsideFile, join(snapshotDir, 'files', 'cordis.patch.yml'))
    expect(() => snapshotProfileState({ profileDir, snapshotDir, workDir })).toThrow(/must be inside workDir/i)
    expect(readFileSync(outsideFile, 'utf8')).toBe('ORIGINAL_OWNER_BYTES')
  })

  it('rejects symlinked snapshot-manifest.json and symlinked restore source without mutating outside or profile bytes', () => {
    const outsideDir = makeTempDir('install-gate-snap-outside-')
    const outsideManifest = join(outsideDir, 'outside-manifest.json')
    writeFileSync(outsideManifest, 'OUTSIDE_MANIFEST_ORIGINAL', 'utf8')
    writeFileSync(join(outsideDir, 'cordis.patch.yml'), '# TAMPERED_OUTSIDE\n', 'utf8')

    const workDir = makeTempDir('install-gate-snap-work-')
    const profileDir = join(workDir, 'dsh-home', 'profiles', 'desktop')
    const badSnapDir = join(workDir, 'bad-snap')
    mkdirSync(profileDir, { recursive: true })
    mkdirSync(badSnapDir, { recursive: true })
    writeFileSync(join(profileDir, 'cordis.patch.yml'), '# ORIGINAL_PROFILE\n', 'utf8')

    // 1. Symlinked snapshot-manifest.json must fail before overwriting outside bytes
    symlinkSync(outsideManifest, join(badSnapDir, 'snapshot-manifest.json'))
    expect(() => snapshotProfileState({ profileDir, snapshotDir: badSnapDir, workDir })).toThrow(/must be inside workDir/i)
    expect(readFileSync(outsideManifest, 'utf8')).toBe('OUTSIDE_MANIFEST_ORIGINAL')

    // 2. Clean snapshot, then replace snapshotDir/files with symlink to outside dir: restore must reject before mutating profile
    const goodSnapDir = join(workDir, 'good-snap')
    snapshotProfileState({ profileDir, snapshotDir: goodSnapDir, workDir })
    writeFileSync(join(profileDir, 'cordis.patch.yml'), '# PROFILE_BEFORE_RESTORE\n', 'utf8')
    rmSync(join(goodSnapDir, 'files'), { recursive: true, force: true })
    symlinkSync(outsideDir, join(goodSnapDir, 'files'))
    expect(() => restoreProfileSnapshot({ profileDir, snapshotDir: goodSnapDir, workDir })).toThrow(/must be inside workDir/i)
    expect(readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8')).toBe('# PROFILE_BEFORE_RESTORE\n')
  })

  it('treats a stale preexisting profile lock with userData-only writes as no fresh DSH_HOME activity', () => {
    const workDir = makeTempDir('install-gate-stale-lock-')
    const dshHome = join(workDir, 'dsh-home')
    const userDataDir = join(workDir, 'user-data')
    const lockPath = join(dshHome, 'profiles', 'desktop', 'lock')
    mkdirSync(join(dshHome, 'profiles', 'desktop'), { recursive: true })
    mkdirSync(userDataDir, { recursive: true })
    writeFileSync(lockPath, 'stale-lock', 'utf8')

    const beforeDsh = captureDirFreshness(dshHome)
    const beforeUserData = captureDirFreshness(userDataDir)

    // Stub writes only to userDataDir, leaving stale lock untouched
    writeFileSync(join(userDataDir, 'cache.bin'), 'fresh-cache', 'utf8')
    expect(hasFreshActivity(userDataDir, beforeUserData)).toBe(true)
    expect(hasFreshActivity(dshHome, beforeDsh)).toBe(false)
  })
})

describe('verifyPackagedDesktopApp', () => {
  function fakeExec(overrides: Partial<Record<string, string | Error>> = {}) {
    return (cmd: string, args: string[]) => {
      const key = `${cmd} ${args[0] ?? ''} ${args[1] ?? ''}`.trim()
      for (const [pattern, response] of Object.entries(overrides)) {
        if (key.includes(pattern) || args.join(' ').includes(pattern)) {
          if (response instanceof Error) throw response
          return response ?? ''
        }
      }
      if (cmd === 'plutil' && args.includes('CFBundleExecutable')) return 'DeepSeek Harness\n'
      if (cmd === 'plutil' && args.includes('CFBundleShortVersionString')) return `${PINNED_DSH_VERSION}\n`
      if (cmd === 'codesign' && args.includes('--verify')) return ''
      if (cmd === 'codesign' && args.includes('-dv')) return `TeamIdentifier=${PINNED_DSH_TEAM_ID}\n`
      if (cmd === 'spctl') return ''
      return ''
    }
  }

  it('returns verified executable, CLI, version, and teamId for a valid macOS .app', () => {
    const info = verifyPackagedDesktopApp('/fake/DeepSeek Harness.app', {}, {
      platform: 'darwin',
      fileExists: () => true,
      execFileSync: fakeExec(),
    })
    expect(info).toEqual({
      appPath: '/fake/DeepSeek Harness.app',
      executable: '/fake/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
      dshCli: '/fake/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
      version: PINNED_DSH_VERSION,
      teamId: PINNED_DSH_TEAM_ID,
    })
  })

  it('fails on version mismatch, wrong TeamIdentifier, or Gatekeeper rejection', () => {
    expect(() => verifyPackagedDesktopApp('/fake/DeepSeek Harness.app', {}, {
      platform: 'darwin',
      fileExists: () => true,
      execFileSync: fakeExec({ CFBundleShortVersionString: '0.5.0\n' }),
    })).toThrow(/version mismatch/i)

    expect(() => verifyPackagedDesktopApp('/fake/DeepSeek Harness.app', {}, {
      platform: 'darwin',
      fileExists: () => true,
      execFileSync: fakeExec({ '-dv': 'TeamIdentifier=WRONGTEAM1\n' }),
    })).toThrow(/TeamIdentifier/i)

    expect(() => verifyPackagedDesktopApp('/fake/DeepSeek Harness.app', {}, {
      platform: 'darwin',
      fileExists: () => true,
      execFileSync: fakeExec({ spctl: new Error('rejected') }),
    })).toThrow(/Gatekeeper|spctl/i)
  })
})

describe('resolveCrossHostUpgradeApp (D316 alpha.1 -> alpha.2)', () => {
  function fakeExecUpgrade(overrides: Partial<Record<string, string | Error>> = {}) {
    return (cmd: string, args: string[]) => {
      const key = `${cmd} ${args[0] ?? ''} ${args[1] ?? ''}`.trim()
      for (const [pattern, response] of Object.entries(overrides)) {
        if (key.includes(pattern) || args.join(' ').includes(pattern)) {
          if (response instanceof Error) throw response
          return response ?? ''
        }
      }
      if (cmd === 'plutil' && args.includes('CFBundleExecutable')) return 'DeepSeek Harness\n'
      if (cmd === 'plutil' && args.includes('CFBundleShortVersionString')) return `${PINNED_DSH_UPGRADE_VERSION}\n`
      if (cmd === 'codesign' && args.includes('--verify')) return ''
      if (cmd === 'codesign' && args.includes('-dv')) return `TeamIdentifier=${PINNED_DSH_TEAM_ID}\n`
      if (cmd === 'spctl') return ''
      return ''
    }
  }

  it('returns available:false when upgradeAppPath is unset or missing on disk', () => {
    expect(resolveCrossHostUpgradeApp('/fake/alpha1/DeepSeek Harness.app', '', {}, {
      platform: 'darwin',
      fileExists: () => false,
    })).toEqual({ available: false, reason: 'missing-upgrade-app' })

    expect(resolveCrossHostUpgradeApp('/fake/alpha1/DeepSeek Harness.app', '/fake/missing/DeepSeek Harness.app', {}, {
      platform: 'darwin',
      fileExists: () => false,
    })).toEqual({ available: false, reason: 'missing-upgrade-app' })
  })

  it('verifies a distinct 0.4.1-alpha.2 .app bundle with TeamIdentifier and Gatekeeper checks (normalizing relative paths)', () => {
    const relUpgrade = 'relative-upgrade/DeepSeek Harness.app'
    const absUpgrade = resolve(relUpgrade)
    const res = resolveCrossHostUpgradeApp(
      '/fake/alpha1/DeepSeek Harness.app',
      relUpgrade,
      {},
      {
        platform: 'darwin',
        fileExists: () => true,
        execFileSync: fakeExecUpgrade(),
      },
    )
    expect(res).toEqual({
      available: true,
      app: {
        appPath: absUpgrade,
        executable: join(absUpgrade, 'Contents', 'MacOS', 'DeepSeek Harness'),
        dshCli: join(absUpgrade, 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh'),
        version: '0.4.1-alpha.2',
        teamId: PINNED_DSH_TEAM_ID,
      },
    })
  })

  it('rejects upgradeAppPath pointing to the same .app as baseAppPath (including via symlink)', () => {
    const dir = makeTempDir('install-gate-same-app-')
    const baseApp = join(dir, 'DeepSeek Harness.app')
    const linkApp = join(dir, 'DeepSeek Harness Link.app')
    mkdirSync(baseApp, { recursive: true })
    symlinkSync(baseApp, linkApp)

    expect(() => resolveCrossHostUpgradeApp(baseApp, baseApp, {}, {
      platform: 'darwin',
      fileExists: () => true,
      execFileSync: fakeExecUpgrade(),
    })).toThrow(/distinct/i)

    expect(() => resolveCrossHostUpgradeApp(baseApp, linkApp, {}, {
      platform: 'darwin',
      fileExists: () => true,
      execFileSync: fakeExecUpgrade(),
    })).toThrow(/distinct/i)
  })

  it('fails closed when upgradeAppPath has wrong version or wrong TeamIdentifier', () => {
    expect(() => resolveCrossHostUpgradeApp(
      '/fake/alpha1/DeepSeek Harness.app',
      '/fake/alpha2/DeepSeek Harness.app',
      {},
      {
        platform: 'darwin',
        fileExists: () => true,
        execFileSync: fakeExecUpgrade({ CFBundleShortVersionString: `${PINNED_DSH_VERSION}\n` }),
      },
    )).toThrow(/version mismatch/i)

    expect(() => resolveCrossHostUpgradeApp(
      '/fake/alpha1/DeepSeek Harness.app',
      '/fake/alpha2/DeepSeek Harness.app',
      {},
      {
        platform: 'darwin',
        fileExists: () => true,
        execFileSync: fakeExecUpgrade({ '-dv': 'TeamIdentifier=BADTEAM123\n' }),
      },
    )).toThrow(/TeamIdentifier/i)
  })
})

describe('buildDesktopLaunchSpec and parseDevToolsReadyLine', () => {
  it('builds an isolated launch spec with --user-data-dir and DSH_HOME', () => {
    const spec = buildDesktopLaunchSpec({
      executable: '/fake/DeepSeek Harness',
      userDataDir: '/tmp/run/user-data',
      dshHome: '/tmp/run/dsh-home',
      env: { PATH: '/usr/bin' },
    })
    expect(spec.command).toBe('/fake/DeepSeek Harness')
    expect(spec.args).toContain('--remote-debugging-port=0')
    expect(spec.args).toContain('--user-data-dir=/tmp/run/user-data')
    expect(spec.env['DSH_HOME']).toBe('/tmp/run/dsh-home')
    expect(spec.env['DSH_TELEMETRY_DISABLED']).toBe('1')
  })

  it('extracts DevTools WebSocket URL from Electron stderr lines', () => {
    expect(parseDevToolsReadyLine('DevTools listening on ws://127.0.0.1:54321/devtools/browser/abc-123'))
      .toBe('ws://127.0.0.1:54321/devtools/browser/abc-123')
    expect(parseDevToolsReadyLine('some other log line')).toBeNull()
  })
})

describe('profile user-data seeding, snapshot, and rollback', () => {
  it('preserves seeded SQLite + user config across upgrade and restores pre-upgrade state on rollback', () => {
    const workDir = makeTempDir('install-gate-snap-')
    const profileDir = join(workDir, 'profile')
    const snapshotDir = join(workDir, 'snapshot')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'cordis.patch.yml'), '# user patch\nplugins: {}\n', 'utf8')

    seedUserProfileData({ profileDir, markerKey: 'install-seed', markerValue: 'base-v1-value' })
    expect(verifyUserProfileData({ profileDir, markerKey: 'install-seed', markerValue: 'base-v1-value' })).toEqual({
      ok: true,
      sqliteValue: 'base-v1-value',
      configPreserved: true,
    })

    const snap = snapshotProfileState({ profileDir, snapshotDir })
    expect(snap.files.length).toBeGreaterThanOrEqual(2)

    // Simulate an upgrade mutating the SQLite store and user config
    seedUserProfileData({ profileDir, markerKey: 'install-seed', markerValue: 'upgraded-v2-value' })
    writeFileSync(join(profileDir, 'cordis.patch.yml'), '# mutated\n', 'utf8')

    restoreProfileSnapshot({ profileDir, snapshotDir })
    expect(verifyUserProfileData({ profileDir, markerKey: 'install-seed', markerValue: 'base-v1-value' })).toEqual({
      ok: true,
      sqliteValue: 'base-v1-value',
      configPreserved: true,
    })
    expect(readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8')).toBe('# user patch\nplugins: {}\n')
  })

  it('snapshots and restores profile package.json so a mutated bundle dependency version reverts on rollback', () => {
    const workDir = makeTempDir('install-gate-pkg-snap-')
    const profileDir = join(workDir, 'dsh-home', 'profiles', 'desktop')
    const snapshotDir = join(workDir, 'snapshot')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop',
      dependencies: { '@conductable/bundle': '0.0.0', '@conductable/example-provider': '0.0.0' },
    }, null, 2))
    writeFileSync(join(profileDir, 'cordis.patch.yml'), '# user patch\n', 'utf8')

    const snap = snapshotProfileState({ profileDir, snapshotDir, workDir })
    expect(snap.files.some((f) => f.path === 'package.json')).toBe(true)

    // Mutate profile package.json dependency from 0.0.0 to 0.0.1 while leaving installed plugin files intact
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop',
      dependencies: { '@conductable/bundle': '0.0.1', '@conductable/example-provider': '0.0.0' },
    }, null, 2))

    restoreProfileSnapshot({ profileDir, snapshotDir, workDir })
    const restored = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    expect(restored.dependencies['@conductable/bundle']).toBe('0.0.0')
    expect(restored.dependencies['@conductable/example-provider']).toBe('0.0.0')
  })
})

describe('cross-host Cordis peer control and fresh per-boot activation probe', () => {
  it('refuses an exact alpha.1 Cordis peer on alpha.2 (4.3.1-alpha.3) while accepting ~4.3.1-alpha.1', () => {
    const exactAlpha1PeerPkg = {
      name: '@conductable/strict-alpha1-control',
      engines: { dsh: '>=0.4.1-alpha.1 <0.5.0' },
      peerDependencies: { '@deepseek-ai/cordis': '4.3.1-alpha.1' },
    }
    const tildePeerPkg = {
      name: '@conductable/example-provider',
      engines: { dsh: '>=0.4.1-alpha.1 <0.5.0' },
      peerDependencies: { '@deepseek-ai/cordis': '~4.3.1-alpha.1' },
    }

    expect(checkPackageHostEngine(exactAlpha1PeerPkg, PINNED_DSH_VERSION, '4.3.1-alpha.1')).toEqual({ ok: true })
    const refused = checkPackageHostEngine(exactAlpha1PeerPkg, PINNED_DSH_UPGRADE_VERSION, '4.3.1-alpha.3')
    expect(refused.ok).toBe(false)
    expect(refused.error?.code).toBe('UNSUPPORTED')
    expect(refused.error?.component).toBe('@deepseek-ai/cordis')
    expect(checkPackageHostEngine(tildePeerPkg, PINNED_DSH_UPGRADE_VERSION, '4.3.1-alpha.3')).toEqual({ ok: true })
  })

  it('rejects missing, stale-nonce, provider-inactive, and missing-Cordis reports even when plugin files are intact', () => {
    const workDir = makeTempDir('install-gate-probe-')
    const dshHome = join(workDir, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'desktop')
    const bundleDir = join(profileDir, 'node_modules', '@conductable', 'bundle')
    mkdirSync(bundleDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ dependencies: { '@conductable/bundle': '0.0.0' } }))
    writeFileSync(join(bundleDir, 'cordis.patch.yml'), '- id: conductable-session\n')

    // Intact plugin files alone must NOT satisfy activation verification
    expect(verifyInstalledPluginIds(profileDir, ['conductable-session']).ok).toBe(true)

    const overlay = writeCrossHostActivationProbeOverlay({ workDir, dshHome })
    expect(readFileSync(overlay.homePatchPath, 'utf8')).toContain('conductable-cross-host-activation-probe')

    const reportPath = join(workDir, 'probe.json')
    expect(readCrossHostActivationProbeReport({ reportPath, expectedNonce: 'boot-2', workDir })).toMatchObject({
      ok: false,
      reason: 'missing-report',
    })

    // Stale report from an earlier boot
    writeFileSync(reportPath, JSON.stringify({
      nonce: 'boot-1',
      activatedInHost: true,
      dshProviderActive: true,
      cordisVersion: '4.3.1-alpha.3',
    }))
    expect(readCrossHostActivationProbeReport({ reportPath, expectedNonce: 'boot-2', workDir })).toMatchObject({
      ok: false,
      reason: 'stale-nonce',
    })

    // Matching nonce but inactive provider
    writeFileSync(reportPath, JSON.stringify({
      nonce: 'boot-2',
      activatedInHost: true,
      dshProviderActive: false,
      cordisVersion: '4.3.1-alpha.3',
    }))
    expect(readCrossHostActivationProbeReport({ reportPath, expectedNonce: 'boot-2', workDir })).toMatchObject({
      ok: false,
      reason: 'provider-inactive',
    })

    // Matching nonce and active provider but missing Cordis version
    writeFileSync(reportPath, JSON.stringify({
      nonce: 'boot-2',
      activatedInHost: true,
      dshProviderActive: true,
      cordisVersion: null,
    }))
    expect(readCrossHostActivationProbeReport({ reportPath, expectedNonce: 'boot-2', workDir })).toMatchObject({
      ok: false,
      reason: 'missing-cordis-version',
    })

    // Fresh valid report
    writeFileSync(reportPath, JSON.stringify({
      nonce: 'boot-2',
      activatedInHost: true,
      dshProviderActive: true,
      cordisVersion: '4.3.1-alpha.3',
    }))
    expect(readCrossHostActivationProbeReport({ reportPath, expectedNonce: 'boot-2', workDir })).toEqual({
      ok: true,
      reason: 'ok',
      activatedInHost: true,
      dshProviderActive: true,
      cordisVersion: '4.3.1-alpha.3',
    })
  })
})

describe('ADR-0014 §3 install store probe overlay, report validation, and dataDir snapshot/restore', () => {
  it('writes an isolated store-probe overlay and validates seed/verify reports strictly', () => {
    const workDir = makeTempDir('install-store-probe-')
    const dshHome = join(workDir, 'dsh-home')
    mkdirSync(dshHome, { recursive: true })

    const overlay = writeInstallStoreProbeOverlay({ workDir, dshHome })
    expect(existsSync(overlay.probeModulePath)).toBe(true)
    expect(existsSync(overlay.homePatchPath)).toBe(true)
    expect(readFileSync(overlay.homePatchPath, 'utf8')).toContain('conductable-install-store-probe')

    const reportPath = join(workDir, 'store-probe.json')
    expect(readInstallStoreProbeReport({ reportPath, expectedNonce: 'n1', expectedMode: 'seed', workDir })).toMatchObject({
      ok: false,
      reason: 'missing-report',
    })

    // Seed report: stale nonce & missing volatile/task/decision rejected, complete seed accepted
    const fullSeed = {
      nonce: 'n1',
      mode: 'seed',
      ok: true,
      bindingEpoch: 1,
      messageId: 'm1',
      sessionId: 's1',
      taskId: 't1',
      decisionId: 'd1',
      volatileApproval: { nativeRequestId: 'nr1', actionDigest: 'sha256:abc', generation: 1 },
    }
    writeFileSync(reportPath, JSON.stringify({ ...fullSeed, nonce: 'old' }))
    expect(readInstallStoreProbeReport({ reportPath, expectedNonce: 'n1', expectedMode: 'seed', workDir })).toMatchObject({
      ok: false,
      reason: 'stale-nonce',
    })
    writeFileSync(reportPath, JSON.stringify({ ...fullSeed, volatileApproval: null }))
    expect(readInstallStoreProbeReport({ reportPath, expectedNonce: 'n1', expectedMode: 'seed', workDir })).toMatchObject({
      ok: false,
      reason: 'seed-incomplete',
    })
    writeFileSync(reportPath, JSON.stringify(fullSeed))
    expect(readInstallStoreProbeReport({ reportPath, expectedNonce: 'n1', expectedMode: 'seed', workDir })).toEqual({
      ok: true,
      reason: 'ok',
      bindingEpoch: 1,
      messageId: 'm1',
      sessionId: 's1',
      taskId: 't1',
      decisionId: 'd1',
      volatileApproval: { nativeRequestId: 'nr1', actionDigest: 'sha256:abc', generation: 1 },
    })

    // Verify report: mode mismatch & single-field failures rejected (lost grant, changed text, demoted ownership, resurrected volatile, accepted stale replay, missing task/decision); all-true accepted
    expect(readInstallStoreProbeReport({ reportPath, expectedNonce: 'n1', expectedMode: 'verify', workDir })).toMatchObject({
      ok: false,
      reason: 'mode-mismatch',
    })
    const validVerify = {
      nonce: 'n2',
      mode: 'verify',
      ok: true,
      participantFound: true,
      scopeFound: true,
      grantFound: true,
      bindingEpochMatched: true,
      messageFound: true,
      messageEpochMatched: true,
      messageTextMatched: true,
      sessionFound: true,
      sessionOwnershipManaged: true,
      volatileNotResurrected: true,
      staleReplayRefused: true,
      taskFound: true,
      decisionFound: true,
    }
    for (const field of [
      'scopeFound',
      'grantFound',
      'messageEpochMatched',
      'messageTextMatched',
      'sessionOwnershipManaged',
      'volatileNotResurrected',
      'staleReplayRefused',
      'taskFound',
      'decisionFound',
    ] as const) {
      writeFileSync(reportPath, JSON.stringify({ ...validVerify, [field]: false }))
      expect(readInstallStoreProbeReport({ reportPath, expectedNonce: 'n2', expectedMode: 'verify', workDir }), field).toMatchObject({
        ok: false,
        reason: 'verify-mismatch',
      })
    }
    writeFileSync(reportPath, JSON.stringify(validVerify))
    expect(readInstallStoreProbeReport({ reportPath, expectedNonce: 'n2', expectedMode: 'verify', workDir })).toEqual({
      ok: true,
      reason: 'ok',
      participantFound: true,
      scopeFound: true,
      grantFound: true,
      bindingEpochMatched: true,
      messageFound: true,
      messageEpochMatched: true,
      messageTextMatched: true,
      sessionFound: true,
      sessionOwnershipManaged: true,
      volatileNotResurrected: true,
      staleReplayRefused: true,
      taskFound: true,
      decisionFound: true,
    })
  })

  it('generated store-probe apply() rejects mutated message.fromBindingEpoch, appended content, accepted stale replay, and missing/mutated task or decision', async () => {
    const workDir = makeTempDir('install-store-overlay-exec-')
    const dshHome = join(workDir, 'dsh-home')
    mkdirSync(dshHome, { recursive: true })
    const overlay = writeInstallStoreProbeOverlay({ workDir, dshHome })
    const mod = (await import(pathToFileURL(overlay.probeModulePath).href)) as {
      apply: (ctx: unknown) => Promise<void> | undefined
    }

    const runOverlay = async (
      name: string,
      opts: {
        fromBindingEpoch?: number
        content?: readonly Record<string, unknown>[]
        replayOk?: boolean
        taskTitle?: string
        taskMode?: string
        taskSummary?: string
        taskRequiresReviewer?: boolean
        decisionDigest?: string
        decisionExpiresAt?: string
        decisionRoute?: readonly Record<string, unknown>[]
      } = {},
    ) => {
      const reportPath = join(workDir, `report-${name}.json`)
      const nonce = `nonce-${name}`
      const ownerClient = {
        organization: {
          query: async (q: string) => {
            if (q === 'participants') return { ok: true, value: { items: [{ id: 'p_install_lead', name: 'Install Lead' }] } }
            if (q === 'scopes') return { ok: true, value: { items: [{ id: 's_install_proj', name: 'Install Project' }] } }
            if (q === 'grants') {
              return {
                ok: true,
                value: { items: [{ principalId: 'p_install_lead', capability: 'messaging.send', scopeId: 's_install_proj', effect: 'allow' }] },
              }
            }
            if (q === 'bindings') {
              return {
                ok: true,
                value: { items: [{ participantId: 'p_install_lead', endpointRef: 'dsh:install-sess-1', epoch: 1 }] },
              }
            }
            return { ok: false, error: { code: 'INVALID' } }
          },
        },
        messaging: {
          query: async () => ({
            ok: true,
            value: {
              items: [
                {
                  message: {
                    id: 'msg-1',
                    from: 'p_install_lead',
                    fromBindingEpoch: opts.fromBindingEpoch ?? 1,
                    content: opts.content ?? [{ kind: 'text', text: 'install-01 durable across upgrade' }],
                  },
                },
              ],
            },
          }),
        },
        session: {
          query: async (q: string) => {
            if (q === 'capabilities') return { ok: true, value: {} }
            if (q === 'get') return { ok: true, value: { ref: { id: 'sess-1' }, ownership: 'managed', pendingRequests: [] } }
            return { ok: false, error: { code: 'INVALID' } }
          },
          command: async (cmd: string) => {
            if (cmd === 'resolveRequest') {
              return opts.replayOk
                ? { ok: true, value: { state: 'completed' } }
                : { ok: false, error: { code: 'EXPIRED', message: 'stale' } }
            }
            return { ok: false, error: { code: 'INVALID' } }
          },
        },
        coordination: {
          query: async (q: string) => {
            if (q === 'getTask') {
              return {
                ok: true,
                value: {
                  id: 'task-1',
                  scopeId: 's_install_proj',
                  title: opts.taskTitle ?? 'INSTALL-01 Seeded Task',
                  goal: 'Survive upgrade and rollback',
                  mode: opts.taskMode ?? 'exclusive',
                  completionCriteria: {
                    summary: opts.taskSummary ?? 'Done',
                    requiresReviewer: opts.taskRequiresReviewer ?? false,
                  },
                },
              }
            }
            if (q === 'getDecision') {
              return {
                ok: true,
                value: {
                  id: 'dec-1',
                  scopeId: 's_install_proj',
                  nativeRequestId: 'nr-1',
                  actionDigest: opts.decisionDigest ?? 'sha256:abc',
                  sessionGeneration: 1,
                  target: { id: 'sess-1' },
                  expiresAt: opts.decisionExpiresAt ?? '2099-01-01T00:00:00.000Z',
                  route: opts.decisionRoute ?? [{ stageIndex: 0, approverId: 'owner', kind: 'human' }],
                },
              }
            }
            return { ok: false, error: { code: 'INVALID' } }
          },
        },
      }
      const fakeCtx = {
        conductableAccessV1: {
          getOwnerSecret: () => 'sec',
          register: () => () => {},
          authenticate: async () => ({ ok: true, value: ownerClient }),
        },
      }
      const prev = {
        out: process.env.CONDUCTABLE_INSTALL_STORE_PROBE_OUT,
        nonce: process.env.CONDUCTABLE_INSTALL_STORE_PROBE_NONCE,
        mode: process.env.CONDUCTABLE_INSTALL_STORE_PROBE_MODE,
        exp: process.env.CONDUCTABLE_INSTALL_STORE_PROBE_EXPECTED,
      }
      try {
        process.env.CONDUCTABLE_INSTALL_STORE_PROBE_OUT = reportPath
        process.env.CONDUCTABLE_INSTALL_STORE_PROBE_NONCE = nonce
        process.env.CONDUCTABLE_INSTALL_STORE_PROBE_MODE = 'verify'
        process.env.CONDUCTABLE_INSTALL_STORE_PROBE_EXPECTED = JSON.stringify({
          bindingEpoch: 1,
          messageId: 'msg-1',
          sessionId: 'sess-1',
          taskId: 'task-1',
          decisionId: 'dec-1',
          volatileApproval: { nativeRequestId: 'nr-1', actionDigest: 'sha256:abc', generation: 1 },
        })
        await mod.apply(fakeCtx)
      } finally {
        if (prev.out === undefined) delete process.env.CONDUCTABLE_INSTALL_STORE_PROBE_OUT
        else process.env.CONDUCTABLE_INSTALL_STORE_PROBE_OUT = prev.out
        if (prev.nonce === undefined) delete process.env.CONDUCTABLE_INSTALL_STORE_PROBE_NONCE
        else process.env.CONDUCTABLE_INSTALL_STORE_PROBE_NONCE = prev.nonce
        if (prev.mode === undefined) delete process.env.CONDUCTABLE_INSTALL_STORE_PROBE_MODE
        else process.env.CONDUCTABLE_INSTALL_STORE_PROBE_MODE = prev.mode
        if (prev.exp === undefined) delete process.env.CONDUCTABLE_INSTALL_STORE_PROBE_EXPECTED
        else process.env.CONDUCTABLE_INSTALL_STORE_PROBE_EXPECTED = prev.exp
      }
      return readInstallStoreProbeReport({ reportPath, expectedNonce: nonce, expectedMode: 'verify', workDir })
    }

    expect((await runOverlay('exact')).ok).toBe(true)

    const badEpoch = await runOverlay('bad-epoch', { fromBindingEpoch: 2 })
    expect(badEpoch.ok).toBe(false)
    expect(badEpoch.messageEpochMatched).toBe(false)

    const appendedContent = await runOverlay('appended-content', {
      content: [
        { kind: 'text', text: 'install-01 durable across upgrade' },
        { kind: 'text', text: 'extra-tampered-part' },
      ],
    })
    expect(appendedContent.ok).toBe(false)
    expect(appendedContent.messageTextMatched).toBe(false)

    const acceptedReplay = await runOverlay('accepted-replay', { replayOk: true })
    expect(acceptedReplay.ok).toBe(false)
    expect(acceptedReplay.staleReplayRefused).toBe(false)

    const badTask = await runOverlay('bad-task', { taskTitle: 'Corrupted Task' })
    expect(badTask.ok).toBe(false)
    expect(badTask.taskFound).toBe(false)

    const badTaskMode = await runOverlay('bad-task-mode', { taskMode: 'collaborative' })
    expect(badTaskMode.ok).toBe(false)
    expect(badTaskMode.taskFound).toBe(false)

    const badTaskSummary = await runOverlay('bad-task-summary', { taskSummary: 'Changed' })
    expect(badTaskSummary.ok).toBe(false)
    expect(badTaskSummary.taskFound).toBe(false)

    const badTaskReviewer = await runOverlay('bad-task-reviewer', { taskRequiresReviewer: true })
    expect(badTaskReviewer.ok).toBe(false)
    expect(badTaskReviewer.taskFound).toBe(false)

    const badDecision = await runOverlay('bad-decision', { decisionDigest: 'sha256:tampered' })
    expect(badDecision.ok).toBe(false)
    expect(badDecision.decisionFound).toBe(false)

    const badDecisionRoute = await runOverlay('bad-decision-route', { decisionRoute: [] })
    expect(badDecisionRoute.ok).toBe(false)
    expect(badDecisionRoute.decisionFound).toBe(false)

    const badDecisionExpiry = await runOverlay('bad-decision-expiry', { decisionExpiresAt: '2028-01-01T00:00:00.000Z' })
    expect(badDecisionExpiry.ok).toBe(false)
    expect(badDecisionExpiry.decisionFound).toBe(false)
  })

  it('prepares v3 messaging DB, verifies complete v3->v4 schema + v3 backup payload/tables, and rejects incomplete migration, corrupted backup, or duplicate backup on reopen', () => {
    const workDir = makeTempDir('install-msg-mig-')
    const dbDir = join(workDir, 'conductable-messaging')
    mkdirSync(dbDir, { recursive: true })
    const dbPath = join(dbDir, 'messaging.sqlite')

    // Create a realistic v4-shaped messaging DB with all 7 application tables and seeded message row
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE messages (id TEXT PRIMARY KEY, from_id TEXT NOT NULL, from_binding_epoch INTEGER NOT NULL, content_json TEXT NOT NULL);
      CREATE TABLE deliveries (id TEXT PRIMARY KEY, wake_requested INTEGER NOT NULL DEFAULT 0, wake_batch_id TEXT);
      CREATE TABLE delivery_endpoints_sent (delivery_id TEXT NOT NULL, endpoint_ref TEXT NOT NULL);
      CREATE TABLE outbox (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE idempotency_keys (key TEXT PRIMARY KEY, payload_hash TEXT NOT NULL);
      CREATE TABLE wakeup_events (id TEXT PRIMARY KEY, batch_id TEXT);
      CREATE TABLE inbox_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, delivery_id TEXT NOT NULL);
      CREATE UNIQUE INDEX idx_wakeup_batch_id ON wakeup_events(batch_id) WHERE batch_id IS NOT NULL;
      INSERT INTO messages (id, from_id, from_binding_epoch, content_json)
        VALUES ('m-seed-1', 'p_install_lead', 1, '[{"kind":"text","text":"install-01 durable across upgrade"}]');
      PRAGMA user_version = 4;
    `)
    db.close()

    const prep = prepareMessagingV3ForMigration({ messagingDbPath: dbPath, workDir })
    expect(prep.fromVersion).toBe(3)

    // Negative control 1: unmigrated v3 DB rejected
    expect(
      verifyMessagingMigrationAndBackup({
        messagingDbPath: dbPath,
        existingBackups: prep.existingBackups,
        expectedMessageId: 'm-seed-1',
        expectedBindingEpoch: 1,
        workDir,
      }),
    ).toMatchObject({ ok: false, reason: 'not-migrated-to-v4' })

    // Create a faithful copy of the prepared v3 DB as the pre-migration backup
    const bakName = 'messaging.sqlite.v3-test.bak'
    const bakPath = join(dbDir, bakName)
    cpSync(dbPath, bakPath)

    // Negative control 2: incomplete v4 migration (deliveries columns only, missing wakeup_events.batch_id + idx_wakeup_batch_id) rejected
    const partialDb = new DatabaseSync(dbPath)
    partialDb.exec('ALTER TABLE deliveries ADD COLUMN wake_requested INTEGER NOT NULL DEFAULT 0; ALTER TABLE deliveries ADD COLUMN wake_batch_id TEXT; PRAGMA user_version = 4;')
    partialDb.close()
    expect(
      verifyMessagingMigrationAndBackup({
        messagingDbPath: dbPath,
        existingBackups: prep.existingBackups,
        expectedMessageId: 'm-seed-1',
        expectedBindingEpoch: 1,
        workDir,
      }),
    ).toMatchObject({ ok: false, reason: 'not-migrated-to-v4' })

    // Complete v4 migration (add wakeup_events.batch_id + unique partial idx_wakeup_batch_id)
    const fullMigDb = new DatabaseSync(dbPath)
    fullMigDb.exec('ALTER TABLE wakeup_events ADD COLUMN batch_id TEXT; CREATE UNIQUE INDEX idx_wakeup_batch_id ON wakeup_events(batch_id) WHERE batch_id IS NOT NULL;')
    fullMigDb.close()

    // Negative control 3: corrupted message content in backup (same ID) rejected
    const corruptBakDb = new DatabaseSync(bakPath)
    corruptBakDb.exec("UPDATE messages SET content_json = '[{\"kind\":\"text\",\"text\":\"corrupted\"}]' WHERE id = 'm-seed-1';")
    corruptBakDb.close()
    expect(
      verifyMessagingMigrationAndBackup({
        messagingDbPath: dbPath,
        existingBackups: prep.existingBackups,
        expectedMessageId: 'm-seed-1',
        expectedBindingEpoch: 1,
        workDir,
      }),
    ).toMatchObject({ ok: false, reason: 'invalid-backup', backupContainsSeededMessage: false })

    // Negative control 4: backup missing one of the 7 v3 tables (DROP TABLE outbox) rejected
    const droppedTableBak = new DatabaseSync(bakPath)
    droppedTableBak.exec('DROP TABLE outbox;')
    droppedTableBak.close()
    expect(
      verifyMessagingMigrationAndBackup({
        messagingDbPath: dbPath,
        existingBackups: prep.existingBackups,
        expectedMessageId: 'm-seed-1',
        expectedBindingEpoch: 1,
        workDir,
      }),
    ).toMatchObject({ ok: false, reason: 'invalid-backup', backupHasV3Tables: false })

    // Restore faithful v3 backup with all 7 tables and payload, then verify positive PASS
    const restoreOutboxDb = new DatabaseSync(bakPath)
    restoreOutboxDb.exec('CREATE TABLE outbox (id TEXT PRIMARY KEY, payload TEXT NOT NULL);')
    restoreOutboxDb.exec("UPDATE messages SET content_json = '[{\"kind\":\"text\",\"text\":\"install-01 durable across upgrade\"}]' WHERE id = 'm-seed-1';")
    restoreOutboxDb.close()
    const verified = verifyMessagingMigrationAndBackup({
      messagingDbPath: dbPath,
      existingBackups: prep.existingBackups,
      expectedMessageId: 'm-seed-1',
      expectedBindingEpoch: 1,
      workDir,
    })
    expect(verified).toMatchObject({
      ok: true,
      liveSchemaVersion: 4,
      backupFile: bakName,
      backupSchemaVersion: 3,
      backupIntegrityOk: true,
      backupHasV3Tables: true,
      backupContainsSeededMessage: true,
    })
    expect(verified.backupSha256).toMatch(/^[0-9a-f]{64}$/)

    // Idempotent reopen on migrated v4 DB: passes with original backup intact & no new backups
    expect(
      verifyMessagingMigrationIdempotentReopen({
        messagingDbPath: dbPath,
        knownBackups: verified.allBackups!,
        expectedBackupFile: verified.backupFile!,
        expectedBackupSha256: verified.backupSha256!,
        workDir,
      }),
    ).toMatchObject({ ok: true, liveSchemaVersion: 4, extraBackups: [] })

    // Negative control: duplicate v3 backup created on reopen rejected
    const dupBakPath = join(dbDir, 'messaging.sqlite.v3-dup.bak')
    writeFileSync(dupBakPath, 'dup')
    expect(
      verifyMessagingMigrationIdempotentReopen({
        messagingDbPath: dbPath,
        knownBackups: verified.allBackups!,
        expectedBackupFile: verified.backupFile!,
        expectedBackupSha256: verified.backupSha256!,
        workDir,
      }),
    ).toMatchObject({ ok: false, reason: 'duplicate-backup-created' })
    rmSync(dupBakPath, { force: true })

    // Negative control: same-name backup replacement (altered SHA-256) rejected
    const origBakBytes = readFileSync(bakPath)
    writeFileSync(bakPath, 'tampered-replacement')
    expect(
      verifyMessagingMigrationIdempotentReopen({
        messagingDbPath: dbPath,
        knownBackups: verified.allBackups!,
        expectedBackupFile: verified.backupFile!,
        expectedBackupSha256: verified.backupSha256!,
        workDir,
      }),
    ).toMatchObject({ ok: false, reason: 'backup-altered' })

    // Negative control: deleted backup rejected
    rmSync(bakPath, { force: true })
    expect(
      verifyMessagingMigrationIdempotentReopen({
        messagingDbPath: dbPath,
        knownBackups: verified.allBackups!,
        expectedBackupFile: verified.backupFile!,
        expectedBackupSha256: verified.backupSha256!,
        workDir,
      }),
    ).toMatchObject({ ok: false, reason: 'backup-missing' })
    writeFileSync(bakPath, origBakBytes)
  })

  it('checkpoints committed WAL-only SQLite rows before snapshot so restore never silently drops WAL data', () => {
    const workDir = makeTempDir('install-datadir-wal-snap-')
    const profileDir = join(workDir, 'dsh-home', 'profiles', 'desktop')
    const dataDir = join(workDir, 'dsh-home', 'data', 'profiles', 'desktop')
    const snapshotDir = join(workDir, 'snap')
    mkdirSync(join(dataDir, 'conductable-org'), { recursive: true })
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'cordis.patch.yml'), '# base\n', 'utf8')

    // Create a WAL-mode SQLite DB with auto-checkpoint disabled, checkpoint TRUNCATE after schema,
    // then insert a committed row that lives ONLY in the -wal file (reproducing SIGKILL/quiescent WAL).
    const orgDbPath = join(dataDir, 'conductable-org', 'org.sqlite')
    const db = new DatabaseSync(orgDbPath)
    db.exec('PRAGMA journal_mode = WAL;')
    db.exec('PRAGMA wal_autocheckpoint = 0;')
    db.exec('CREATE TABLE items (id TEXT PRIMARY KEY, val TEXT NOT NULL);')
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    db.prepare('INSERT INTO items (id, val) VALUES (?, ?)').run('wal-1', 'committed-in-wal-only')
    db.close()

    const snap = snapshotProfileState({ profileDir, dataDir, snapshotDir, workDir })
    expect(snap.dataFiles).toHaveLength(1)
    expect(snap.dataFiles[0]?.path).toBe(join('conductable-org', 'org.sqlite'))

    // Mutate DB after snapshot and drop stale WAL/SHM sidecars
    const dbMut = new DatabaseSync(orgDbPath)
    dbMut.exec('DELETE FROM items;')
    dbMut.close()
    writeFileSync(`${orgDbPath}-wal`, 'stale-wal', 'utf8')
    writeFileSync(`${orgDbPath}-shm`, 'stale-shm', 'utf8')

    restoreProfileSnapshot({ profileDir, dataDir, snapshotDir, workDir })
    expect(existsSync(`${orgDbPath}-wal`)).toBe(false)
    expect(existsSync(`${orgDbPath}-shm`)).toBe(false)
    const dbVerify = new DatabaseSync(orgDbPath, { readOnly: true })
    try {
      const row = dbVerify.prepare('SELECT val FROM items WHERE id = ?').get('wal-1') as { val?: string } | undefined
      expect(row?.val).toBe('committed-in-wal-only')
    } finally {
      dbVerify.close()
    }
  })
})
