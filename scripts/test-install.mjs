/**
 * INSTALL-01 (R08): Clean-profile pack -> install -> upgrade -> rollback gate on the unmodified
 * packaged DSH host in an isolated `DSH_HOME` under `artifacts/tmp/`.
 *
 * Never reads or copies `~/.dsh`, `~/.codex`, or `~/.claude`. Frozen packed tarballs from
 * `pack:all` are served over a disposable loopback npm registry (`@conductable:registry`) so
 * inter-package dependencies resolve strictly from packed artifacts, never workspace links.
 */
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { writeEvidence } from './lib/evidence.mjs'

const execFileAsync = promisify(execFile)
const REPO_ROOT = resolve(import.meta.dirname, '..')
const DEFAULT_DSH_APP = '/Applications/DeepSeek Harness.app'
const PROFILE = 'web'
const BASE_VERSION = '0.0.0'
const UPGRADE_VERSION = '0.0.1'
const READY_RE = /dsh web:\s+(https?:\/\/\S+)/
const SAFE_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'LANG', 'LC_ALL', 'TMPDIR', 'TZ', 'COREPACK_HOME', 'XDG_CACHE_HOME']

function resolveDshCli() {
  const appPath = process.env.DSH_APP ?? DEFAULT_DSH_APP
  return process.env.DSH_CLI ?? join(appPath, 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh')
}

function assertIsolatedHome(targetDir) {
  const realTarget = existsSync(targetDir) ? realpathSync(targetDir) : resolve(targetDir)
  for (const name of ['.dsh', '.codex', '.claude']) {
    const forbidden = resolve(homedir(), name)
    if (realTarget === forbidden || realTarget.startsWith(forbidden + sep)) {
      throw new Error(`Refusing owner home directory "${forbidden}" for isolated INSTALL-01 run`)
    }
  }
}

function buildIsolatedEnv(dshHome, npmrcPath) {
  assertIsolatedHome(dshHome)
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

async function bootAndVerify(dshCli, env, dshHome, profile) {
  const logsDir = join(dshHome, 'logs')
  const beforeLogs = new Set(existsSync(logsDir) ? readdirSync(logsDir) : [])
  const child = spawn(dshCli, ['--profile', profile, '--no-open', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  const baseUrl = await new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      rejectPromise(new Error(`Timed out waiting for DSH boot (${profile}). stderr=${stderr.slice(-400)}`))
    }, 30_000)
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
      const match = stdout.match(READY_RE)
      if (match) { clearTimeout(timer); resolvePromise(match[1]) }
    })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.once('exit', (code) => {
      clearTimeout(timer)
      rejectPromise(new Error(`DSH exited before ready (code=${code}). stderr=${stderr.slice(-400)}`))
    })
  })

  const res = await fetch(baseUrl)
  if (res.status < 200 || res.status >= 500) {
    child.kill('SIGTERM')
    throw new Error(`Unexpected HTTP status ${res.status} from booted DSH host`)
  }
  await new Promise((resolvePromise) => {
    child.once('exit', () => resolvePromise())
    child.kill('SIGTERM')
    setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL') }, 5_000).unref()
  })
  const afterLogs = existsSync(logsDir) ? readdirSync(logsDir).filter((f) => f.startsWith('startup-') && !beforeLogs.has(f)) : []
  if (afterLogs.length > 0) throw new Error(`Fatal startup logs emitted: ${afterLogs.join(', ')}`)
  const pendingWarnings = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.includes('pending (waiting for service:'))
  return { httpStatus: res.status, pendingWarnings }
}

function readInstalledVersion(dshHome, profile, pkgName) {
  const pkgPath = join(dshHome, 'profiles', profile, 'node_modules', ...pkgName.split('/'), 'package.json')
  if (!existsSync(pkgPath)) return null
  return JSON.parse(readFileSync(pkgPath, 'utf8')).version
}

async function main() {
  const dshCli = resolveDshCli()
  const command = 'pnpm test:install'
  if (!existsSync(dshCli)) {
    const { dir } = writeEvidence({
      requirement: 'R08',
      test: 'INSTALL-01',
      status: 'NOT_VERIFIED',
      mode: 'real',
      command,
      notes: `Packaged DSH CLI not found at ${dshCli}`,
    })
    console.error(`[test:install] NOT_VERIFIED. Evidence: ${dir}`)
    process.exit(3)
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const tmpBase = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(tmpBase, { recursive: true })
  const workDir = mkdtempSync(join(tmpBase, `install-01-${stamp}-`))
  const dshHome = join(workDir, 'dsh-home')
  const npmrcPath = join(workDir, 'staging.npmrc')
  mkdirSync(dshHome, { recursive: true })

  const packagesArgIdx = process.argv.indexOf('--packages-dir')
  const packagesDir = packagesArgIdx >= 0 && process.argv[packagesArgIdx + 1]
    ? resolve(process.argv[packagesArgIdx + 1])
    : join(REPO_ROOT, 'artifacts', 'packages', `install-01-${stamp}`)

  const trace = []
  let registry = null
  try {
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

    const dshVersion = (await runDsh(dshCli, env, ['--version'])).stdout.trim()
    const pnpmVersion = execFileSync('pnpm', ['--version'], { encoding: 'utf8' }).trim()

    // 1. Clean install of @conductable/bundle@0.0.0 + independent @conductable/example-provider@0.0.0
    await runDsh(dshCli, env, ['plugin', '--profile', PROFILE, 'add', `@conductable/bundle@${BASE_VERSION}`])
    const dumpBase = (await runDsh(dshCli, env, ['--profile', PROFILE, '--dump-config'])).stdout
    for (const expectedId of ['conductable-session', 'conductable-provider-dsh', 'conductable-organization', 'conductable-messaging']) {
      if (!dumpBase.includes(expectedId)) throw new Error(`Missing ${expectedId} in --dump-config after bundle install`)
    }
    const bootBase = await bootAndVerify(dshCli, env, dshHome, PROFILE)
    await runDsh(dshCli, env, ['plugin', '--profile', PROFILE, 'add', `@conductable/example-provider@${BASE_VERSION}`])
    const dumpWithEx = (await runDsh(dshCli, env, ['--profile', PROFILE, '--dump-config'])).stdout
    if (!dumpWithEx.includes('conductable-example-provider')) {
      throw new Error('Missing conductable-example-provider in --dump-config after install')
    }
    const baseBundleVer = readInstalledVersion(dshHome, PROFILE, '@conductable/bundle')
    const baseExVer = readInstalledVersion(dshHome, PROFILE, '@conductable/example-provider')
    if (baseBundleVer !== BASE_VERSION || baseExVer !== BASE_VERSION) {
      throw new Error(`Base install version mismatch: bundle=${baseBundleVer}, example=${baseExVer}`)
    }
    trace.push({ step: 'install', bundleVersion: baseBundleVer, exampleVersion: baseExVer, bootHttpStatus: bootBase.httpStatus, pendingWarnings: bootBase.pendingWarnings })

    // 2. Upgrade 0.0.0 -> 0.0.1
    await runDsh(dshCli, env, [
      'plugin', '--profile', PROFILE, 'add',
      `@conductable/bundle@${UPGRADE_VERSION}`,
      `@conductable/example-provider@${UPGRADE_VERSION}`,
    ])
    const upgBundleVer = readInstalledVersion(dshHome, PROFILE, '@conductable/bundle')
    const upgExVer = readInstalledVersion(dshHome, PROFILE, '@conductable/example-provider')
    if (upgBundleVer !== UPGRADE_VERSION || upgExVer !== UPGRADE_VERSION) {
      throw new Error(`Upgrade version mismatch: bundle=${upgBundleVer}, example=${upgExVer}`)
    }
    const bootUpg = await bootAndVerify(dshCli, env, dshHome, PROFILE)
    trace.push({ step: 'upgrade', bundleVersion: upgBundleVer, exampleVersion: upgExVer, bootHttpStatus: bootUpg.httpStatus })

    // 3. Rollback 0.0.1 -> 0.0.0
    await runDsh(dshCli, env, [
      'plugin', '--profile', PROFILE, 'add',
      `@conductable/bundle@${BASE_VERSION}`,
      `@conductable/example-provider@${BASE_VERSION}`,
    ])
    const rbBundleVer = readInstalledVersion(dshHome, PROFILE, '@conductable/bundle')
    const rbExVer = readInstalledVersion(dshHome, PROFILE, '@conductable/example-provider')
    if (rbBundleVer !== BASE_VERSION || rbExVer !== BASE_VERSION) {
      throw new Error(`Rollback version mismatch: bundle=${rbBundleVer}, example=${rbExVer}`)
    }
    const bootRb = await bootAndVerify(dshCli, env, dshHome, PROFILE)
    trace.push({ step: 'rollback', bundleVersion: rbBundleVer, exampleVersion: rbExVer, bootHttpStatus: bootRb.httpStatus })

    // 4. Uninstall and reinstall independent example plugin
    await runDsh(dshCli, env, ['plugin', '--profile', PROFILE, 'remove', '@conductable/example-provider'])
    const dumpRemoved = (await runDsh(dshCli, env, ['--profile', PROFILE, '--dump-config'])).stdout
    if (dumpRemoved.includes('conductable-example-provider')) {
      throw new Error('conductable-example-provider still present in --dump-config after remove')
    }
    await runDsh(dshCli, env, ['plugin', '--profile', PROFILE, 'add', `@conductable/example-provider@${BASE_VERSION}`])
    const dumpReadded = (await runDsh(dshCli, env, ['--profile', PROFILE, '--dump-config'])).stdout
    if (!dumpReadded.includes('conductable-example-provider')) {
      throw new Error('conductable-example-provider missing after reinstall')
    }
    trace.push({ step: 'uninstall-reinstall', exampleReinstalled: true })

    const { dir } = writeEvidence({
      requirement: 'R08',
      test: 'INSTALL-01',
      status: 'PASS',
      mode: 'real',
      command,
      versions: { dsh: dshVersion, pnpm: pnpmVersion, node: process.version },
      expected: {
        packVerified: true,
        installVersion: BASE_VERSION,
        upgradeVersion: UPGRADE_VERSION,
        rollbackVersion: BASE_VERSION,
        exampleUninstallReinstall: true,
      },
      actual: { steps: trace },
      trace,
      notes: 'Clean-profile pack -> install -> upgrade -> rollback -> uninstall/reinstall on packaged DSH host in isolated DSH_HOME.',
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
