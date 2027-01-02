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
import { parse as parseYaml } from 'yaml'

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
 * Parses `dsh --dump-config` YAML output into exact `{ id, name }` plugin entries.
 * Handles DSH's `!!js` custom scalar tags and accepts either a top-level YAML sequence or
 * `{ plugins: [...] }`.
 * @param {string} dumpStdout
 * @returns {Array<{ id: string, name: string }>}
 */
export function parseDumpConfigPluginEntries(dumpStdout) {
  const parsed = parseYaml(dumpStdout, {
    customTags: [
      {
        tag: 'tag:yaml.org,2002:js',
        resolve(str) {
          return str
        },
      },
    ],
  })
  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray(/** @type {{ plugins?: unknown }} */ (parsed).plugins)
      ? /** @type {{ plugins: unknown[] }} */ (parsed).plugins
      : []
  /** @type {Array<{ id: string, name: string }>} */
  const entries = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const rec = /** @type {Record<string, unknown>} */ (item)
    if (typeof rec['id'] === 'string' && typeof rec['name'] === 'string') {
      entries.push({ id: rec['id'], name: rec['name'] })
    }
  }
  return entries
}

/**
 * Verifies that every expected `{ id, name }` plugin pair appears as an exact entry in `entries`.
 * Intentionally disabled channel plugins remain eligible for configuration verification.
 * @param {ReadonlyArray<{ id: string, name: string }>} entries
 * @param {ReadonlyArray<{ id: string, name: string }>} expected
 */
export function assertExactConfiguredPlugins(entries, expected) {
  const missing = expected.filter(
    (exp) => !entries.some((actual) => actual.id === exp.id && actual.name === exp.name),
  )
  if (missing.length > 0) {
    throw new Error(
      `dsh --dump-config missing exact configured plugin entries: ${missing.map((m) => `${m.id} (${m.name})`).join(', ')}`,
    )
  }
}

/**
 * Runs `dsh plugin add` + `dsh --dump-config` for a single clean profile and verifies exact
 * `{ id, name }` configured plugin entries (configuration verification, distinct from runtime
 * activation covered by host/install suites).
 * @param {{
 *   dshCli: string,
 *   profile: string,
 *   tarballPaths: readonly string[],
 *   expectedPlugins: ReadonlyArray<{ id: string, name: string }>,
 *   env: Record<string, string>,
 * }} opts
 */
async function installAndDumpProfile(opts) {
  try {
    await execFileAsync(
      opts.dshCli,
      ['plugin', '--profile', opts.profile, 'add', ...opts.tarballPaths],
      { env: opts.env, encoding: 'utf8', timeout: 180_000, maxBuffer: 16 * 1024 * 1024 },
    )
  } catch (err) {
    const e = /** @type {{ code?: unknown, stdout?: string, stderr?: string, message?: string }} */ (err)
    throw new Error(
      `dsh plugin add failed for profile ${opts.profile} (code ${String(e.code ?? 'unknown')}):\n${e.stdout ?? ''}\n${e.stderr ?? e.message ?? ''}`,
      { cause: err },
    )
  }

  let dumpStdout = ''
  try {
    const dumpRes = await execFileAsync(
      opts.dshCli,
      ['--profile', opts.profile, '--dump-config'],
      { env: opts.env, encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
    )
    dumpStdout = dumpRes.stdout
  } catch (err) {
    const e = /** @type {{ code?: unknown, stdout?: string, stderr?: string, message?: string }} */ (err)
    throw new Error(
      `dsh --dump-config failed for profile ${opts.profile} (code ${String(e.code ?? 'unknown')}):\n${e.stdout ?? ''}\n${e.stderr ?? e.message ?? ''}`,
      { cause: err },
    )
  }

  const entries = parseDumpConfigPluginEntries(dumpStdout)
  assertExactConfiguredPlugins(entries, opts.expectedPlugins)
  return entries
}

/**
 * Installs standalone DSH plugin tarballs into a clean disposable profile WITHOUT `@conductable/bundle`
 * AND installs `@conductable/bundle` separately into its own clean profile, verifying exact
 * `{ id, name }` configured plugin entries in `dsh --dump-config` for both.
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

    const standalonePlugins = opts.packedPackages.filter(
      (p) => p.isPlugin && !CONFIG_ONLY_PLUGIN_PACKAGES.has(p.name),
    )
    const bundlePackages = opts.packedPackages.filter(
      (p) => p.isPlugin && CONFIG_ONLY_PLUGIN_PACKAGES.has(p.name),
    )
    const expectedStandalone = standalonePlugins.map((p) => ({
      id: `conductable-${p.name.slice('@conductable/'.length)}`,
      name: p.name,
    }))

    // 1. Standalone profile (NO @conductable/bundle): proves each plugin's own cordis.patch.yml configures its exact (id, name).
    await installAndDumpProfile({
      dshCli: opts.dshCli,
      profile: 'r1-standalone-check',
      tarballPaths: standalonePlugins.map((p) => p.tarballPath),
      expectedPlugins: expectedStandalone,
      env,
    })

    // 2. Bundle profile (@conductable/bundle only): proves the bundle resolves and configures all expected plugins.
    if (bundlePackages.length > 0) {
      await installAndDumpProfile({
        dshCli: opts.dshCli,
        profile: 'r1-bundle-check',
        tarballPaths: bundlePackages.map((p) => p.tarballPath),
        expectedPlugins: expectedStandalone,
        env,
      })
    }

    return {
      profiles: bundlePackages.length > 0 ? ['r1-standalone-check', 'r1-bundle-check'] : ['r1-standalone-check'],
      installedTarballCount: standalonePlugins.length + bundlePackages.length,
      configuredPlugins: expectedStandalone,
      verificationScope: 'configuration',
    }
  } finally {
    await registry.close()
  }
}

/**
 * Runs the DSH local-tarball configuration check when `dshCli` is available, or returns an
 * explicit `NOT_VERIFIED` status (never `PASS`) when the DSH CLI binary is absent.
 * @param {{
 *   dshCli: string | null,
 *   packedPackages: ReadonlyArray<{ name: string, version: string, isPlugin: boolean, tarballPath: string, tarballName: string }>,
 *   workDir: string,
 * }} opts
 */
export async function runDshTarballInstallCheck(opts) {
  if (!opts.dshCli) {
    return {
      status: 'NOT_VERIFIED',
      verificationScope: 'configuration',
      reason: 'dsh CLI binary not installed on this runner',
    }
  }
  const res = await installAndVerifyTarballsInDshProfile({
    dshCli: opts.dshCli,
    packedPackages: opts.packedPackages,
    workDir: opts.workDir,
  })
  return {
    status: 'PASS',
    ...res,
  }
}
