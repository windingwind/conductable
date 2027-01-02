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
  InstallGateError,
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
} from './lib/install-gate.mjs'

import {
  NEG_APIRANGE_PKG_NAME,
  NEG_HOST_PKG_NAME,
  checkPackageHostEngine,
  createIncompatibleApiRangeTarball,
  createIncompatibleHostTarball,
  probeIncompatibleHostInstall,
  readHostApiRangeProbeReport,
} from './lib/install-neg-fixtures.mjs'
import {
  E07_FROZEN_RC_PKG_NAME,
  E07_FROZEN_RC_PLUGIN_ID,
  createFrozenRcPluginTarball,
  prepareComp01FrozenConsumer,
  readFrozenRcActivationReport,
  verifyByteForByteFiles,
} from './lib/install-e07-rc.mjs'

const execFileAsync = promisify(execFile)
const REPO_ROOT = resolve(import.meta.dirname, '..')
const DEFAULT_DSH_APP = '/Applications/DeepSeek Harness.app'
const PROFILE = 'desktop'
const BASE_VERSION = '0.0.0'
const UPGRADE_VERSION = '0.0.1'
const SEED_KEY = 'install-01-seed'
const SEED_BASE_VALUE = 'base-v0.0.0-user-state'
const SEED_MUTATED_VALUE = 'mutated-post-upgrade-state'
const SEED_CROSS_HOST_MUTATED_VALUE = 'mutated-post-cross-host-upgrade-state'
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

async function startStagingRegistry(packagesDir, manifest, scratchDir, frozenRcConsumer) {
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

  const generatedUpgradeArtifacts = []
  for (const entry of manifest.packages) {
    const basePath = join(packagesDir, entry.file)
    const basePkg = readTarballPackageJson(basePath, scratchDir)
    registerVersion(basePkg, basePath, entry.file)

    const upgFile = entry.file.replace(`-${BASE_VERSION}.tgz`, `-${UPGRADE_VERSION}.tgz`)
    const upgPath = join(upgradeDir, upgFile)
    const upgPkg = rewriteTarballVersion(basePath, upgPath, BASE_VERSION, UPGRADE_VERSION, scratchDir)
    registerVersion(upgPkg, upgPath, upgFile)
    generatedUpgradeArtifacts.push({
      name: upgPkg.name,
      version: upgPkg.version,
      file: upgFile,
      sha256: createHash('sha256').update(tarballs.get(upgFile)).digest('hex'),
      generated: true,
    })
  }

  const negDir = join(scratchDir, 'negative-fixtures')
  mkdirSync(negDir, { recursive: true })
  const negHost = createIncompatibleHostTarball(join(negDir, 'conductable-install-neg-host-0.0.0.tgz'), scratchDir)
  const negApiRange = createIncompatibleApiRangeTarball(join(negDir, 'conductable-install-neg-apirange-0.0.0.tgz'), scratchDir)
  registerVersion(negHost.pkgJson, negHost.tarballPath, negHost.filename)
  registerVersion(negApiRange.pkgJson, negApiRange.tarballPath, negApiRange.filename)
  const generatedNegativeFixtures = [
    { name: negHost.pkgJson.name, version: negHost.pkgJson.version, file: negHost.filename, sha256: negHost.sha256, generated: true },
    { name: negApiRange.pkgJson.name, version: negApiRange.pkgJson.version, file: negApiRange.filename, sha256: negApiRange.sha256, generated: true },
  ]

  const e07Dir = join(scratchDir, 'e07-frozen-rc')
  mkdirSync(e07Dir, { recursive: true })
  const frozenRcPkg = createFrozenRcPluginTarball({
    destTarball: join(e07Dir, 'conductable-e07-frozen-rc-consumer-0.0.0.tgz'),
    scratchDir,
    compiledConsumerPath: frozenRcConsumer.compiledConsumerPath,
    expectedConsumerSha256: frozenRcConsumer.consumerSha256,
    baselineId: frozenRcConsumer.baselineId,
    isRealFrozenRc: frozenRcConsumer.isRealFrozenRc,
  })
  registerVersion(frozenRcPkg.pkgJson, frozenRcPkg.tarballPath, frozenRcPkg.filename)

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
    generatedUpgradeArtifacts,
    generatedNegativeFixtures,
    frozenRcArtifact: {
      name: frozenRcPkg.pkgJson.name,
      version: frozenRcPkg.pkgJson.version,
      file: frozenRcPkg.filename,
      sha256: frozenRcPkg.sha256,
      consumerSha256: frozenRcPkg.consumerSha256,
      baselineId: frozenRcPkg.baselineId,
      isRealFrozenRc: frozenRcPkg.isRealFrozenRc,
    },
    negHostPkg: negHost.pkgJson,
    close: () => new Promise((resolvePromise) => server.close(resolvePromise)),
  }
}

async function runDsh(dshCli, env, args, timeoutMs = 120_000) {
  try {
    const { stdout, stderr } = await execFileAsync(dshCli, args, {
      env,
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
      encoding: 'utf8',
    })
    return { stdout, stderr }
  } catch (err) {
    const exitCode = typeof err?.code === 'number' ? err.code : 'unknown'
    throw new InstallGateError('dsh-cli', 'DSH_CLI_FAILED', `subcommand=${args[0] ?? 'unknown'} exit=${exitCode}`)
  }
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

async function bootDesktopAndVerify({ executable, workDir, dshHome, userDataDir, profileDir, env, waitForProfileInit, waitForProbeFile, waitForProbeFiles }) {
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
    if (waitForProbeFile) {
      await waitForFile(waitForProbeFile, 30_000, child)
    }
    if (Array.isArray(waitForProbeFiles)) {
      for (const probeFile of waitForProbeFiles) {
        await waitForFile(probeFile, 30_000, child)
      }
    }
    const activityDeadline = Date.now() + 20_000
    let freshUserData = false
    let freshDshHome = false
    while (Date.now() < activityDeadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new InstallGateError('desktop-boot', 'DESKTOP_EXITED_EARLY', `code=${child.exitCode} signal=${child.signalCode}`)
      }
      freshUserData = hasFreshActivity(userDataDir, beforeUserData)
      freshDshHome = hasFreshActivity(dshHome, beforeDshHome)
      if (freshUserData && freshDshHome) break
      await new Promise((r) => setTimeout(r, 250))
    }
    await new Promise((r) => setTimeout(r, 1_500))
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new InstallGateError('desktop-boot', 'DESKTOP_EXITED_EARLY', `code=${child.exitCode} signal=${child.signalCode}`)
    }
    if (pendingWarnings.length > 0) {
      throw new InstallGateError('desktop-boot', 'UNRESOLVED_SERVICE_WARNINGS', `count=${pendingWarnings.length}`)
    }
    if (!freshUserData || !freshDshHome) {
      throw new InstallGateError('desktop-boot', 'NO_FRESH_ACTIVITY', `freshUserData=${freshUserData} freshDshHome=${freshDshHome}`)
    }
    const afterLogs = existsSync(logsDir)
      ? readdirSync(logsDir).filter((f) => f.startsWith('startup-') && !beforeLogs.has(f))
      : []
    if (afterLogs.length > 0) throw new InstallGateError('desktop-boot', 'FATAL_STARTUP_LOGS', `count=${afterLogs.length}`)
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

function writeUserPatchMarker(profileDir, workDir, marker) {
  const patchPath = join(profileDir, 'cordis.patch.yml')
  const existing = existsSync(patchPath) ? readIsolatedFile(patchPath, workDir, 'cordis.patch.yml') : ''
  writeIsolatedFile(patchPath, `${marker}\n${existing}`, workDir, 'cordis.patch.yml')
}

function hasUserPatchMarker(profileDir, workDir, marker) {
  const patchPath = join(profileDir, 'cordis.patch.yml')
  return existsSync(patchPath) && readIsolatedFile(patchPath, workDir, 'cordis.patch.yml').includes(marker)
}

async function main() {
  const appPath = process.env.DSH_APP ?? DEFAULT_DSH_APP
  const upgradeAppPath = process.env.DSH_APP_UPGRADE ?? ''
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
  const profileDataDir = join(dshHome, 'data', 'profiles', PROFILE)
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(userDataDir, { recursive: true })

  const packagesArgIdx = process.argv.indexOf('--packages-dir')
  const packagesDir = packagesArgIdx >= 0 && process.argv[packagesArgIdx + 1]
    ? resolve(process.argv[packagesArgIdx + 1])
    : join(REPO_ROOT, 'artifacts', 'packages', `install-01-${stamp}`)

  const trace = []
  let registry = null
  let currentStage = 'verify-desktop-app'
  try {
    const t0 = Date.now()
    const desktopApp = verifyPackagedDesktopApp(appPath)
    trace.push({ step: 'verify-desktop-app', version: desktopApp.version, teamId: desktopApp.teamId, durationMs: Date.now() - t0 })

    currentStage = 'pack'
    const tPack = Date.now()
    if (packagesArgIdx < 0) {
      execFileSync(process.execPath, [join(REPO_ROOT, 'scripts', 'pack-all.mjs'), `install-01-${stamp}`], {
        cwd: REPO_ROOT,
        stdio: 'pipe',
      })
    }
    const packManifest = verifyPackManifest(packagesDir)
    const verifiedArtifacts = packManifest.packages.map((p) => ({ name: p.name, version: p.version, file: p.file, sha256: p.sha256 }))
    const channelFeishuPacked = packManifest.packages.some((p) => p.name === '@conductable/channel-feishu')
    trace.push({ step: 'pack', packageCount: verifiedArtifacts.length, channelFeishuPacked, sha256Verified: true, durationMs: Date.now() - tPack })

    currentStage = 'staging-registry'
    const frozenRcConsumer = prepareComp01FrozenConsumer({
      repoRoot: REPO_ROOT,
      workDir,
      frozenDir: process.env.CONDUCTABLE_COMP01_FROZEN_DIR,
    })
    registry = await startStagingRegistry(packagesDir, packManifest, workDir, frozenRcConsumer)
    writeIsolatedFile(npmrcPath, `@conductable:registry=${registry.url}\n`, workDir, 'staging.npmrc')
    const env = buildIsolatedEnv(dshHome, npmrcPath)
    verifyEffectiveIsolation({ workDir, dshHome, userDataDir, profileDir, env })

    const dshVersion = (await runDsh(desktopApp.dshCli, env, ['--version'])).stdout.trim()
    const pnpmVersion = detectPnpmVersion()

    // 0. First-launch packaged Desktop once to initialize the clean `desktop` profile
    currentStage = 'init-desktop-profile'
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

    // 1. Clean install of @conductable/bundle@0.0.0 + independent @conductable/example-provider@0.0.0 + frozen E07 RC consumer
    currentStage = 'install-and-seed'
    const tInstall = Date.now()
    await runDsh(desktopApp.dshCli, env, ['plugin', '--profile', PROFILE, 'add', `@conductable/bundle@${BASE_VERSION}`])
    await runDsh(desktopApp.dshCli, env, ['plugin', '--profile', PROFILE, 'add', `@conductable/example-provider@${BASE_VERSION}`])
    await runDsh(desktopApp.dshCli, env, ['plugin', '--profile', PROFILE, 'add', `${E07_FROZEN_RC_PKG_NAME}@${BASE_VERSION}`])
    const basePlugins = verifyInstalledPluginIds(profileDir, [...BUNDLE_PLUGIN_IDS, EXAMPLE_PLUGIN_ID, E07_FROZEN_RC_PLUGIN_ID])
    if (!basePlugins.ok) throw new InstallGateError(currentStage, 'MISSING_PLUGIN_IDS', basePlugins.missing.join(','))
    const baseBundleVer = readInstalledVersion(dshHome, PROFILE, '@conductable/bundle')
    const baseExVer = readInstalledVersion(dshHome, PROFILE, '@conductable/example-provider')
    const baseRcVer = readInstalledVersion(dshHome, PROFILE, E07_FROZEN_RC_PKG_NAME)
    if (baseBundleVer !== BASE_VERSION || baseExVer !== BASE_VERSION || baseRcVer !== BASE_VERSION) {
      throw new InstallGateError(currentStage, 'VERSION_MISMATCH', `bundle=${baseBundleVer} example=${baseExVer} rc=${baseRcVer}`)
    }
    const storeOverlay = writeInstallStoreProbeOverlay({ workDir, dshHome })
    let bootBase
    let storeSeedReport
    try {
      const storeSeedProbePath = join(workDir, 'install-store-seed-probe.json')
      const storeSeedNonce = `store-seed-${stamp}-${Date.now()}`
      bootBase = await bootDesktopAndVerify({
        executable: desktopApp.executable,
        workDir,
        dshHome,
        userDataDir,
        profileDir,
        env: {
          ...env,
          CONDUCTABLE_INSTALL_STORE_PROBE_OUT: storeSeedProbePath,
          CONDUCTABLE_INSTALL_STORE_PROBE_NONCE: storeSeedNonce,
          CONDUCTABLE_INSTALL_STORE_PROBE_MODE: 'seed',
          CONDUCTABLE_INSTALL_STORE_PROFILE_DIR: profileDir,
          CONDUCTABLE_INSTALL_STORE_DECISION_DB: join(profileDataDir, 'conductable-coordination', 'coordination-decisions.sqlite'),
        },
        waitForProbeFile: storeSeedProbePath,
      })
      storeSeedReport = readInstallStoreProbeReport({
        reportPath: storeSeedProbePath,
        expectedNonce: storeSeedNonce,
        expectedMode: 'seed',
        workDir,
      })
      if (!storeSeedReport.ok) {
        throw new InstallGateError(currentStage, 'STORE_SEED_FAILED', `reason=${storeSeedReport.reason}`)
      }
    } finally {
      rmSync(storeOverlay.homePatchPath, { force: true })
      rmSync(storeOverlay.probeModulePath, { force: true })
    }
    const expectedStorePayload = JSON.stringify({
      bindingEpoch: storeSeedReport.bindingEpoch,
      messageId: storeSeedReport.messageId,
      sessionId: storeSeedReport.sessionId,
      taskId: storeSeedReport.taskId,
      decisionId: storeSeedReport.decisionId,
      volatileApproval: storeSeedReport.volatileApproval,
    })
    seedUserProfileData({ profileDir, workDir, markerKey: SEED_KEY, markerValue: SEED_BASE_VALUE })
    writeUserPatchMarker(profileDir, workDir, USER_PATCH_MARKER)
    const userByteTargets = [
      { label: 'cordis.patch.yml', path: join(profileDir, 'cordis.patch.yml') },
      { label: 'conductable.user.json', path: join(profileDir, 'conductable.user.json') },
    ]
    const baseUserDigests = verifyByteForByteFiles(workDir, userByteTargets)
    if (!baseUserDigests.ok) throw new InstallGateError(currentStage, 'USER_FILE_DIGEST_FAILED', baseUserDigests.mismatches.join(','))
    const snap = snapshotProfileState({ profileDir, dataDir: profileDataDir, snapshotDir, workDir })
    const messagingDbPath = join(profileDataDir, 'conductable-messaging', 'messaging.sqlite')
    const v3Prep = prepareMessagingV3ForMigration({ messagingDbPath, workDir })
    trace.push({
      step: 'install-and-seed',
      bundleVersion: baseBundleVer,
      exampleVersion: baseExVer,
      frozenRcVersion: baseRcVer,
      ...bootBase,
      storeSeeded: storeSeedReport.ok,
      volatileApprovalSeeded: Boolean(storeSeedReport.volatileApproval),
      taskSeeded: Boolean(storeSeedReport.taskId),
      decisionSeeded: Boolean(storeSeedReport.decisionId),
      messagingPreparedFromSchemaVersion: v3Prep.fromVersion,
      snapshottedFiles: snap.files.length,
      snapshottedDataFiles: snap.dataFiles.length,
      durationMs: Date.now() - tInstall,
    })

    // 2. Upgrade @conductable/bundle 0.0.0 -> 0.0.1 while holding @conductable/example-provider@0.0.0 and frozen E07 RC consumer unchanged
    currentStage = 'upgrade-with-frozen-example'
    const tUpgrade = Date.now()
    verifyEffectiveIsolation({ workDir, dshHome, userDataDir, profileDir, env })
    await runDsh(desktopApp.dshCli, env, ['plugin', '--profile', PROFILE, 'add', `@conductable/bundle@${UPGRADE_VERSION}`])
    const upgBundleVer = readInstalledVersion(dshHome, PROFILE, '@conductable/bundle')
    const frozenExVer = readInstalledVersion(dshHome, PROFILE, '@conductable/example-provider')
    const frozenRcVerAfterUpg = readInstalledVersion(dshHome, PROFILE, E07_FROZEN_RC_PKG_NAME)
    if (upgBundleVer !== UPGRADE_VERSION || frozenExVer !== BASE_VERSION || frozenRcVerAfterUpg !== BASE_VERSION) {
      throw new InstallGateError(currentStage, 'VERSION_MISMATCH', `bundle=${upgBundleVer} frozenExample=${frozenExVer} frozenRc=${frozenRcVerAfterUpg}`)
    }
    const upgPlugins = verifyInstalledPluginIds(profileDir, [...BUNDLE_PLUGIN_IDS, EXAMPLE_PLUGIN_ID, E07_FROZEN_RC_PLUGIN_ID])
    if (!upgPlugins.ok) throw new InstallGateError(currentStage, 'MISSING_PLUGIN_IDS', upgPlugins.missing.join(','))
    const rcUpgradeProbePath = join(workDir, 'e07-rc-upgrade-probe.json')
    const rcUpgradeNonce = `e07-rc-upg-${stamp}-${Date.now()}`
    const storeUpgProbePath = join(workDir, 'install-store-upgrade-probe.json')
    const storeUpgNonce = `store-upg-${stamp}-${Date.now()}`
    const storeUpgOverlay = writeInstallStoreProbeOverlay({ workDir, dshHome })
    let bootUpg
    let storeUpgReport
    try {
      bootUpg = await bootDesktopAndVerify({
        executable: desktopApp.executable,
        workDir,
        dshHome,
        userDataDir,
        profileDir,
        env: {
          ...env,
          CONDUCTABLE_E07_RC_PROBE_OUT: rcUpgradeProbePath,
          CONDUCTABLE_E07_RC_PROBE_NONCE: rcUpgradeNonce,
          CONDUCTABLE_E07_RC_PROFILE_DIR: profileDir,
          CONDUCTABLE_INSTALL_STORE_PROBE_OUT: storeUpgProbePath,
          CONDUCTABLE_INSTALL_STORE_PROBE_NONCE: storeUpgNonce,
          CONDUCTABLE_INSTALL_STORE_PROBE_MODE: 'verify',
          CONDUCTABLE_INSTALL_STORE_PROBE_EXPECTED: expectedStorePayload,
        },
        waitForProbeFiles: [rcUpgradeProbePath, storeUpgProbePath],
      })
      storeUpgReport = readInstallStoreProbeReport({
        reportPath: storeUpgProbePath,
        expectedNonce: storeUpgNonce,
        expectedMode: 'verify',
        workDir,
      })
    } finally {
      rmSync(storeUpgOverlay.homePatchPath, { force: true })
      rmSync(storeUpgOverlay.probeModulePath, { force: true })
    }
    const rcUpgReport = readFrozenRcActivationReport({
      reportPath: rcUpgradeProbePath,
      expectedNonce: rcUpgradeNonce,
      expectedConsumerSha256: registry.frozenRcArtifact.consumerSha256,
      expectedApiV1Version: UPGRADE_VERSION,
      workDir,
    })
    if (!rcUpgReport.ok) {
      throw new InstallGateError(currentStage, 'FROZEN_RC_ACTIVATION_FAILED', `reason=${rcUpgReport.reason}`)
    }
    if (!storeUpgReport.ok) {
      throw new InstallGateError(currentStage, 'STORE_UPGRADE_VERIFY_FAILED', `reason=${storeUpgReport.reason}`)
    }
    const migrationCheck = verifyMessagingMigrationAndBackup({
      messagingDbPath,
      existingBackups: v3Prep.existingBackups,
      expectedMessageId: storeSeedReport.messageId,
      expectedBindingEpoch: storeSeedReport.bindingEpoch,
      workDir,
    })
    if (!migrationCheck.ok) {
      throw new InstallGateError(currentStage, 'MESSAGING_MIGRATION_FAILED', `reason=${migrationCheck.reason}`)
    }
    // Second boot of the upgraded profile BEFORE rollback so idempotent reopen runs on the actual migrated DB (ADR-0014 §3)
    const storeUpgReopenProbePath = join(workDir, 'install-store-upgrade-reopen-probe.json')
    const storeUpgReopenNonce = `store-upg-reopen-${stamp}-${Date.now()}`
    const storeUpgReopenOverlay = writeInstallStoreProbeOverlay({ workDir, dshHome })
    let storeUpgReopenReport
    try {
      await bootDesktopAndVerify({
        executable: desktopApp.executable,
        workDir,
        dshHome,
        userDataDir,
        profileDir,
        env: {
          ...env,
          CONDUCTABLE_INSTALL_STORE_PROBE_OUT: storeUpgReopenProbePath,
          CONDUCTABLE_INSTALL_STORE_PROBE_NONCE: storeUpgReopenNonce,
          CONDUCTABLE_INSTALL_STORE_PROBE_MODE: 'verify',
          CONDUCTABLE_INSTALL_STORE_PROBE_EXPECTED: expectedStorePayload,
        },
        waitForProbeFile: storeUpgReopenProbePath,
      })
      storeUpgReopenReport = readInstallStoreProbeReport({
        reportPath: storeUpgReopenProbePath,
        expectedNonce: storeUpgReopenNonce,
        expectedMode: 'verify',
        workDir,
      })
    } finally {
      rmSync(storeUpgReopenOverlay.homePatchPath, { force: true })
      rmSync(storeUpgReopenOverlay.probeModulePath, { force: true })
    }
    if (!storeUpgReopenReport.ok) {
      throw new InstallGateError(currentStage, 'STORE_UPGRADE_REOPEN_VERIFY_FAILED', `reason=${storeUpgReopenReport.reason}`)
    }
    const migrationReopenCheck = verifyMessagingMigrationIdempotentReopen({
      messagingDbPath,
      knownBackups: migrationCheck.allBackups,
      expectedBackupFile: migrationCheck.backupFile,
      expectedBackupSha256: migrationCheck.backupSha256,
      workDir,
    })
    if (!migrationReopenCheck.ok) {
      throw new InstallGateError(currentStage, 'MESSAGING_MIGRATION_REOPEN_FAILED', `reason=${migrationReopenCheck.reason}`)
    }
    const upgData = verifyUserProfileData({ profileDir, markerKey: SEED_KEY, markerValue: SEED_BASE_VALUE })
    const upgPatchPreserved = hasUserPatchMarker(profileDir, workDir, USER_PATCH_MARKER)
    const upgByteCheck = verifyByteForByteFiles(workDir, userByteTargets, baseUserDigests.digests)
    if (!upgData.ok || !upgPatchPreserved || !upgByteCheck.ok) {
      throw new InstallGateError(currentStage, 'USER_DATA_LOST', `data=${upgData.ok} patch=${upgPatchPreserved} b2b=${upgByteCheck.ok}`)
    }
    trace.push({
      step: 'upgrade-with-frozen-example',
      bundleVersion: upgBundleVer,
      frozenExampleVersion: frozenExVer,
      frozenRcVersion: frozenRcVerAfterUpg,
      frozenRcActivatedAfterUpgrade: rcUpgReport.ok,
      frozenRcApiV1Version: rcUpgReport.apiV1Version,
      storeVerifiedAfterUpgrade: storeUpgReport.ok,
      storeVerifiedAfterUpgradeReopen: storeUpgReopenReport.ok,
      volatileStaleReplayRefusedAfterUpgrade: storeUpgReport.volatileNotResurrected && storeUpgReport.staleReplayRefused,
      coordinationTaskAndDecisionSurvivedUpgrade: storeUpgReport.taskFound && storeUpgReport.decisionFound,
      messagingMigratedV3ToV4: migrationCheck.ok,
      messagingMigrationBackupFile: migrationCheck.backupFile,
      messagingMigrationIdempotentReopen: migrationReopenCheck.ok,
      ...bootUpg,
      userDataSurvived: upgData.ok,
      userPatchPreserved: upgPatchPreserved,
      userFilesByteForBytePreserved: upgByteCheck.ok,
      durationMs: Date.now() - tUpgrade,
    })

    // 3. Simulate post-upgrade mutation, then rollback @conductable/bundle 0.0.1 -> 0.0.0 + snapshot restore
    currentStage = 'rollback'
    const tRollback = Date.now()
    verifyEffectiveIsolation({ workDir, dshHome, userDataDir, profileDir, env })
    seedUserProfileData({ profileDir, workDir, markerKey: SEED_KEY, markerValue: SEED_MUTATED_VALUE })
    writeIsolatedFile(join(profileDir, 'cordis.patch.yml'), '# mutated-post-upgrade\n', workDir, 'cordis.patch.yml')
    await runDsh(desktopApp.dshCli, env, ['plugin', '--profile', PROFILE, 'add', `@conductable/bundle@${BASE_VERSION}`])
    restoreProfileSnapshot({ profileDir, dataDir: profileDataDir, snapshotDir, workDir })
    const rbBundleVer = readInstalledVersion(dshHome, PROFILE, '@conductable/bundle')
    if (rbBundleVer !== BASE_VERSION) throw new InstallGateError(currentStage, 'VERSION_MISMATCH', `bundle=${rbBundleVer}`)
    const storeRbProbePath = join(workDir, 'install-store-rollback-probe.json')
    const storeRbNonce = `store-rb-${stamp}-${Date.now()}`
    const storeRbOverlay = writeInstallStoreProbeOverlay({ workDir, dshHome })
    let bootRb
    let storeRbReport
    try {
      bootRb = await bootDesktopAndVerify({
        executable: desktopApp.executable,
        workDir,
        dshHome,
        userDataDir,
        profileDir,
        env: {
          ...env,
          CONDUCTABLE_INSTALL_STORE_PROBE_OUT: storeRbProbePath,
          CONDUCTABLE_INSTALL_STORE_PROBE_NONCE: storeRbNonce,
          CONDUCTABLE_INSTALL_STORE_PROBE_MODE: 'verify',
          CONDUCTABLE_INSTALL_STORE_PROBE_EXPECTED: expectedStorePayload,
        },
        waitForProbeFile: storeRbProbePath,
      })
      storeRbReport = readInstallStoreProbeReport({
        reportPath: storeRbProbePath,
        expectedNonce: storeRbNonce,
        expectedMode: 'verify',
        workDir,
      })
    } finally {
      rmSync(storeRbOverlay.homePatchPath, { force: true })
      rmSync(storeRbOverlay.probeModulePath, { force: true })
    }
    if (!storeRbReport.ok) {
      throw new InstallGateError(currentStage, 'STORE_ROLLBACK_VERIFY_FAILED', `reason=${storeRbReport.reason}`)
    }
    const rbData = verifyUserProfileData({ profileDir, markerKey: SEED_KEY, markerValue: SEED_BASE_VALUE })
    const rbPatchRestored = hasUserPatchMarker(profileDir, workDir, USER_PATCH_MARKER)
    const rbByteCheck = verifyByteForByteFiles(workDir, userByteTargets, baseUserDigests.digests)
    if (!rbData.ok || !rbPatchRestored || !rbByteCheck.ok) {
      throw new InstallGateError(currentStage, 'ROLLBACK_STATE_MISMATCH', `data=${rbData.ok} patch=${rbPatchRestored} b2b=${rbByteCheck.ok}`)
    }
    trace.push({ step: 'rollback', bundleVersion: rbBundleVer, storeVerifiedAfterRollback: storeRbReport.ok, ...bootRb, userDataRestored: rbData.ok, userPatchRestored: rbPatchRestored, userFilesByteForByteRestored: rbByteCheck.ok, durationMs: Date.now() - tRollback })

    // 4. Uninstall and reinstall independent example plugin, re-verifying plugin IDs, marker data, and real SQLite stores after both remove and reinstall (ADR-0014 §1)
    currentStage = 'uninstall-reinstall'
    const tUninstall = Date.now()
    verifyEffectiveIsolation({ workDir, dshHome, userDataDir, profileDir, env })
    await runDsh(desktopApp.dshCli, env, ['plugin', '--profile', PROFILE, 'remove', '@conductable/example-provider'])
    const removedCheck = verifyInstalledPluginIds(profileDir, [EXAMPLE_PLUGIN_ID])
    if (removedCheck.ok) throw new InstallGateError(currentStage, 'REMOVE_FAILED', EXAMPLE_PLUGIN_ID)
    const bundleStillPresent = verifyInstalledPluginIds(profileDir, BUNDLE_PLUGIN_IDS)
    if (!bundleStillPresent.ok) throw new InstallGateError(currentStage, 'BUNDLE_DISTURBED', bundleStillPresent.missing.join(','))
    const afterRemoveData = verifyUserProfileData({ profileDir, markerKey: SEED_KEY, markerValue: SEED_BASE_VALUE })
    if (!afterRemoveData.ok) throw new InstallGateError(currentStage, 'USER_DATA_DISTURBED', 'after-remove')

    const storeRemoveOverlay = writeInstallStoreProbeOverlay({ workDir, dshHome })
    let storeAfterRemoveReport
    try {
      const storeRemoveProbePath = join(workDir, 'install-store-after-remove-probe.json')
      const storeRemoveNonce = `store-rm-${stamp}-${Date.now()}`
      await bootDesktopAndVerify({
        executable: desktopApp.executable,
        workDir,
        dshHome,
        userDataDir,
        profileDir,
        env: {
          ...env,
          CONDUCTABLE_INSTALL_STORE_PROBE_OUT: storeRemoveProbePath,
          CONDUCTABLE_INSTALL_STORE_PROBE_NONCE: storeRemoveNonce,
          CONDUCTABLE_INSTALL_STORE_PROBE_MODE: 'verify',
          CONDUCTABLE_INSTALL_STORE_PROBE_EXPECTED: expectedStorePayload,
        },
        waitForProbeFile: storeRemoveProbePath,
      })
      storeAfterRemoveReport = readInstallStoreProbeReport({
        reportPath: storeRemoveProbePath,
        expectedNonce: storeRemoveNonce,
        expectedMode: 'verify',
        workDir,
      })
    } finally {
      rmSync(storeRemoveOverlay.homePatchPath, { force: true })
      rmSync(storeRemoveOverlay.probeModulePath, { force: true })
    }
    if (!storeAfterRemoveReport.ok) {
      throw new InstallGateError(currentStage, 'STORE_AFTER_REMOVE_VERIFY_FAILED', `reason=${storeAfterRemoveReport.reason}`)
    }

    await runDsh(desktopApp.dshCli, env, ['plugin', '--profile', PROFILE, 'add', `@conductable/example-provider@${BASE_VERSION}`])
    const readdedCheck = verifyInstalledPluginIds(profileDir, [...BUNDLE_PLUGIN_IDS, EXAMPLE_PLUGIN_ID])
    if (!readdedCheck.ok) throw new InstallGateError(currentStage, 'REINSTALL_FAILED', readdedCheck.missing.join(','))
    const afterReinstallData = verifyUserProfileData({ profileDir, markerKey: SEED_KEY, markerValue: SEED_BASE_VALUE })
    if (!afterReinstallData.ok) throw new InstallGateError(currentStage, 'USER_DATA_DISTURBED', 'after-reinstall')

    const storeReinstallOverlay = writeInstallStoreProbeOverlay({ workDir, dshHome })
    let storeAfterReinstallReport
    try {
      const storeReinstallProbePath = join(workDir, 'install-store-after-reinstall-probe.json')
      const storeReinstallNonce = `store-readd-${stamp}-${Date.now()}`
      await bootDesktopAndVerify({
        executable: desktopApp.executable,
        workDir,
        dshHome,
        userDataDir,
        profileDir,
        env: {
          ...env,
          CONDUCTABLE_INSTALL_STORE_PROBE_OUT: storeReinstallProbePath,
          CONDUCTABLE_INSTALL_STORE_PROBE_NONCE: storeReinstallNonce,
          CONDUCTABLE_INSTALL_STORE_PROBE_MODE: 'verify',
          CONDUCTABLE_INSTALL_STORE_PROBE_EXPECTED: expectedStorePayload,
        },
        waitForProbeFile: storeReinstallProbePath,
      })
      storeAfterReinstallReport = readInstallStoreProbeReport({
        reportPath: storeReinstallProbePath,
        expectedNonce: storeReinstallNonce,
        expectedMode: 'verify',
        workDir,
      })
    } finally {
      rmSync(storeReinstallOverlay.homePatchPath, { force: true })
      rmSync(storeReinstallOverlay.probeModulePath, { force: true })
    }
    if (!storeAfterReinstallReport.ok) {
      throw new InstallGateError(currentStage, 'STORE_AFTER_REINSTALL_VERIFY_FAILED', `reason=${storeAfterReinstallReport.reason}`)
    }
    trace.push({
      step: 'uninstall-reinstall',
      exampleReinstalled: true,
      userDataIntactAfterRemove: afterRemoveData.ok && storeAfterRemoveReport.ok,
      userDataIntactAfterReinstall: afterReinstallData.ok && storeAfterReinstallReport.ok,
      storeVerifiedAfterRemove: storeAfterRemoveReport.ok,
      storeVerifiedAfterReinstall: storeAfterReinstallReport.ok,
      durationMs: Date.now() - tUninstall,
    })

    // 5. ADR-0014 §2 two-axis negative version negotiation on the real Desktop profile:
    //    (a) Host axis: preflight engines.dsh check + real `dsh plugin add` probe (separating add cause from cleanup)
    //    (b) Runtime apiRange axis: install @conductable/install-neg-apirange and boot real Desktop so
    //        its Cordis apply(ctx) hits the running profile's conductableSessionV1 registry and resolves Cordis version
    currentStage = 'negative-version-negotiation'
    const tNeg = Date.now()
    verifyEffectiveIsolation({ workDir, dshHome, userDataDir, profileDir, env })

    const negHostPreflight = checkPackageHostEngine(registry.negHostPkg, desktopApp.version)
    if (negHostPreflight.ok || negHostPreflight.error.code !== 'UNSUPPORTED' || negHostPreflight.error.component !== 'dsh') {
      throw new InstallGateError(currentStage, 'HOST_PREFLIGHT_NOT_REFUSED', `ok=${negHostPreflight.ok}`)
    }
    const hostInstallProbe = await probeIncompatibleHostInstall({
      addNegHost: async () => {
        try {
          const { stdout, stderr } = await execFileAsync(
            desktopApp.dshCli,
            ['plugin', '--profile', PROFILE, 'add', `${NEG_HOST_PKG_NAME}@${BASE_VERSION}`],
            { env, timeout: 120_000, maxBuffer: 10 * 1024 * 1024, encoding: 'utf8' },
          )
          return { ok: true, output: `${stdout}\n${stderr}` }
        } catch (err) {
          const out = `${typeof err?.stdout === 'string' ? err.stdout : ''}\n${typeof err?.stderr === 'string' ? err.stderr : ''}`
          return { ok: false, output: out }
        }
      },
      removeNegHost: async () => {
        await runDsh(desktopApp.dshCli, env, ['plugin', '--profile', PROFILE, 'remove', NEG_HOST_PKG_NAME])
      },
      expected: {
        pkgName: NEG_HOST_PKG_NAME,
        pkgVersion: BASE_VERSION,
        requiredRange: '>=0.5.0',
        dshVersion: desktopApp.version,
      },
    })
    if (!hostInstallProbe.cleanupOk) {
      throw new InstallGateError(currentStage, 'NEG_HOST_CLEANUP_FAILED', hostInstallProbe.reason)
    }

    await runDsh(desktopApp.dshCli, env, ['plugin', '--profile', PROFILE, 'add', `${NEG_APIRANGE_PKG_NAME}@${BASE_VERSION}`])
    const installedNegVer = readInstalledVersion(dshHome, PROFILE, NEG_APIRANGE_PKG_NAME)
    if (installedNegVer !== BASE_VERSION) {
      throw new InstallGateError(currentStage, 'NEG_APIRANGE_NOT_INSTALLED', `version=${installedNegVer}`)
    }
    const probeReportPath = join(workDir, 'neg-apirange-probe.json')
    const bootNeg = await bootDesktopAndVerify({
      executable: desktopApp.executable,
      workDir,
      dshHome,
      userDataDir,
      profileDir,
      env: { ...env, CONDUCTABLE_NEG_APIRANGE_OUT: probeReportPath },
      waitForProbeFile: probeReportPath,
    })
    const apiRefusal = readHostApiRangeProbeReport(probeReportPath, workDir)
    if (!apiRefusal.ok) {
      throw new InstallGateError(currentStage, 'APIRANGE_NOT_REFUSED_IN_HOST', `code=${apiRefusal.errorCode} dsh=${apiRefusal.dshProviderActive}`)
    }
    const installedCordisVersion = apiRefusal.cordisVersion ?? readInstalledVersion(dshHome, PROFILE, '@deepseek-ai/cordis')
    let bundledCordisPeerCompatible = null
    if (installedCordisVersion !== null) {
      const examplePkgJson = JSON.parse(readFileSync(join(profileDir, 'node_modules', '@conductable', 'example-provider', 'package.json'), 'utf8'))
      const cordisCheck = checkPackageHostEngine(examplePkgJson, desktopApp.version, installedCordisVersion)
      bundledCordisPeerCompatible = cordisCheck.ok
      if (!cordisCheck.ok) {
        throw new InstallGateError(currentStage, 'BUNDLED_CORDIS_MISMATCH', cordisCheck.error.component)
      }
    }
    await runDsh(desktopApp.dshCli, env, ['plugin', '--profile', PROFILE, 'remove', NEG_APIRANGE_PKG_NAME])
    const postNegPlugins = verifyInstalledPluginIds(profileDir, [...BUNDLE_PLUGIN_IDS, EXAMPLE_PLUGIN_ID])
    if (!postNegPlugins.ok) {
      throw new InstallGateError(currentStage, 'PROFILE_DISTURBED_AFTER_NEG', postNegPlugins.missing.join(','))
    }
    trace.push({
      step: 'negative-version-negotiation',
      installedCordisVersion,
      bundledCordisPeerCompatible,
      preflightHostEngineRefused: negHostPreflight.error.code,
      hostEngineInstallRefusedByHost: hostInstallProbe.refusedByHost,
      hostEngineInstallProbeReason: hostInstallProbe.reason,
      apiRangeFixtureInstalled: true,
      runtimeApiRangeActivatedInDesktop: apiRefusal.activatedInHost,
      runtimeApiRangeRefused: apiRefusal.errorCode,
      healthyProviderStillRegistered: apiRefusal.healthyProviderRegistered,
      dshProviderActiveInRunningDesktop: apiRefusal.dshProviderActive,
      bootDurationMs: bootNeg.durationMs,
      durationMs: Date.now() - tNeg,
    })

    // 6. Cross-host DSH Desktop upgrade (0.4.1-alpha.1 -> 0.4.1-alpha.2) and rollback (D316, ADR-0014 §1)
    currentStage = 'cross-host-upgrade'
    const tCross = Date.now()
    let crossHostVerified = false
    let crossHostRollbackVerified = false
    let upgradeDesktopVersion = null
    let upgradeDshCliVersion = null
    let upgradeCordisVersion = null
    let upgradeCordisPeerCompatible = null
    let rollbackCordisVersion = null
    const crossHostApp = resolveCrossHostUpgradeApp(appPath, upgradeAppPath)
    if (crossHostApp.available) {
      const upgApp = crossHostApp.app
      upgradeDesktopVersion = upgApp.version
      upgradeDshCliVersion = (await runDsh(upgApp.dshCli, env, ['--version'])).stdout.trim()
      if (upgradeDshCliVersion !== upgApp.version) {
        throw new InstallGateError(currentStage, 'UPGRADE_CLI_VERSION_MISMATCH', `cli=${upgradeDshCliVersion} app=${upgApp.version}`)
      }
      verifyEffectiveIsolation({ workDir, dshHome, userDataDir, profileDir, env })
      const profilePkgPath = join(profileDir, 'package.json')
      const preCrossProfilePkg = JSON.parse(readIsolatedFile(profilePkgPath, workDir, 'profile/package.json'))
      const preCrossBundleDep = preCrossProfilePkg.dependencies?.['@conductable/bundle'] ?? null
      const preCrossExDep = preCrossProfilePkg.dependencies?.['@conductable/example-provider'] ?? null
      const crossHostSnapshotDir = join(workDir, 'pre-cross-host-snapshot')
      const crossSnap = snapshotProfileState({ profileDir, dataDir: profileDataDir, snapshotDir: crossHostSnapshotDir, workDir })

      const storeCrossOverlay = writeInstallStoreProbeOverlay({ workDir, dshHome })
      const overlay = writeCrossHostActivationProbeOverlay({
        workDir,
        dshHome,
        extraPlugins: [{ id: 'conductable-install-store-probe', name: storeCrossOverlay.probeModulePath }],
      })
      try {
        // Boot 0.4.1-alpha.2 against the same isolated DSH_HOME + --user-data-dir with existing plugins unchanged
        const upgradeProbePath = join(workDir, 'cross-host-upgrade-probe.json')
        const upgradeNonce = `cross-upg-${stamp}-${Date.now()}`
        const rcCrossProbePath = join(workDir, 'e07-rc-cross-host-probe.json')
        const rcCrossNonce = `e07-rc-cross-${stamp}-${Date.now()}`
        const storeCrossUpgProbePath = join(workDir, 'install-store-cross-upg-probe.json')
        const storeCrossUpgNonce = `store-cross-upg-${stamp}-${Date.now()}`
        const bootCrossUpg = await bootDesktopAndVerify({
          executable: upgApp.executable,
          workDir,
          dshHome,
          userDataDir,
          profileDir,
          env: {
            ...env,
            CONDUCTABLE_CROSS_HOST_PROBE_OUT: upgradeProbePath,
            CONDUCTABLE_CROSS_HOST_PROBE_NONCE: upgradeNonce,
            CONDUCTABLE_E07_RC_PROBE_OUT: rcCrossProbePath,
            CONDUCTABLE_E07_RC_PROBE_NONCE: rcCrossNonce,
            CONDUCTABLE_E07_RC_PROFILE_DIR: profileDir,
            CONDUCTABLE_INSTALL_STORE_PROBE_OUT: storeCrossUpgProbePath,
            CONDUCTABLE_INSTALL_STORE_PROBE_NONCE: storeCrossUpgNonce,
            CONDUCTABLE_INSTALL_STORE_PROBE_MODE: 'verify',
            CONDUCTABLE_INSTALL_STORE_PROBE_EXPECTED: expectedStorePayload,
          },
          waitForProbeFiles: [upgradeProbePath, rcCrossProbePath, storeCrossUpgProbePath],
        })
        const upgradeActivation = readCrossHostActivationProbeReport({
          reportPath: upgradeProbePath,
          expectedNonce: upgradeNonce,
          workDir,
        })
        if (!upgradeActivation.ok) {
          throw new InstallGateError(currentStage, 'CROSS_HOST_ACTIVATION_FAILED', `reason=${upgradeActivation.reason}`)
        }
        const rcCrossReport = readFrozenRcActivationReport({
          reportPath: rcCrossProbePath,
          expectedNonce: rcCrossNonce,
          expectedConsumerSha256: registry.frozenRcArtifact.consumerSha256,
          expectedApiV1Version: BASE_VERSION,
          workDir,
        })
        if (!rcCrossReport.ok) {
          throw new InstallGateError(currentStage, 'FROZEN_RC_CROSS_HOST_FAILED', `reason=${rcCrossReport.reason}`)
        }
        const storeCrossUpgReport = readInstallStoreProbeReport({
          reportPath: storeCrossUpgProbePath,
          expectedNonce: storeCrossUpgNonce,
          expectedMode: 'verify',
          workDir,
        })
        if (!storeCrossUpgReport.ok) {
          throw new InstallGateError(currentStage, 'CROSS_HOST_STORE_VERIFY_FAILED', `reason=${storeCrossUpgReport.reason}`)
        }
        upgradeCordisVersion = upgradeActivation.cordisVersion

        const crossPlugins = verifyInstalledPluginIds(profileDir, [...BUNDLE_PLUGIN_IDS, EXAMPLE_PLUGIN_ID, E07_FROZEN_RC_PLUGIN_ID])
        if (!crossPlugins.ok) throw new InstallGateError(currentStage, 'MISSING_PLUGIN_IDS', crossPlugins.missing.join(','))
        const postCrossProfilePkg = JSON.parse(readIsolatedFile(profilePkgPath, workDir, 'profile/package.json'))
        const crossBundleVer = readInstalledVersion(dshHome, PROFILE, '@conductable/bundle')
        const crossExVer = readInstalledVersion(dshHome, PROFILE, '@conductable/example-provider')
        if (
          crossBundleVer !== BASE_VERSION ||
          crossExVer !== BASE_VERSION ||
          postCrossProfilePkg.dependencies?.['@conductable/bundle'] !== preCrossBundleDep ||
          postCrossProfilePkg.dependencies?.['@conductable/example-provider'] !== preCrossExDep
        ) {
          throw new InstallGateError(currentStage, 'VERSION_MISMATCH', `bundle=${crossBundleVer} example=${crossExVer}`)
        }
        const crossData = verifyUserProfileData({ profileDir, markerKey: SEED_KEY, markerValue: SEED_BASE_VALUE })
        const crossPatchPreserved = hasUserPatchMarker(profileDir, workDir, USER_PATCH_MARKER)
        const crossByteCheck = verifyByteForByteFiles(workDir, userByteTargets, baseUserDigests.digests)
        if (!crossData.ok || !crossPatchPreserved || !crossByteCheck.ok) {
          throw new InstallGateError(currentStage, 'USER_DATA_LOST', `data=${crossData.ok} patch=${crossPatchPreserved} b2b=${crossByteCheck.ok}`)
        }
        for (const pkgName of ['@conductable/bundle', '@conductable/provider-dsh', '@conductable/example-provider']) {
          const pkgJson = JSON.parse(readFileSync(join(profileDir, 'node_modules', ...pkgName.split('/'), 'package.json'), 'utf8'))
          const compatCheck = checkPackageHostEngine(pkgJson, upgApp.version, upgradeCordisVersion)
          if (!compatCheck.ok) {
            upgradeCordisPeerCompatible = false
            throw new InstallGateError(currentStage, 'CROSS_HOST_COMPAT_MISMATCH', `${pkgName}:${compatCheck.error.component}`)
          }
        }
        upgradeCordisPeerCompatible = true
        crossHostVerified = true

        // Cross-host rollback: mutate SQLite, cordis.patch.yml, AND profile/package.json, restore snapshot, and reboot 0.4.1-alpha.1
        currentStage = 'cross-host-rollback'
        const tCrossRb = Date.now()
        verifyEffectiveIsolation({ workDir, dshHome, userDataDir, profileDir, env })
        seedUserProfileData({ profileDir, workDir, markerKey: SEED_KEY, markerValue: SEED_CROSS_HOST_MUTATED_VALUE })
        writeIsolatedFile(join(profileDir, 'cordis.patch.yml'), '# mutated-post-cross-host-upgrade\n', workDir, 'cordis.patch.yml')
        const mutatedPkg = {
          ...postCrossProfilePkg,
          dependencies: { ...postCrossProfilePkg.dependencies, '@conductable/bundle': UPGRADE_VERSION },
        }
        writeIsolatedFile(profilePkgPath, `${JSON.stringify(mutatedPkg, null, 2)}\n`, workDir, 'profile/package.json')
        restoreProfileSnapshot({ profileDir, dataDir: profileDataDir, snapshotDir: crossHostSnapshotDir, workDir })

        const rollbackProbePath = join(workDir, 'cross-host-rollback-probe.json')
        const rollbackNonce = `cross-rb-${stamp}-${Date.now()}`
        const storeCrossRbProbePath = join(workDir, 'install-store-cross-rb-probe.json')
        const storeCrossRbNonce = `store-cross-rb-${stamp}-${Date.now()}`
        const bootCrossRb = await bootDesktopAndVerify({
          executable: desktopApp.executable,
          workDir,
          dshHome,
          userDataDir,
          profileDir,
          env: {
            ...env,
            CONDUCTABLE_CROSS_HOST_PROBE_OUT: rollbackProbePath,
            CONDUCTABLE_CROSS_HOST_PROBE_NONCE: rollbackNonce,
            CONDUCTABLE_INSTALL_STORE_PROBE_OUT: storeCrossRbProbePath,
            CONDUCTABLE_INSTALL_STORE_PROBE_NONCE: storeCrossRbNonce,
            CONDUCTABLE_INSTALL_STORE_PROBE_MODE: 'verify',
            CONDUCTABLE_INSTALL_STORE_PROBE_EXPECTED: expectedStorePayload,
          },
          waitForProbeFiles: [rollbackProbePath, storeCrossRbProbePath],
        })
        const rollbackActivation = readCrossHostActivationProbeReport({
          reportPath: rollbackProbePath,
          expectedNonce: rollbackNonce,
          workDir,
        })
        if (!rollbackActivation.ok) {
          throw new InstallGateError(currentStage, 'CROSS_HOST_ROLLBACK_ACTIVATION_FAILED', `reason=${rollbackActivation.reason}`)
        }
        const storeCrossRbReport = readInstallStoreProbeReport({
          reportPath: storeCrossRbProbePath,
          expectedNonce: storeCrossRbNonce,
          expectedMode: 'verify',
          workDir,
        })
        if (!storeCrossRbReport.ok) {
          throw new InstallGateError(currentStage, 'CROSS_HOST_ROLLBACK_STORE_VERIFY_FAILED', `reason=${storeCrossRbReport.reason}`)
        }
        rollbackCordisVersion = rollbackActivation.cordisVersion

        const crossRbPlugins = verifyInstalledPluginIds(profileDir, [...BUNDLE_PLUGIN_IDS, EXAMPLE_PLUGIN_ID])
        if (!crossRbPlugins.ok) throw new InstallGateError(currentStage, 'MISSING_PLUGIN_IDS', crossRbPlugins.missing.join(','))
        const restoredProfilePkg = JSON.parse(readIsolatedFile(profilePkgPath, workDir, 'profile/package.json'))
        const rbCrossBundleVer = readInstalledVersion(dshHome, PROFILE, '@conductable/bundle')
        const rbCrossExVer = readInstalledVersion(dshHome, PROFILE, '@conductable/example-provider')
        const profileManifestRestored =
          restoredProfilePkg.dependencies?.['@conductable/bundle'] === preCrossBundleDep &&
          restoredProfilePkg.dependencies?.['@conductable/example-provider'] === preCrossExDep &&
          rbCrossBundleVer === BASE_VERSION &&
          rbCrossExVer === BASE_VERSION
        if (!profileManifestRestored) {
          throw new InstallGateError(currentStage, 'ROLLBACK_MANIFEST_MISMATCH', `bundle=${rbCrossBundleVer} example=${rbCrossExVer}`)
        }
        const crossRbData = verifyUserProfileData({ profileDir, markerKey: SEED_KEY, markerValue: SEED_BASE_VALUE })
        const crossRbPatchRestored = hasUserPatchMarker(profileDir, workDir, USER_PATCH_MARKER)
        const crossRbByteCheck = verifyByteForByteFiles(workDir, userByteTargets, baseUserDigests.digests)
        if (!crossRbData.ok || !crossRbPatchRestored || !crossRbByteCheck.ok) {
          throw new InstallGateError(currentStage, 'ROLLBACK_STATE_MISMATCH', `data=${crossRbData.ok} patch=${crossRbPatchRestored} b2b=${crossRbByteCheck.ok}`)
        }
        crossHostRollbackVerified = true
        trace.push({
          step: 'cross-host-upgrade-and-rollback',
          verified: true,
          fromHostVersion: desktopApp.version,
          toHostVersion: upgApp.version,
          toHostTeamId: upgApp.teamId,
          toHostCordisVersion: upgradeCordisVersion,
          toHostCordisPeerCompatible: upgradeCordisPeerCompatible,
          toHostDshProviderActive: upgradeActivation.dshProviderActive,
          rollbackHostCordisVersion: rollbackCordisVersion,
          rollbackDshProviderActive: rollbackActivation.dshProviderActive,
          snapshottedFiles: crossSnap.files.length,
          upgradeBootDurationMs: bootCrossUpg.durationMs,
          userDataSurvivedCrossHostUpgrade: crossData.ok,
          userPatchPreservedCrossHostUpgrade: crossPatchPreserved,
          rollbackBootDurationMs: bootCrossRb.durationMs,
          profileManifestRestoredCrossHostRollback: profileManifestRestored,
          userDataRestoredCrossHostRollback: crossRbData.ok,
          userPatchRestoredCrossHostRollback: crossRbPatchRestored,
          rollbackDurationMs: Date.now() - tCrossRb,
          durationMs: Date.now() - tCross,
        })
      } finally {
        rmSync(overlay.homePatchPath, { force: true })
        rmSync(overlay.probeModulePath, { force: true })
        rmSync(storeCrossOverlay.probeModulePath, { force: true })
      }
    } else {
      trace.push({
        step: 'cross-host-upgrade-and-rollback',
        verified: false,
        reason: crossHostApp.reason,
        durationMs: Date.now() - tCross,
      })
    }

    const volatileReplayVerified =
      storeUpgReport.volatileNotResurrected &&
      storeUpgReport.staleReplayRefused &&
      storeRbReport.volatileNotResurrected &&
      storeRbReport.staleReplayRefused
    const coordinationPersisted =
      storeUpgReport.taskFound &&
      storeUpgReport.decisionFound &&
      storeRbReport.taskFound &&
      storeRbReport.decisionFound
    const migrationAndBackupVerified = migrationCheck.ok && migrationReopenCheck.ok

    // Aggregate INSTALL-01 promotes to PASS (exit 0) iff every required ADR-0014 / D316 / E07 check passed.
    const remainingChecks = [
      ...(!hostInstallProbe.refusedByHost
        ? [`host-enforced engines.dsh refusal during dsh plugin add (reason=${hostInstallProbe.reason}; only local preflight comparator refused it, ADR-0014 §2)`]
        : []),
      ...(bundledCordisPeerCompatible !== true
        ? ['bundled @deepseek-ai/cordis peer-range check (live host Cordis version was not resolvable, ADR-0014 §2)']
        : []),
      ...(!crossHostVerified || !crossHostRollbackVerified
        ? ['cross-host DSH Desktop upgrade (0.4.1-alpha.1 -> 0.4.1-alpha.2) and rollback (set DSH_APP_UPGRADE to verified 0.4.1-alpha.2 .app, D316 / ADR-0014 §1)']
        : []),
      ...(!registry.frozenRcArtifact.isRealFrozenRc
        ? [`real frozen RC baseline artifact (currently stand-in rehearsal baseline ${registry.frozenRcArtifact.baselineId}; set CONDUCTABLE_COMP01_FROZEN_DIR once real RC is cut, E07/COMP-01)`]
        : []),
      ...(!storeUpgReport.ok || !storeRbReport.ok
        ? ['real session/organization/messaging store seeding across upgrade and rollback (ADR-0014 §3)']
        : []),
      ...(!volatileReplayVerified
        ? ['volatile native approval/question seeded before upgrade and refused on stale replay afterward (ADR-0014 §3)']
        : []),
      ...(!coordinationPersisted
        ? ['coordination task and decision record persistence across upgrade and rollback (ADR-0014 §3)']
        : []),
      ...(!migrationAndBackupVerified
        ? ['older-schema SQLite migration, pre-migration backup verification, and idempotent reopen (ADR-0014 §3)']
        : []),
    ]
    const finalStatus = remainingChecks.length === 0 ? 'PASS' : 'NOT_VERIFIED'
    const e07InstallUpgrade = {
      baselineId: registry.frozenRcArtifact.baselineId,
      isRealFrozenRc: registry.frozenRcArtifact.isRealFrozenRc,
      frozenRcPackage: registry.frozenRcArtifact.name,
      frozenRcTarballSha256: registry.frozenRcArtifact.sha256,
      frozenConsumerSha256: registry.frozenRcArtifact.consumerSha256,
      installedViaDshPluginAdd: true,
      frozenRcActivatedAfterUpgrade: rcUpgReport.ok,
      frozenRcApiV1VersionAfterUpgrade: rcUpgReport.apiV1Version,
      userPatchSha256: baseUserDigests.digests['cordis.patch.yml'],
      pluginConfigSha256: baseUserDigests.digests['conductable.user.json'],
      userFilesByteForBytePreservedOnUpgrade: upgByteCheck.ok,
      userFilesByteForByteRestoredOnRollback: rbByteCheck.ok,
      storeVerifiedAfterUpgrade: storeUpgReport.ok,
      storeVerifiedAfterRollback: storeRbReport.ok,
      volatileStaleReplayRefused: volatileReplayVerified,
      coordinationTaskAndDecisionPersisted: coordinationPersisted,
      messagingSchemaMigratedV3ToV4: migrationCheck.ok,
      messagingMigrationIdempotentReopen: migrationReopenCheck.ok,
      crossHostUpgradeVerified: crossHostVerified,
      crossHostRollbackVerified: crossHostRollbackVerified,
      channelFeishuPacked,
    }
    const { dir } = writeEvidence({
      requirement: 'R08',
      test: 'INSTALL-01',
      status: finalStatus,
      mode: 'real',
      command,
      versions: {
        dshDesktop: desktopApp.version,
        dshCli: dshVersion,
        ...(upgradeDesktopVersion ? { dshDesktopUpgrade: upgradeDesktopVersion, dshCliUpgrade: upgradeDshCliVersion } : {}),
        cordis: installedCordisVersion,
        ...(upgradeCordisVersion ? { cordisUpgrade: upgradeCordisVersion } : {}),
        teamId: desktopApp.teamId,
        pnpm: pnpmVersion,
        node: process.version,
      },
      expected: {
        desktopAppVerified: true,
        packVerified: true,
        installVersion: BASE_VERSION,
        upgradeVersion: UPGRADE_VERSION,
        frozenExampleVersion: BASE_VERSION,
        rollbackVersion: BASE_VERSION,
        userDataSurvivedUpgrade: true,
        userDataRestoredOnRollback: true,
        storeVerifiedAfterUpgrade: true,
        storeVerifiedAfterRollback: true,
        exampleUninstallReinstall: true,
        runtimeApiRangeRefusedInDesktop: 'UNSUPPORTED',
        crossHostUpgradeVerified: true,
        crossHostRollbackVerified: true,
      },
      actual: {
        slice1ChecksPassed: true,
        runtimeApiRangeRefusalInDesktopPassed: apiRefusal.ok,
        hostEngineInstallRefusedByHost: hostInstallProbe.refusedByHost,
        hostEngineInstallProbeReason: hostInstallProbe.reason,
        bundledCordisPeerCompatible,
        preflightHostEngineRefused: negHostPreflight.error.code,
        storeVerifiedAfterUpgrade: storeUpgReport.ok,
        storeVerifiedAfterRollback: storeRbReport.ok,
        crossHostUpgradeVerified: crossHostVerified,
        crossHostRollbackVerified: crossHostRollbackVerified,
        channelFeishuPacked,
        e07InstallUpgrade,
        remainingChecks,
        isolationRoots: { dshHome: '<isolated-run>/dsh-home', userDataDir: '<isolated-run>/user-data', profile: PROFILE },
        artifacts: verifiedArtifacts,
        generatedUpgradeArtifacts: registry.generatedUpgradeArtifacts,
        generatedNegativeFixtures: registry.generatedNegativeFixtures,
        steps: trace,
      },
      trace,
      notes:
        finalStatus === 'PASS'
          ? 'INSTALL-01 PASS: packaged Desktop install, real frozen RC upgrade, real session/organization/messaging store survival, snapshot-restore rollback, two-axis version refusal, and cross-host alpha.1 -> alpha.2 upgrade/rollback all verified.'
          : `ADR-0014 Slice 1 + Desktop runtime apiRange refusal + real store seeding + cross-host upgrade/rollback (crossHostVerified=${crossHostVerified}, rollback=${crossHostRollbackVerified}); aggregate INSTALL-01 remains NOT_VERIFIED pending: ${remainingChecks.join('; ')}.`,
    })
    console.log(`[test:install] ${finalStatus} (crossHostUpgrade=${crossHostVerified}, crossHostRollback=${crossHostRollbackVerified}, hostEngineInstallRefusedByHost=${hostInstallProbe.refusedByHost}, storeUpgrade=${storeUpgReport.ok}, storeRollback=${storeRbReport.ok}). Evidence: ${dir}`)
    process.exitCode = finalStatus === 'PASS' ? 0 : 3
  } catch (err) {
    const safeDiagnostic = formatFailureDiagnostic(err, currentStage)
    const { dir } = writeEvidence({
      requirement: 'R08',
      test: 'INSTALL-01',
      status: 'FAIL',
      mode: 'real',
      command,
      actual: { error: safeDiagnostic, stage: currentStage, steps: trace },
      trace,
      notes: `INSTALL-01 failed at ${safeDiagnostic}`,
    })
    console.error(`[test:install] FAIL: ${safeDiagnostic}\nEvidence: ${dir}`)
    process.exitCode = 1
  } finally {
    if (registry) await registry.close()
    if (process.env.KEEP_DSH_TMP !== '1') {
      rmSync(workDir, { recursive: true, force: true })
    }
  }
}

await main()
