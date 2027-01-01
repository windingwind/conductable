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
  parseDevToolsReadyLine,
  restoreProfileSnapshot,
  seedUserProfileData,
  snapshotProfileState,
  verifyEffectiveIsolation,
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
      throw new Error(`Packaged Desktop exited while waiting for ${filePath} (code=${child.exitCode}, signal=${child.signalCode})`)
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`Timed out waiting for packaged Desktop to initialize ${filePath}`)
}

async function bootDesktopAndVerify({ executable, workDir, dshHome, userDataDir, env, waitForProfileDir }) {
  verifyEffectiveIsolation({ workDir, dshHome, userDataDir, env })
  const logsDir = join(dshHome, 'logs')
  const beforeLogs = new Set(existsSync(logsDir) ? readdirSync(logsDir) : [])
  const spec = buildDesktopLaunchSpec({ executable, userDataDir, dshHome, env })
  const child = spawn(spec.command, spec.args, {
    cwd: workDir,
    env: spec.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  })

  let stderrTail = ''
  const lines = createInterface({ input: child.stderr })
  try {
    const devToolsUrl = await new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        rejectPromise(new Error(`Timed out waiting for packaged Desktop DevTools ready. stderr=${stderrTail.slice(-400)}`))
      }, 45_000)
      lines.on('line', (line) => {
        stderrTail = `${stderrTail}\n${line}`.slice(-2000)
        const ws = parseDevToolsReadyLine(line)
        if (ws) { clearTimeout(timer); resolvePromise(ws) }
      })
      child.once('error', (err) => { clearTimeout(timer); rejectPromise(err) })
      child.once('exit', (code, signal) => {
        clearTimeout(timer)
        rejectPromise(new Error(`Packaged Desktop exited before ready (code=${code}, signal=${signal}). stderr=${stderrTail.slice(-400)}`))
      })
    })
    if (waitForProfileDir) {
      await waitForFile(join(waitForProfileDir, 'package.json'), 30_000, child)
    } else {
      await new Promise((r) => setTimeout(r, 2_000))
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Packaged Desktop exited shortly after ready (code=${child.exitCode}, signal=${child.signalCode})`)
    }
    const userDataPopulated = readdirSync(userDataDir).length > 0
    if (!userDataPopulated) {
      throw new Error('Packaged Desktop did not write to isolated --user-data-dir (isolation unconfirmed)')
    }
    const afterLogs = existsSync(logsDir)
      ? readdirSync(logsDir).filter((f) => f.startsWith('startup-') && !beforeLogs.has(f))
      : []
    if (afterLogs.length > 0) throw new Error(`Fatal startup logs emitted: ${afterLogs.join(', ')}`)
    return { devToolsReady: Boolean(devToolsUrl), userDataPopulated }
  } finally {
    lines.close()
    await stopProcessGroup(child)
  }
}

function readProfileDependencies(dshHome, profile) {
  const pkgPath = join(dshHome, 'profiles', profile, 'package.json')
  if (!existsSync(pkgPath)) return {}
  return JSON.parse(readFileSync(pkgPath, 'utf8')).dependencies ?? {}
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
      notes: `Packaged DSH Desktop not found at ${appPath}`,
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
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(userDataDir, { recursive: true })

  const packagesArgIdx = process.argv.indexOf('--packages-dir')
  const packagesDir = packagesArgIdx >= 0 && process.argv[packagesArgIdx + 1]
    ? resolve(process.argv[packagesArgIdx + 1])
    : join(REPO_ROOT, 'artifacts', 'packages', `install-01-${stamp}`)

  const trace = []
  let registry = null
  try {
    const desktopApp = verifyPackagedDesktopApp(appPath)
    trace.push({ step: 'verify-desktop-app', version: desktopApp.version, teamId: desktopApp.teamId })

    if (packagesArgIdx < 0) {
      execFileSync(process.execPath, [join(REPO_ROOT, 'scripts', 'pack-all.mjs'), `install-01-${stamp}`], {
        cwd: REPO_ROOT,
        stdio: 'pipe',
      })
    }
    const packManifest = verifyPackManifest(packagesDir)
    trace.push({ step: 'pack', packageCount: packManifest.packages.length, sha256Verified: true })

    registry = await startStagingRegistry(packagesDir, packManifest, workDir)
    writeFileSync(npmrcPath, `@conductable:registry=${registry.url}\n`, 'utf8')
    const env = buildIsolatedEnv(dshHome, npmrcPath)
    verifyEffectiveIsolation({ workDir, dshHome, userDataDir, env })

    const dshVersion = (await runDsh(desktopApp.dshCli, env, ['--version'])).stdout.trim()
    const pnpmVersion = detectPnpmVersion()
    const profileDir = join(dshHome, 'profiles', PROFILE)

    // 0. First-launch packaged Desktop once to initialize the clean `desktop` profile
    const initBoot = await bootDesktopAndVerify({
      executable: desktopApp.executable,
      workDir,
      dshHome,
      userDataDir,
      env,
      waitForProfileDir: profileDir,
    })
    trace.push({ step: 'init-desktop-profile', ...initBoot })

    // 1. Clean install of @conductable/bundle@0.0.0 + independent @conductable/example-provider@0.0.0
    await runDsh(desktopApp.dshCli, env, ['plugin', '--profile', PROFILE, 'add', `@conductable/bundle@${BASE_VERSION}`])
    await runDsh(desktopApp.dshCli, env, ['plugin', '--profile', PROFILE, 'add', `@conductable/example-provider@${BASE_VERSION}`])
    const baseDeps = readProfileDependencies(dshHome, PROFILE)
    if (!baseDeps['@conductable/bundle'] || !baseDeps['@conductable/example-provider']) {
      throw new Error(`Missing conductable dependencies in desktop profile package.json: ${Object.keys(baseDeps).join(', ')}`)
    }
    const baseBundleVer = readInstalledVersion(dshHome, PROFILE, '@conductable/bundle')
    const baseExVer = readInstalledVersion(dshHome, PROFILE, '@conductable/example-provider')
    if (baseBundleVer !== BASE_VERSION || baseExVer !== BASE_VERSION) {
      throw new Error(`Base install version mismatch: bundle=${baseBundleVer}, example=${baseExVer}`)
    }
    const bootBase = await bootDesktopAndVerify({ executable: desktopApp.executable, workDir, dshHome, userDataDir, env })
    seedUserProfileData({ profileDir, markerKey: SEED_KEY, markerValue: SEED_BASE_VALUE })
    const snap = snapshotProfileState({ profileDir, snapshotDir })
    trace.push({ step: 'install-and-seed', bundleVersion: baseBundleVer, exampleVersion: baseExVer, ...bootBase, snapshottedFiles: snap.files.length })

    // 2. Upgrade 0.0.0 -> 0.0.1 and verify user data + packaged Desktop boot survive
    verifyEffectiveIsolation({ workDir, dshHome, userDataDir, env })
    await runDsh(desktopApp.dshCli, env, [
      'plugin', '--profile', PROFILE, 'add',
      `@conductable/bundle@${UPGRADE_VERSION}`,
      `@conductable/example-provider@${UPGRADE_VERSION}`,
    ])
    const upgBundleVer = readInstalledVersion(dshHome, PROFILE, '@conductable/bundle')
    const upgExVer = readInstalledVersion(dshHome, PROFILE, '@conductable/example-provider')
    if (upgBundleVer !== UPGRADE_VERSION || upgExVer !== UPGRADE_VERSION) {
      throw new Error(`Upgrade version mismatch: bundle=${upgBundleVer}, example=${upgExVer}`)
    }
    const bootUpg = await bootDesktopAndVerify({ executable: desktopApp.executable, workDir, dshHome, userDataDir, env })
    const upgData = verifyUserProfileData({ profileDir, markerKey: SEED_KEY, markerValue: SEED_BASE_VALUE })
    if (!upgData.ok) throw new Error(`Seeded user data did not survive upgrade: ${JSON.stringify(upgData)}`)
    trace.push({ step: 'upgrade', bundleVersion: upgBundleVer, exampleVersion: upgExVer, ...bootUpg, userDataSurvived: upgData.ok })

    // 3. Simulate post-upgrade state mutation, then rollback 0.0.1 -> 0.0.0 + snapshot restore
    verifyEffectiveIsolation({ workDir, dshHome, userDataDir, env })
    seedUserProfileData({ profileDir, markerKey: SEED_KEY, markerValue: SEED_MUTATED_VALUE })
    await runDsh(desktopApp.dshCli, env, [
      'plugin', '--profile', PROFILE, 'add',
      `@conductable/bundle@${BASE_VERSION}`,
      `@conductable/example-provider@${BASE_VERSION}`,
    ])
    restoreProfileSnapshot({ profileDir, snapshotDir })
    const rbBundleVer = readInstalledVersion(dshHome, PROFILE, '@conductable/bundle')
    const rbExVer = readInstalledVersion(dshHome, PROFILE, '@conductable/example-provider')
    if (rbBundleVer !== BASE_VERSION || rbExVer !== BASE_VERSION) {
      throw new Error(`Rollback version mismatch: bundle=${rbBundleVer}, example=${rbExVer}`)
    }
    const bootRb = await bootDesktopAndVerify({ executable: desktopApp.executable, workDir, dshHome, userDataDir, env })
    const rbData = verifyUserProfileData({ profileDir, markerKey: SEED_KEY, markerValue: SEED_BASE_VALUE })
    if (!rbData.ok) throw new Error(`Rollback did not restore pre-upgrade user data: ${JSON.stringify(rbData)}`)
    trace.push({ step: 'rollback', bundleVersion: rbBundleVer, exampleVersion: rbExVer, ...bootRb, userDataRestored: rbData.ok })

    // 4. Uninstall and reinstall independent example plugin without losing user data
    verifyEffectiveIsolation({ workDir, dshHome, userDataDir, env })
    await runDsh(desktopApp.dshCli, env, ['plugin', '--profile', PROFILE, 'remove', '@conductable/example-provider'])
    const afterRemoveDeps = readProfileDependencies(dshHome, PROFILE)
    if (afterRemoveDeps['@conductable/example-provider']) {
      throw new Error('@conductable/example-provider still present in desktop profile package.json after remove')
    }
    if (!afterRemoveDeps['@conductable/bundle']) {
      throw new Error('@conductable/bundle unexpectedly removed when uninstalling example-provider')
    }
    const afterRemoveData = verifyUserProfileData({ profileDir, markerKey: SEED_KEY, markerValue: SEED_BASE_VALUE })
    if (!afterRemoveData.ok) throw new Error('Uninstalling example plugin disturbed seeded user data')
    await runDsh(desktopApp.dshCli, env, ['plugin', '--profile', PROFILE, 'add', `@conductable/example-provider@${BASE_VERSION}`])
    const readdedDeps = readProfileDependencies(dshHome, PROFILE)
    if (!readdedDeps['@conductable/example-provider']) {
      throw new Error('@conductable/example-provider missing from desktop profile package.json after reinstall')
    }
    trace.push({ step: 'uninstall-reinstall', exampleReinstalled: true, userDataIntact: afterRemoveData.ok })

    const { dir } = writeEvidence({
      requirement: 'R08',
      test: 'INSTALL-01',
      status: 'PASS',
      mode: 'real',
      command,
      versions: { dshDesktop: desktopApp.version, dshCli: dshVersion, teamId: desktopApp.teamId, pnpm: pnpmVersion, node: process.version },
      expected: {
        desktopAppVerified: true,
        packVerified: true,
        installVersion: BASE_VERSION,
        upgradeVersion: UPGRADE_VERSION,
        rollbackVersion: BASE_VERSION,
        userDataSurvivedUpgrade: true,
        userDataRestoredOnRollback: true,
        exampleUninstallReinstall: true,
      },
      actual: { steps: trace },
      trace,
      notes: 'ADR-0014 Slice 1: verified packaged DSH Desktop (.app signature/version, isolated DSH_HOME + --user-data-dir) across pack -> install -> seed -> upgrade -> rollback -> uninstall/reinstall.',
    })
    console.log(`[test:install] PASS. Evidence: ${dir}`)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const { dir } = writeEvidence({
      requirement: 'R08',
      test: 'INSTALL-01',
      status: 'FAIL',
      mode: 'real',
      command,
      actual: { error: message, steps: trace },
      trace,
      notes: `INSTALL-01 failed: ${message}`,
    })
    console.error(`[test:install] FAIL: ${message}\nEvidence: ${dir}`)
    process.exitCode = 1
  } finally {
    if (registry) await registry.close()
    if (process.env.KEEP_DSH_TMP !== '1') {
      rmSync(workDir, { recursive: true, force: true })
    }
  }
}

await main()
