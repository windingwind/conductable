/**
 * CLEAN-01 Step 9 provenance collector: host, bundled runtime, Conductable commit,
 * provider CLI versions (read-only `--version` inside an isolated temporary HOME so
 * owner `~/.dsh` / `~/.codex` / `~/.claude` are never touched), and packed workspace
 * plugin tarball SHA-256 hashes validated against the exact 15-package workspace set.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { conductableCommit, isGitDirty } from '../../scripts/lib/evidence.mjs'
import {
  CLEAN_01_REQUIRED_MANUAL_EVIDENCE,
  getClean01StepDescriptor,
  type Clean01StepResult,
} from './clean-01-steps.js'

const execFileAsync = promisify(execFile)
const REPO_ROOT = resolve(import.meta.dirname, '../..')
const SAFE_VERSION_ENV_KEYS = ['PATH', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'TZ'] as const
const SHA256_RE = /^[0-9a-f]{64}$/

/** Exact canonical set of 15 workspace packages under `packages/*`. */
export const EXPECTED_WORKSPACE_PACKAGES = [
  '@conductable/agent-tools',
  '@conductable/api-v1',
  '@conductable/bundle',
  '@conductable/channel-discord',
  '@conductable/channel-feishu',
  '@conductable/channel-telegram',
  '@conductable/conductor',
  '@conductable/coordination',
  '@conductable/messaging',
  '@conductable/organization',
  '@conductable/provider-claude',
  '@conductable/provider-codex',
  '@conductable/provider-dsh',
  '@conductable/session',
  '@conductable/ui',
] as const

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

export interface ArtifactValidationResult {
  readonly ok: boolean
  readonly code: 'OK' | 'DUPLICATE_PACKAGE' | 'MISSING_PACKAGES' | 'UNEXPECTED_PACKAGES' | 'INVALID_SHA256'
  readonly details: readonly string[]
}

/**
 * Validates that `entries` contains the exact 15 distinct workspace packages with valid
 * 64-hex SHA-256 hashes (no duplicates, no missing packages, no unexpected packages).
 */
export function validatePluginArtifactSet(
  entries: readonly PackedArtifactHashEntry[],
): ArtifactValidationResult {
  const seen = new Set<string>()
  const duplicates: string[] = []
  const badHashes: string[] = []
  for (const entry of entries) {
    if (seen.has(entry.name)) duplicates.push(entry.name)
    seen.add(entry.name)
    if (!SHA256_RE.test(entry.sha256)) badHashes.push(entry.name)
  }
  if (duplicates.length > 0) {
    return { ok: false, code: 'DUPLICATE_PACKAGE', details: duplicates.toSorted() }
  }
  if (badHashes.length > 0) {
    return { ok: false, code: 'INVALID_SHA256', details: badHashes.toSorted() }
  }
  const expected = new Set<string>(EXPECTED_WORKSPACE_PACKAGES)
  const missing = EXPECTED_WORKSPACE_PACKAGES.filter((name) => !seen.has(name))
  if (missing.length > 0) {
    return { ok: false, code: 'MISSING_PACKAGES', details: missing }
  }
  const unexpected = [...seen].filter((name) => !expected.has(name)).toSorted()
  if (unexpected.length > 0) {
    return { ok: false, code: 'UNEXPECTED_PACKAGES', details: unexpected }
  }
  return { ok: true, code: 'OK', details: [] }
}

/** Returns any missing required Step 9 version fields (empty array when all are present). */
export function findMissingRequiredVersions(inventory: Clean01ArtifactInventory): readonly string[] {
  const missing: string[] = []
  if (!inventory.conductableCommit) missing.push('conductableCommit')
  if (!inventory.host.version) missing.push('host.version')
  if (!inventory.host.teamId) missing.push('host.teamId')
  if (!inventory.toolchain.node) missing.push('toolchain.node')
  if (!inventory.toolchain.pnpm) missing.push('toolchain.pnpm')
  if (!inventory.providers.dshCliVersion) missing.push('providers.dshCliVersion')
  if (!inventory.providers.codexCliVersion) missing.push('providers.codexCliVersion')
  if (!inventory.providers.claudeCliVersion) missing.push('providers.claudeCliVersion')
  return missing
}

function buildIsolatedVersionEnv(isolatedHome: string): Record<string, string> {
  const env: Record<string, string> = {
    HOME: isolatedHome,
    DSH_HOME: join(isolatedHome, 'dsh'),
    CODEX_HOME: join(isolatedHome, 'codex'),
    CLAUDE_CONFIG_DIR: join(isolatedHome, 'claude'),
    DSH_TELEMETRY_DISABLED: '1',
  }
  for (const key of SAFE_VERSION_ENV_KEYS) {
    const val = process.env[key]
    if (val !== undefined) env[key] = val
  }
  return env
}

async function queryCliVersion(
  bin: string,
  args: readonly string[],
  env: Record<string, string>,
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(bin, [...args], {
      env,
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
 * Collects and validates SHA-256 hashes of all 15 workspace plugin tarballs (`packages/*`).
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
    const entries = (manifest.packages ?? [])
      .filter((p) => !p.dir || p.dir.startsWith('packages/'))
      .map((entry) => {
        const actual = sha256File(join(packagesDir, entry.file))
        if (actual !== entry.sha256) {
          throw new Error(`SHA-256 mismatch for ${entry.file}`)
        }
        return { name: entry.name, version: entry.version, file: entry.file, sha256: actual }
      })
      .toSorted((a, b) => a.name.localeCompare(b.name))
    const check = validatePluginArtifactSet(entries)
    if (!check.ok) {
      throw new Error(`Invalid packed artifact set (${check.code}): ${check.details.join(', ')}`)
    }
    return entries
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
    const sorted = results.toSorted((a, b) => a.name.localeCompare(b.name))
    const check = validatePluginArtifactSet(sorted)
    if (!check.ok) {
      throw new Error(`Invalid packed artifact set (${check.code}): ${check.details.join(', ')}`)
    }
    return sorted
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

  const tmpBase = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(tmpBase, { recursive: true })
  const isolatedHome = mkdtempSync(join(tmpBase, 'clean-01-ver-home-'))
  try {
    const env = buildIsolatedVersionEnv(isolatedHome)
    const [pnpmVersion, dshCliVersion, codexCliVersion, claudeCliVersion, pluginArtifacts] = await Promise.all([
      queryCliVersion('corepack', ['pnpm', '--version'], env).then(
        (v) => v ?? queryCliVersion('pnpm', ['--version'], env),
      ),
      verifiedApp ? queryCliVersion(verifiedApp.dshCli, ['--version'], env) : queryCliVersion('dsh', ['--version'], env),
      queryCliVersion('codex', ['--version'], env),
      queryCliVersion('claude', ['--version'], env),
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
  } finally {
    rmSync(isolatedHome, { recursive: true, force: true })
  }
}

/** Evaluates Step 9 provenance completeness, distinct 15-package set, and install-artifact linkage. */
export function buildStep9Result(
  inventory: Clean01ArtifactInventory,
  installedLinkage: {
    readonly bundleVersion: string
    readonly artifactHashes?: Readonly<Record<string, string>>
  } | null,
): Clean01StepResult {
  const s9 = getClean01StepDescriptor(9)
  const artifactValidation = validatePluginArtifactSet(inventory.pluginArtifacts)
  const missingVersions = findMissingRequiredVersions(inventory)

  if (!artifactValidation.ok) {
    return {
      stepNumber: 9,
      id: s9.id,
      title: s9.title,
      status: 'FAIL',
      blockingPi: ['PI-01'],
      reason: `FAIL (${artifactValidation.code}): packed plugin artifact set is invalid`,
      seam: s9.seam,
      evidence: {
        failureCodes: [artifactValidation.code],
        invalidArtifacts: artifactValidation.details,
        pluginArtifactCount: inventory.pluginArtifacts.length,
      },
    }
  }

  const bundleArtifact = inventory.pluginArtifacts.find((a) => a.name === '@conductable/bundle')
  if (installedLinkage) {
    if (bundleArtifact && installedLinkage.bundleVersion !== bundleArtifact.version) {
      return {
        stepNumber: 9,
        id: s9.id,
        title: s9.title,
        status: 'FAIL',
        blockingPi: ['PI-01'],
        reason: 'FAIL (ARTIFACT_INSTALL_MISMATCH): installed @conductable/bundle version differs from inventory',
        seam: s9.seam,
        evidence: {
          failureCodes: ['ARTIFACT_INSTALL_MISMATCH'],
          installedBundleVersion: installedLinkage.bundleVersion,
          inventoriedBundleVersion: bundleArtifact.version,
        },
      }
    }
    if (installedLinkage.artifactHashes) {
      const mismatched = inventory.pluginArtifacts
        .filter((a) => installedLinkage.artifactHashes?.[a.name] !== a.sha256)
        .map((a) => a.name)
      if (mismatched.length > 0) {
        return {
          stepNumber: 9,
          id: s9.id,
          title: s9.title,
          status: 'FAIL',
          blockingPi: ['PI-01'],
          reason: 'FAIL (ARTIFACT_INSTALL_MISMATCH): installed tarball SHA-256 differs from Step 9 inventory',
          seam: s9.seam,
          evidence: { failureCodes: ['ARTIFACT_INSTALL_MISMATCH'], mismatchedPackages: mismatched },
        }
      }
    }
  }

  const artifactLinkageVerified =
    installedLinkage !== null && installedLinkage.artifactHashes !== undefined
  if (missingVersions.length > 0 || !artifactLinkageVerified) {
    const reasons: string[] = []
    if (missingVersions.length > 0) reasons.push('MISSING_REQUIRED_VERSIONS')
    if (!artifactLinkageVerified) reasons.push('UNLINKED_INSTALL_ARTIFACTS')
    return {
      stepNumber: 9,
      id: s9.id,
      title: s9.title,
      status: 'NOT_VERIFIED',
      blockingPi: ['PI-01'],
      reason: `NOT_VERIFIED (${reasons.join(', ')}): provenance recorded but incomplete for final sign-off`,
      seam: s9.seam,
      evidence: {
        conductableCommit: inventory.conductableCommit,
        gitDirty: inventory.gitDirty,
        hostVersion: inventory.host.version,
        hostTeamId: inventory.host.teamId,
        providerVersions: inventory.providers,
        missingVersions,
        artifactLinkageVerified,
        pluginArtifactCount: inventory.pluginArtifacts.length,
        manualEvidenceChecklistCount: CLEAN_01_REQUIRED_MANUAL_EVIDENCE.length,
      },
    }
  }

  return {
    stepNumber: 9,
    id: s9.id,
    title: s9.title,
    status: 'PASS',
    blockingPi: [],
    reason: `Recorded host ${inventory.host.version}, commit ${inventory.conductableCommit?.slice(0, 12)}, provider CLI versions, and install-linked SHA-256 hashes for all ${inventory.pluginArtifacts.length} workspace packages`,
    seam: s9.seam,
    evidence: {
      conductableCommit: inventory.conductableCommit,
      gitDirty: inventory.gitDirty,
      hostVersion: inventory.host.version,
      hostTeamId: inventory.host.teamId,
      providerVersions: inventory.providers,
      artifactLinkageVerified: true,
      pluginArtifactCount: inventory.pluginArtifacts.length,
      manualEvidenceChecklistCount: CLEAN_01_REQUIRED_MANUAL_EVIDENCE.length,
    },
  }
}
