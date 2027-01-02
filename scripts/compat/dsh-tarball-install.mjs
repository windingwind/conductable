/**
 * Disposable DSH profile local-tarball installer for R1 distribution readiness (`ADR-0014`).
 *
 * Serves packed `@conductable/*` tarballs over a loopback HTTP registry (for transitive
 * `@conductable/*` dependencies), installs all packed DSH plugin tarballs via
 * `dsh plugin --profile <name> add <local-tarballs...>` into an isolated `DSH_HOME` under
 * `artifacts/tmp/`, and verifies `dsh --profile <name> --dump-config` loads every plugin.
 */
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const DEFAULT_DSH_CLI_APP = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
const CONFIG_ONLY_PLUGIN_PACKAGES = new Set(['@conductable/bundle'])
const SAFE_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'TZ',
  'COREPACK_HOME',
  'XDG_CACHE_HOME',
]

/** Resolves the local DSH CLI binary path, or returns `null` when DSH is not installed. */
export function resolveDshCliBinary() {
  const envBin = process.env['CONDUCTABLE_DSH_CLI']?.trim()
  if (envBin && existsSync(envBin)) return envBin
  if (existsSync(DEFAULT_DSH_CLI_APP)) return DEFAULT_DSH_CLI_APP
  const which = spawnSync('which', ['dsh'], { encoding: 'utf8' })
  if (which.status === 0 && which.stdout.trim().length > 0) {
    return which.stdout.trim()
  }
  return null
}

/**
 * Starts a disposable loopback npm registry serving the packed `@conductable/*` tarballs so
 * `dsh plugin add <local-tarball>` resolves transitive `@conductable/*` dependencies strictly
 * from the packed tarballs (never public npm or workspace links).
 * @param {ReadonlyArray<{ name: string, version: string, tarballPath: string, tarballName: string }>} packedPackages
 * @param {string} scratchBase
 */
async function startLoopbackTarballRegistry(packedPackages, scratchBase) {
  mkdirSync(scratchBase, { recursive: true })
  const byName = new Map()
  const byFile = new Map()
  for (const pkg of packedPackages) {
    const buf = readFileSync(pkg.tarballPath)
    const stageDir = mkdtempSync(join(scratchBase, 'r1-reg-pkg-'))
    let manifest
    try {
      execFileSync('tar', ['-xzf', pkg.tarballPath, '-C', stageDir, 'package/package.json'])
      manifest = JSON.parse(readFileSync(join(stageDir, 'package/package.json'), 'utf8'))
    } finally {
      rmSync(stageDir, { recursive: true, force: true })
    }
    const integrity = `sha512-${createHash('sha512').update(buf).digest('base64')}`
    const shasum = createHash('sha1').update(buf).digest('hex')
    byName.set(pkg.name, { manifest, tarballName: pkg.tarballName, integrity, shasum })
    byFile.set(pkg.tarballName, buf)
  }

  let port = 0
  const server = createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/')
    if (urlPath.startsWith('/-/tarballs/')) {
      const file = urlPath.slice('/-/tarballs/'.length)
      const buf = byFile.get(file)
      if (!buf) {
        res.writeHead(404)
        res.end('not found')
        return
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(buf.length) })
      res.end(buf)
      return
    }
    const pkgName = urlPath.replace(/^\/+/, '')
    const entry = byName.get(pkgName)
    if (!entry) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Not found' }))
      return
    }
    const ver = entry.manifest.version
    const doc = {
      name: pkgName,
      'dist-tags': { latest: ver },
      versions: {
        [ver]: {
          ...entry.manifest,
          dist: {
            tarball: `http://127.0.0.1:${port}/-/tarballs/${encodeURIComponent(entry.tarballName)}`,
            shasum: entry.shasum,
            integrity: entry.integrity,
          },
        },
      },
    }
    const body = JSON.stringify(doc)
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) })
    res.end(body)
  })

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      port = typeof addr === 'object' && addr ? addr.port : 0
      resolveListen(undefined)
    })
  })

  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => server.close(() => r(undefined))),
  }
}

/**
 * Installs every packed DSH plugin tarball into a clean disposable DSH test profile via
 * `dsh plugin --profile <name> add <local-tarballs...>` and verifies `--dump-config` loads them.
 * @param {{
 *   dshCli: string,
 *   packedPackages: ReadonlyArray<{ name: string, version: string, isPlugin: boolean, tarballPath: string, tarballName: string }>,
 *   workDir: string,
 * }} opts
 */
export async function installAndVerifyTarballsInDshProfile(opts) {
  const workDir = resolve(opts.workDir)
  mkdirSync(workDir, { recursive: true })
  const canonWork = realpathSync(workDir)
  const dshHome = join(canonWork, 'dsh-home')
  const ownerDsh = existsSync(join(homedir(), '.dsh'))
    ? realpathSync(join(homedir(), '.dsh'))
    : join(homedir(), '.dsh')
  if (dshHome === ownerDsh || dshHome.startsWith(`${ownerDsh}/`)) {
    throw new Error(`Refusing to run against owner DSH_HOME: ${dshHome}`)
  }
  mkdirSync(dshHome, { recursive: true })

  const registry = await startLoopbackTarballRegistry(opts.packedPackages, canonWork)
  try {
    const npmrcPath = join(canonWork, '.npmrc')
    writeFileSync(npmrcPath, `@conductable:registry=${registry.url}\n`, 'utf8')

    const env = {}
    for (const key of SAFE_ENV_KEYS) {
      if (process.env[key] !== undefined) env[key] = process.env[key]
    }
    env['DSH_HOME'] = dshHome
    env['DSH_TELEMETRY_DISABLED'] = '1'
    env['NPM_CONFIG_USERCONFIG'] = npmrcPath

    const pluginTarballs = opts.packedPackages.filter((p) => p.isPlugin).map((p) => p.tarballPath)
    const profile = 'r1-dist-check'

    // Async execFile keeps the Node event loop free to serve the loopback tarball registry.
    try {
      await execFileAsync(
        opts.dshCli,
        ['plugin', '--profile', profile, 'add', ...pluginTarballs],
        { env, encoding: 'utf8', timeout: 180_000, maxBuffer: 16 * 1024 * 1024 },
      )
    } catch (err) {
      const e = /** @type {{ code?: unknown, stdout?: string, stderr?: string, message?: string }} */ (err)
      throw new Error(
        `dsh plugin add failed (code ${String(e.code ?? 'unknown')}):\n${e.stdout ?? ''}\n${e.stderr ?? e.message ?? ''}`,
        { cause: err },
      )
    }

    let dumpStdout = ''
    try {
      const dumpRes = await execFileAsync(
        opts.dshCli,
        ['--profile', profile, '--dump-config'],
        { env, encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
      )
      dumpStdout = dumpRes.stdout
    } catch (err) {
      const e = /** @type {{ code?: unknown, stdout?: string, stderr?: string, message?: string }} */ (err)
      throw new Error(
        `dsh --dump-config failed (code ${String(e.code ?? 'unknown')}):\n${e.stdout ?? ''}\n${e.stderr ?? e.message ?? ''}`,
        { cause: err },
      )
    }

    const expectedPluginIds = opts.packedPackages
      .filter((p) => p.isPlugin && !CONFIG_ONLY_PLUGIN_PACKAGES.has(p.name))
      .map((p) => `conductable-${p.name.slice('@conductable/'.length)}`)
    const missingPluginIds = expectedPluginIds.filter((id) => !dumpStdout.includes(id))
    if (missingPluginIds.length > 0) {
      throw new Error(`dsh --dump-config missing installed plugin IDs: ${missingPluginIds.join(', ')}`)
    }

    return {
      profile,
      installedTarballCount: pluginTarballs.length,
      verifiedPluginIds: expectedPluginIds,
    }
  } finally {
    await registry.close()
  }
}
