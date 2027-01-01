/**
 * INSTALL-01 (R08, ADR-0014): Clean-profile pack -> install -> upgrade -> rollback -> uninstall/reinstall
 * gate on the unmodified packaged DeepSeek Harness Desktop in an isolated `DSH_HOME` + disposable
 * Electron `--user-data-dir` under `artifacts/tmp/`.
 *
 * Never reads or copies `~/.dsh`, `~/.codex`, `~/.claude`, or the owner's Desktop `userData`.
 * Frozen packed tarballs from `pack:all` are served over a disposable loopback npm registry so
 * inter-package dependencies resolve strictly from packed artifacts, never workspace links.
 */
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { writeEvidence } from './lib/evidence.mjs'
import {
  buildDesktopLaunchSpec,
  captureDirFreshness,
  hasFreshActivity,
  parseDevToolsReadyLine,
  restoreProfileSnapshot,
  sanitizeDiagnostic,
  seedUserProfileData,
  snapshotProfileState,
  verifyEffectiveIsolation,
  verifyInstalledPluginIds,
  verifyPackagedDesktopApp,
  verifyUserProfileData,
} from './lib/install-gate.mjs'

const execFileAsync = promisify(execFile)
const REPO_ROOT = resolve(import.meta.dirname, '..')
const DEFAULT_DSH_APP = '/Applications/DeepSeek Harness.app'
const PROFILE = 'desktop'
const BASE_VERSION = '0.0.0'
const UPGRADE_VERSION = '0.0.1'
const SEED_KEY = 'install-01-seed'
const SEED_BASE_VALUE = 'base-v0.0.0-user-state'
const SEED_MUTATED_VALUE = 'mutated-post-upgrade-state'
const USER_PATCH_MARKER = '# conductable-install-01-user-override'
const BUNDLE_PLUGIN_IDS = [
  'conductable-session',
  'conductable-provider-dsh',
  'conductable-organization',
  'conductable-messaging',
]
const EXAMPLE_PLUGIN_ID = 'conductable-example-provider'
const SAFE_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'LANG', 'LC_ALL', 'TMPDIR', 'TZ', 'COREPACK_HOME', 'XDG_CACHE_HOME']

function buildIsolatedEnv(dshHome, npmrcPath) {
  const env = {}
  for (const key of SAFE_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  env.DSH_HOME = dshHome
  env.DSH_TELEMETRY_DISABLED = '1'
  env.NPM_CONFIG_USERCONFIG = npmrcPath
  return env
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function verifyPackManifest(packagesDir) {
  const manifest = JSON.parse(readFileSync(join(packagesDir, 'manifest.json'), 'utf8'))
  const sums = readFileSync(join(packagesDir, 'SHA256SUMS'), 'utf8').trim().split('\n')
  const sumMap = new Map(sums.map((line) => {
    const [hash, file] = line.trim().split(/\s+/)
    return [file, hash]
  }))
  for (const entry of manifest.packages) {
    const actual = sha256File(join(packagesDir, entry.file))
    if (actual !== entry.sha256 || actual !== sumMap.get(entry.file)) {
      throw new Error(`SHA-256 mismatch for packed tarball ${entry.file}`)
    }
  }
  return manifest
}

function rewriteTarballVersion(srcTarball, destTarball, fromVersion, toVersion, scratchDir) {
  const extractDir = mkdtempSync(join(scratchDir, 'retag-'))
  execFileSync('tar', ['-xzf', srcTarball, '-C', extractDir])
  const pkgPath = join(extractDir, 'package', 'package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  pkg.version = toVersion
  if (pkg.dependencies) {
    for (const [dep, range] of Object.entries(pkg.dependencies)) {
      if (dep.startsWith('@conductable/') && typeof range === 'string' && range.includes(fromVersion)) {
        pkg.dependencies[dep] = range.replace(fromVersion, toVersion)
      }
    }
  }
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
  execFileSync('tar', ['-czf', destTarball, '-C', extractDir, 'package'])
  rmSync(extractDir, { recursive: true, force: true })
  return pkg
}

function readTarballPackageJson(tarballPath, scratchDir) {
  const out = execFileSync('tar', ['-xOzf', tarballPath, 'package/package.json'], { encoding: 'utf8', cwd: scratchDir })
  return JSON.parse(out)
}

async function startStagingRegistry(packagesDir, manifest, scratchDir) {
  const tarballs = new Map()
  const packuments = new Map()
  const upgradeDir = join(scratchDir, 'upgrade-tarballs')
  mkdirSync(upgradeDir, { recursive: true })

  const registerVersion = (pkgJson, tarballPath, filename) => {
    const buf = readFileSync(tarballPath)
    const shasum = createHash('sha1').update(buf).digest('hex')
    const integrity = `sha512-${createHash('sha512').update(buf).digest('base64')}`
    tarballs.set(filename, buf)
    let doc = packuments.get(pkgJson.name)
    if (!doc) {
      doc = { name: pkgJson.name, 'dist-tags': {}, versions: {} }
      packuments.set(pkgJson.name, doc)
    }
    doc['dist-tags'].latest = pkgJson.version
    doc.versions[pkgJson.version] = { ...pkgJson, _tarballFile: filename, _shasum: shasum, _integrity: integrity }
  }

  for (const entry of manifest.packages) {
    const basePath = join(packagesDir, entry.file)
    const basePkg = readTarballPackageJson(basePath, scratchDir)
    registerVersion(basePkg, basePath, entry.file)

    const upgFile = entry.file.replace(`-${BASE_VERSION}.tgz`, `-${UPGRADE_VERSION}.tgz`)
    const upgPath = join(upgradeDir, upgFile)
    const upgPkg = rewriteTarballVersion(basePath, upgPath, BASE_VERSION, UPGRADE_VERSION, scratchDir)
    registerVersion(upgPkg, upgPath, upgFile)
  }

  const server = createServer((req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0]
    if (urlPath.startsWith('/tarballs/')) {
      const file = decodeURIComponent(urlPath.slice('/tarballs/'.length))
      const buf = tarballs.get(file)
      if (!buf) { res.writeHead(404); res.end('not found'); return }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': buf.length })
      res.end(buf)
      return
    }
    const pkgName = decodeURIComponent(urlPath.replace(/^\/+/, ''))
    const doc = packuments.get(pkgName)
    if (!doc) { res.writeHead(404); res.end(JSON.stringify({ error: 'not_found' })); return }
    const addr = server.address()
    const baseUrl = `http://127.0.0.1:${addr.port}`
    const versions = {}
    for (const [ver, meta] of Object.entries(doc.versions)) {
      const { _tarballFile, _shasum, _integrity, ...clean } = meta
      versions[ver] = {
        ...clean,
        dist: {
          shasum: _shasum,
          integrity: _integrity,
          tarball: `${baseUrl}/tarballs/${encodeURIComponent(_tarballFile)}`,
        },
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ name: doc.name, 'dist-tags': doc['dist-tags'], versions }))
  })

  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise))
  const port = server.address().port
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolvePromise) => server.close(resolvePromise)),
  }
}

async function runDsh(dshCli, env, args, timeoutMs = 120_000) {
  const { stdout, stderr } = await execFileAsync(dshCli, args, {
    env,
    timeout: timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
    encoding: 'utf8',
  })
  return { stdout, stderr }
}

function stopProcessGroup(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolvePromise) => {
    child.once('exit', () => resolvePromise())
    try { process.kill(-child.pid, 'SIGTERM') } catch { child.kill('SIGTERM') }
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
      }
    }, 5_000).unref()
  })
}

async function waitForFile(filePath, timeoutMs, child) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Packaged Desktop exited while initializing profile (code=${child.exitCode}, signal=${child.signalCode})`)
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error('Timed out waiting for packaged Desktop to initialize desktop profile')
}

async function bootDesktopAndVerify({ executable, workDir, dshHome, userDataDir, profileDir, env, waitForProfileInit }) {
  const startedAt = Date.now()
  verifyEffectiveIsolation({ workDir, dshHome, userDataDir, profileDir, env })
  const logsDir = join(dshHome, 'logs')
  const beforeLogs = new Set(existsSync(logsDir) ? readdirSync(logsDir) : [])
  const beforeUserData = captureDirFreshness(userDataDir)
  const beforeDshHome = captureDirFreshness(dshHome)

  const spec = buildDesktopLaunchSpec({ executable, userDataDir, dshHome, env })
  const child = spawn(spec.command, spec.args, {
    cwd: workDir,
    env: spec.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  })

  const pendingWarnings = []
  let stderrTail = ''
  const lines = createInterface({ input: child.stderr })
  try {
    const devToolsUrl = await new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        rejectPromise(new Error(`Timed out waiting for packaged Desktop DevTools ready`))
      }, 45_000)
      lines.on('line', (line) => {
        stderrTail = `${stderrTail}\n${line}`.slice(-2000)
        if (line.includes('pending (waiting for service:')) pendingWarnings.push(line.trim())
        const ws = parseDevToolsReadyLine(line)
        if (ws) { clearTimeout(timer); resolvePromise(ws) }
      })
      child.once('error', (err) => { clearTimeout(timer); rejectPromise(err) })
      child.once('exit', (code, signal) => {
        clearTimeout(timer)
        rejectPromise(new Error(`Packaged Desktop exited before ready (code=${code}, signal=${signal})`))
      })
    })
    if (waitForProfileInit) {
      await waitForFile(join(profileDir, 'package.json'), 30_000, child)
    }
    const activityDeadline = Date.now() + 20_000
    let freshUserData = false
    let freshDshHome = false
    while (Date.now() < activityDeadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`Packaged Desktop exited shortly after ready (code=${child.exitCode}, signal=${child.signalCode})`)
      }
      freshUserData = hasFreshActivity(userDataDir, beforeUserData)
      freshDshHome = existsSync(join(profileDir, 'lock')) || hasFreshActivity(dshHome, beforeDshHome)
      if (freshUserData && freshDshHome) break
      await new Promise((r) => setTimeout(r, 250))
    }
    if (pendingWarnings.length > 0) {
      throw new Error(`Unresolved Cordis service warnings during Desktop boot: ${pendingWarnings.length}`)
    }
    if (!freshUserData || !freshDshHome) {
      throw new Error(`Packaged Desktop boot lacked fresh per-boot activity (freshUserData=${freshUserData}, freshDshHome=${freshDshHome})`)
    }
    const afterLogs = existsSync(logsDir)
      ? readdirSync(logsDir).filter((f) => f.startsWith('startup-') && !beforeLogs.has(f))
      : []
    if (afterLogs.length > 0) throw new Error(`Fatal startup logs emitted: ${afterLogs.join(', ')}`)
    return { devToolsReady: Boolean(devToolsUrl), freshUserData, freshDshHome, durationMs: Date.now() - startedAt }
  } finally {
    lines.close()
    await stopProcessGroup(child)
  }
}

function readInstalledVersion(dshHome, profile, pkgName) {
  const pkgPath = join(dshHome, 'profiles', profile, 'node_modules', ...pkgName.split('/'), 'package.json')
  if (!existsSync(pkgPath)) return null
  return JSON.parse(readFileSync(pkgPath, 'utf8')).version
}

function detectPnpmVersion() {
  const ua = process.env.npm_config_user_agent ?? ''
  const match = /\bpnpm\/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(ua)
  if (match?.[1]) return match[1]
  return execFileSync('corepack', ['pnpm', '--version'], { encoding: 'utf8' }).trim()
}

function writeUserPatchMarker(profileDir, marker) {
  const patchPath = join(profileDir, 'cordis.patch.yml')
  const existing = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : ''
  writeFileSync(patchPath, `${marker}\n${existing}`, 'utf8')
}

function hasUserPatchMarker(profileDir, marker) {
  const patchPath = join(profileDir, 'cordis.patch.yml')
  return existsSync(patchPath) && readFileSync(patchPath, 'utf8').includes(marker)
}

async function main() {
  const appPath = process.env.DSH_APP ?? DEFAULT_DSH_APP
  const command = 'corepack pnpm@11.28.5 test:install'
  if (!existsSync(appPath)) {
    const { dir } = writeEvidence({
      requirement: 'R08',
      test: 'INSTALL-01',
      status: 'NOT_VERIFIED',
      mode: 'real',
      command,
      notes: 'Packaged DSH Desktop bundle not found at configured DSH_APP path.',
    })
    console.error(`[test:install] NOT_VERIFIED. Evidence: ${dir}`)
    process.exit(3)
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const tmpBase = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(tmpBase, { recursive: true })
  const workDir = mkdtempSync(join(tmpBase, `install-01-${stamp}-`))
  const dshHome = join(workDir, 'dsh-home')
  const userDataDir = join(workDir, 'user-data')
  const snapshotDir = join(workDir, 'pre-upgrade-snapshot')
  const npmrcPath = join(workDir, 'staging.npmrc')
  const profileDir = join(dshHome, 'profiles', PROFILE)
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(userDataDir, { recursive: true })

  const packagesArgIdx = process.argv.indexOf('--packages-dir')
  const packagesDir = packagesArgIdx >= 0 && process.argv[packagesArgIdx + 1]
    ? resolve(process.argv[packagesArgIdx + 1])
    : join(REPO_ROOT, 'artifacts', 'packages', `install-01-${stamp}`)

  const trace = []
  let registry = null
  const sensitivePaths = [appPath, workDir, dshHome, userDataDir, packagesDir]
  try {
    const t0 = Date.now()
    const desktopApp = verifyPackagedDesktopApp(appPath)
    trace.push({ step: 'verify-desktop-app', version: desktopApp.version, teamId: desktopApp.teamId, durationMs: Date.now() - t0 })

    const tPack = Date.now()
    if (packagesArgIdx < 0) {
      execFileSync(process.execPath, [join(REPO_ROOT, 'scripts', 'pack-all.mjs'), `install-01-${stamp}`], {
        cwd: REPO_ROOT,
        stdio: 'pipe',
      })
    }
    const packManifest = verifyPackManifest(packagesDir)
    const verifiedArtifacts = packManifest.packages.map((p) => ({ name: p.name, version: p.version, file: p.file, sha256: p.sha256 }))
    trace.push({ step: 'pack', packageCount: verifiedArtifacts.length, sha256Verified: true, durationMs: Date.now() - tPack })

    registry = await startStagingRegistry(packagesDir, packManifest, workDir)
    writeFileSync(npmrcPath, `@conductable:registry=${registry.url}\n`, 'utf8')
    const env = buildIsolatedEnv(dshHome, npmrcPath)
    verifyEffectiveIsolation({ workDir, dshHome, userDataDir, profileDir, env })

    const dshVersion = (await runDsh(desktopApp.dshCli, env, ['--version'])).stdout.trim()
    const pnpmVersion = detectPnpmVersion()

    // 0. First-launch packaged Desktop once to initialize the clean `desktop` profile
    const initBoot = await bootDesktopAndVerify({
      executable: desktopApp.executable,
      workDir,
      dshHome,
      userDataDir,
      profileDir,
      env,
      waitForProfileInit: true,
    })
    trace.push({ step: 'init-desktop-profile', ...initBoot })

    // 1. Clean install of @conductable/bundle@0.0.0 + independent @conductable/example-provider@0.0.0
    const tInstall = Date.now()
    await runDsh(desktopApp.dshCli, env, ['plugin', '--profile', PROFILE, 'add', `@conductable/bundle@${BASE_VERSION}`])
    await runDsh(desktopApp.dshCli, env, ['plugin', '--profile', PROFILE, 'add', `@conductable/example-provider@${BASE_VERSION}`])
    const basePlugins = verifyInstalledPluginIds(profileDir, [...BUNDLE_PLUGIN_IDS, EXAMPLE_PLUGIN_ID])
    if (!basePlugins.ok) throw new Error(`Missing plugin IDs after base install: ${basePlugins.missing.join(', ')}`)
    const baseBundleVer = readInstalledVersion(dshHome, PROFILE, '@conductable/bundle')
    const baseExVer = readInstalledVersion(dshHome, PROFILE, '@conductable/example-provider')
    if (baseBundleVer !== BASE_VERSION || baseExVer !== BASE_VERSION) {
      throw new Error(`Base install version mismatch: bundle=${baseBundleVer}, example=${baseExVer}`)
    }
    const bootBase = await bootDesktopAndVerify({ executable: desktopApp.executable, workDir, dshHome, userDataDir, profileDir, env })
    seedUserProfileData({ profileDir, workDir, markerKey: SEED_KEY, markerValue: SEED_BASE_VALUE })
    writeUserPatchMarker(profileDir, USER_PATCH_MARKER)
    const snap = snapshotProfileState({ profileDir, snapshotDir, workDir })
    trace.push({ step: 'install-and-seed', bundleVersion: baseBundleVer, exampleVersion: baseExVer, ...bootBase, snapshottedFiles: snap.files.length, durationMs: Date.now() - tInstall })

    // 2. Upgrade @conductable/bundle 0.0.0 -> 0.0.1 while holding @conductable/example-provider@0.0.0 frozen
    const tUpgrade = Date.now()
    verifyEffectiveIsolation({ workDir, dshHome, userDataDir, profileDir, env })
    await runDsh(desktopApp.dshCli, env, ['plugin', '--profile', PROFILE, 'add', `@conductable/bundle@${UPGRADE_VERSION}`])
    const upgBundleVer = readInstalledVersion(dshHome, PROFILE, '@conductable/bundle')
    const frozenExVer = readInstalledVersion(dshHome, PROFILE, '@conductable/example-provider')
    if (upgBundleVer !== UPGRADE_VERSION || frozenExVer !== BASE_VERSION) {
      throw new Error(`Upgrade version mismatch: bundle=${upgBundleVer}, frozenExample=${frozenExVer}`)
    }
    const upgPlugins = verifyInstalledPluginIds(profileDir, [...BUNDLE_PLUGIN_IDS, EXAMPLE_PLUGIN_ID])
    if (!upgPlugins.ok) throw new Error(`Missing plugin IDs after upgrade: ${upgPlugins.missing.join(', ')}`)
    const bootUpg = await bootDesktopAndVerify({ executable: desktopApp.executable, workDir, dshHome, userDataDir, profileDir, env })
    const upgData = verifyUserProfileData({ profileDir, markerKey: SEED_KEY, markerValue: SEED_BASE_VALUE })
    const upgPatchPreserved = hasUserPatchMarker(profileDir, USER_PATCH_MARKER)
    if (!upgData.ok || !upgPatchPreserved) {
      throw new Error(`Seeded user data/patch did not survive upgrade (data=${upgData.ok}, patch=${upgPatchPreserved})`)
    }
    trace.push({ step: 'upgrade-with-frozen-example', bundleVersion: upgBundleVer, frozenExampleVersion: frozenExVer, ...bootUpg, userDataSurvived: upgData.ok, userPatchPreserved: upgPatchPreserved, durationMs: Date.now() - tUpgrade })

    // 3. Simulate post-upgrade mutation, then rollback @conductable/bundle 0.0.1 -> 0.0.0 + snapshot restore
    const tRollback = Date.now()
    verifyEffectiveIsolation({ workDir, dshHome, userDataDir, profileDir, env })
    seedUserProfileData({ profileDir, workDir, markerKey: SEED_KEY, markerValue: SEED_MUTATED_VALUE })
    writeFileSync(join(profileDir, 'cordis.patch.yml'), '# mutated-post-upgrade\n', 'utf8')
    await runDsh(desktopApp.dshCli, env, ['plugin', '--profile', PROFILE, 'add', `@conductable/bundle@${BASE_VERSION}`])
    restoreProfileSnapshot({ profileDir, snapshotDir, workDir })
    const rbBundleVer = readInstalledVersion(dshHome, PROFILE, '@conductable/bundle')
    if (rbBundleVer !== BASE_VERSION) throw new Error(`Rollback version mismatch: bundle=${rbBundleVer}`)
    const bootRb = await bootDesktopAndVerify({ executable: desktopApp.executable, workDir, dshHome, userDataDir, profileDir, env })
    const rbData = verifyUserProfileData({ profileDir, markerKey: SEED_KEY, markerValue: SEED_BASE_VALUE })
    const rbPatchRestored = hasUserPatchMarker(profileDir, USER_PATCH_MARKER)
    if (!rbData.ok || !rbPatchRestored) {
      throw new Error(`Rollback did not restore pre-upgrade state (data=${rbData.ok}, patch=${rbPatchRestored})`)
    }
    trace.push({ step: 'rollback', bundleVersion: rbBundleVer, ...bootRb, userDataRestored: rbData.ok, userPatchRestored: rbPatchRestored, durationMs: Date.now() - tRollback })

    // 4. Uninstall and reinstall independent example plugin, re-verifying plugin IDs & user data after reinstall
    const tUninstall = Date.now()
    verifyEffectiveIsolation({ workDir, dshHome, userDataDir, profileDir, env })
    await runDsh(desktopApp.dshCli, env, ['plugin', '--profile', PROFILE, 'remove', '@conductable/example-provider'])
    const removedCheck = verifyInstalledPluginIds(profileDir, [EXAMPLE_PLUGIN_ID])
    if (removedCheck.ok) throw new Error('conductable-example-provider still present after remove')
    const bundleStillPresent = verifyInstalledPluginIds(profileDir, BUNDLE_PLUGIN_IDS)
    if (!bundleStillPresent.ok) throw new Error(`Bundle plugin IDs missing after example remove: ${bundleStillPresent.missing.join(', ')}`)
    const afterRemoveData = verifyUserProfileData({ profileDir, markerKey: SEED_KEY, markerValue: SEED_BASE_VALUE })
    if (!afterRemoveData.ok) throw new Error('Uninstalling example plugin disturbed seeded user data')

    await runDsh(desktopApp.dshCli, env, ['plugin', '--profile', PROFILE, 'add', `@conductable/example-provider@${BASE_VERSION}`])
    const readdedCheck = verifyInstalledPluginIds(profileDir, [...BUNDLE_PLUGIN_IDS, EXAMPLE_PLUGIN_ID])
    if (!readdedCheck.ok) throw new Error(`Plugin IDs missing after reinstall: ${readdedCheck.missing.join(', ')}`)
    const afterReinstallData = verifyUserProfileData({ profileDir, markerKey: SEED_KEY, markerValue: SEED_BASE_VALUE })
    if (!afterReinstallData.ok) throw new Error('Reinstalling example plugin disturbed seeded user data')
    trace.push({ step: 'uninstall-reinstall', exampleReinstalled: true, userDataIntactAfterRemove: afterRemoveData.ok, userDataIntactAfterReinstall: afterReinstallData.ok, durationMs: Date.now() - tUninstall })

    // Aggregate INSTALL-01 stays NOT_VERIFIED until remaining ADR-0014 slices land
    const remainingChecks = [
      'real session/organization/messaging store seeding across upgrade and rollback (ADR-0014 §3)',
      'negative engines.dsh and installable runtime ProviderRegistrationV1.apiRange refusal fixtures (ADR-0014 §2, Slice 2)',
    ]
    const { dir } = writeEvidence({
      requirement: 'R08',
      test: 'INSTALL-01',
      status: 'NOT_VERIFIED',
      mode: 'real',
      command,
      versions: { dshDesktop: desktopApp.version, dshCli: dshVersion, teamId: desktopApp.teamId, pnpm: pnpmVersion, node: process.version },
      expected: {
        desktopAppVerified: true,
        packVerified: true,
        installVersion: BASE_VERSION,
        upgradeVersion: UPGRADE_VERSION,
        frozenExampleVersion: BASE_VERSION,
        rollbackVersion: BASE_VERSION,
        userDataSurvivedUpgrade: true,
        userDataRestoredOnRollback: true,
        exampleUninstallReinstall: true,
      },
      actual: {
        slice1ChecksPassed: true,
        remainingChecks,
        isolationRoots: { dshHome: '<isolated-run>/dsh-home', userDataDir: '<isolated-run>/user-data', profile: PROFILE },
        artifacts: verifiedArtifacts,
        steps: trace,
      },
      trace,
      notes: `ADR-0014 Slice 1 checks passed on real packaged DSH Desktop; aggregate INSTALL-01 remains NOT_VERIFIED pending: ${remainingChecks.join('; ')}.`,
    })
    console.log(`[test:install] NOT_VERIFIED (Slice 1 checks passed). Evidence: ${dir}`)
    process.exitCode = 3
  } catch (err) {
    const rawMessage = err instanceof Error ? err.message : String(err)
    const safeMessage = sanitizeDiagnostic(rawMessage, sensitivePaths)
    const { dir } = writeEvidence({
      requirement: 'R08',
      test: 'INSTALL-01',
      status: 'FAIL',
      mode: 'real',
      command,
      actual: { error: safeMessage, steps: trace },
      trace,
      notes: `INSTALL-01 failed: ${safeMessage}`,
    })
    console.error(`[test:install] FAIL: ${safeMessage}\nEvidence: ${dir}`)
    process.exitCode = 1
  } finally {
    if (registry) await registry.close()
    if (process.env.KEEP_DSH_TMP !== '1') {
      rmSync(workDir, { recursive: true, force: true })
    }
  }
}

await main()
