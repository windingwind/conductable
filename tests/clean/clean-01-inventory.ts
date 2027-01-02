/**
 * CLEAN-01 Step 9 provenance collector: host, bundled runtime, Conductable commit,
 * provider CLI versions (read-only `--version`, strictly honoring D309), and packed
 * workspace plugin tarball SHA-256 hashes.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { conductableCommit, isGitDirty } from '../../scripts/lib/evidence.mjs'

const execFileAsync = promisify(execFile)
const REPO_ROOT = resolve(import.meta.dirname, '../..')
const SAFE_VERSION_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'TZ'] as const

export interface PackedArtifactHashEntry {
  readonly name: string
  readonly version: string
  readonly file: string
  readonly sha256: string
}

export interface Clean01ArtifactInventory {
  readonly conductableCommit: string | null
  readonly gitDirty: boolean | null
  readonly toolchain: { readonly node: string; readonly pnpm: string | null }
  readonly host: {
    readonly packagedAppAvailable: boolean
    readonly version: string | null
    readonly teamId: string | null
    readonly bundledRuntime: Readonly<Record<string, unknown>> | null
  }
  readonly providers: {
    readonly dshCliVersion: string | null
    readonly codexCliVersion: string | null
    readonly claudeCliVersion: string | null
  }
  readonly pluginArtifacts: readonly PackedArtifactHashEntry[]
}

export interface VerifiedPackagedAppMeta {
  readonly appPath: string
  readonly executable: string
  readonly dshCli: string
  readonly version: string
  readonly teamId: string
}

function buildSanitizedVersionEnv(): Record<string, string> {
  const env: Record<string, string> = { DSH_TELEMETRY_DISABLED: '1' }
  for (const key of SAFE_VERSION_ENV_KEYS) {
    const val = process.env[key]
    if (val !== undefined) env[key] = val
  }
  return env
}

async function queryCliVersion(bin: string, args: readonly string[] = ['--version']): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(bin, [...args], {
      env: buildSanitizedVersionEnv(),
      encoding: 'utf8',
      timeout: 15_000,
    })
    const line = stdout.trim().split('\n')[0]?.trim()
    return line && line.length > 0 ? line : null
  } catch {
    return null
  }
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

/**
 * Collects SHA-256 hashes of all 15 workspace plugin tarballs (`packages/*`).
 * Uses `packagesDir/manifest.json` when supplied (verifying each tarball's SHA-256 on disk),
 * or packs `packages/*` into a disposable directory under `artifacts/tmp/` and cleans it up.
 */
export async function collectPackedPluginArtifacts(
  packagesDir?: string,
): Promise<readonly PackedArtifactHashEntry[]> {
  if (packagesDir) {
    const manifestPath = join(packagesDir, 'manifest.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      packages?: Array<{ name: string; version: string; dir?: string; file: string; sha256: string }>
    }
    const entries = (manifest.packages ?? []).filter((p) => !p.dir || p.dir.startsWith('packages/'))
    return entries
      .map((entry) => {
        const actual = sha256File(join(packagesDir, entry.file))
        if (actual !== entry.sha256) {
          throw new Error(`SHA-256 mismatch for ${entry.file}: expected ${entry.sha256}, got ${actual}`)
        }
        return { name: entry.name, version: entry.version, file: entry.file, sha256: actual }
      })
      .toSorted((a, b) => a.name.localeCompare(b.name))
  }

  const tmpBase = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(tmpBase, { recursive: true })
  const scratchDir = mkdtempSync(join(tmpBase, 'clean-01-pack-'))
  try {
    const pkgDirs = readdirSync(join(REPO_ROOT, 'packages'))
      .map((d) => join(REPO_ROOT, 'packages', d))
      .filter((d) => existsSync(join(d, 'package.json')))
      .toSorted()
    const results: PackedArtifactHashEntry[] = []
    for (const dir of pkgDirs) {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
        name: string
        version: string
      }
      const { stdout } = await execFileAsync(
        'pnpm',
        ['pack', '--pack-destination', scratchDir, '--json'],
        { cwd: dir, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 },
      )
      const parsed = JSON.parse(stdout) as { filename?: string }
      if (!parsed.filename) {
        throw new Error(`pnpm pack did not return filename for ${pkg.name}`)
      }
      const tarballPath = parsed.filename.startsWith('/') ? parsed.filename : join(scratchDir, parsed.filename)
      const file = tarballPath.split('/').pop() ?? parsed.filename
      results.push({ name: pkg.name, version: pkg.version, file, sha256: sha256File(tarballPath) })
    }
    return results.toSorted((a, b) => a.name.localeCompare(b.name))
  } finally {
    rmSync(scratchDir, { recursive: true, force: true })
  }
}

/** Collects Step 9 host, toolchain, provider CLI, commit, and packed plugin artifact metadata. */
export async function collectClean01Inventory(
  verifiedApp: VerifiedPackagedAppMeta | null,
  packagesDir?: string,
): Promise<Clean01ArtifactInventory> {
  let bundledRuntime: Readonly<Record<string, unknown>> | null = null
  if (verifiedApp) {
    const runtimeVersionsPath = join(verifiedApp.appPath, 'Contents', 'Resources', 'runtime', 'versions.json')
    if (existsSync(runtimeVersionsPath)) {
      bundledRuntime = JSON.parse(readFileSync(runtimeVersionsPath, 'utf8')) as Record<string, unknown>
    }
  }

  const [pnpmVersion, dshCliVersion, codexCliVersion, claudeCliVersion, pluginArtifacts] = await Promise.all([
    queryCliVersion('corepack', ['pnpm', '--version']).then((v) => v ?? queryCliVersion('pnpm')),
    verifiedApp ? queryCliVersion(verifiedApp.dshCli) : queryCliVersion('dsh'),
    queryCliVersion('codex'),
    queryCliVersion('claude'),
    collectPackedPluginArtifacts(packagesDir),
  ])

  return {
    conductableCommit: conductableCommit(REPO_ROOT),
    gitDirty: isGitDirty(REPO_ROOT),
    toolchain: { node: process.version, pnpm: pnpmVersion },
    host: {
      packagedAppAvailable: verifiedApp !== null,
      version: verifiedApp?.version ?? null,
      teamId: verifiedApp?.teamId ?? null,
      bundledRuntime,
    },
    providers: { dshCliVersion, codexCliVersion, claudeCliVersion },
    pluginArtifacts,
  }
}
