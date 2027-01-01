/**
 * Behaviour tests for ADR-0014 (`INSTALL-01`) packaged-Desktop isolation, app signature/version
 * verification, Desktop launch spec, and profile snapshot/rollback survival helpers.
 * All host binary invocations are injected so these tests run deterministically without launching Electron.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  PINNED_DSH_TEAM_ID,
  PINNED_DSH_VERSION,
  assertIsolatedDesktopPaths,
  buildDesktopLaunchSpec,
  parseDevToolsReadyLine,
  restoreProfileSnapshot,
  seedUserProfileData,
  snapshotProfileState,
  verifyEffectiveIsolation,
  verifyPackagedDesktopApp,
  verifyUserProfileData,
} from './install-gate.mjs'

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
})
