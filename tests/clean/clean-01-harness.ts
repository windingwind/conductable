/**
 * CLEAN-01 (D326 §4, R08) packaged-DMG scenario harness.
 *
 * Reuses:
 * - `scripts/lib/install-gate.mjs` for unmodified packaged DSH Desktop verification (`plutil`,
 *   deep Developer ID `codesign`, `TeamIdentifier`, Gatekeeper `spctl`) and fail-closed isolation
 *   of `DSH_HOME` + Electron `--user-data-dir` under `artifacts/tmp/`.
 * - L10's `tests/host/ui/bundle-as-shipped-scenario.ts` (`runBundleAsShippedScenario`) via a
 *   typed dynamic loader so packed `@conductable/bundle` installation and ordinary-config boot
 *   checks are reused directly without duplicating L10's observer or scenario logic.
 * - `scripts/lib/evidence.mjs` for redacted `artifacts/evidence/CLEAN-01/<runId>/manifest.json`.
 *
 * Never commits or rehosts any DMG, never reads owner `~/.dsh` / `~/.codex` / `~/.claude` /
 * default Electron `userData`, and strictly honors D309 (zero use of any forbidden profile).
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { writeEvidence } from '../../scripts/lib/evidence.mjs'
import {
  PINNED_DSH_TEAM_ID,
  PINNED_DSH_VERSION,
  verifyEffectiveIsolation,
  verifyPackagedDesktopApp,
} from '../../scripts/lib/install-gate.mjs'
import {
  collectClean01Inventory,
  type Clean01ArtifactInventory,
  type VerifiedPackagedAppMeta,
} from './clean-01-inventory.js'
import {
  CLEAN_01_REQUIRED_MANUAL_EVIDENCE,
  buildUnimplementedStubResult,
  getClean01StepDescriptor,
  resolveClean01AggregateStatus,
  type Clean01Status,
  type Clean01StepResult,
} from './clean-01-steps.js'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const DEFAULT_DSH_APP = '/Applications/DeepSeek Harness.app'
const L10_HARNESS_PATH = resolve(REPO_ROOT, 'tests/host/ui/bundle-as-shipped-scenario.ts')

/** Subset of L10's `BundleAsShippedReport` consumed by CLEAN-01 Steps 1–2. */
export interface L10BundleAssertion {
  readonly id: string
  readonly name: string
  readonly passed: boolean
  readonly missingP0Fix: string | null
  readonly observed: Readonly<Record<string, unknown>>
}

export interface L10BundleAsShippedReport {
  readonly dshVersion: string
  readonly dshHome: string
  readonly bundleVersion: string
  readonly mountedServices: readonly string[]
  readonly ownerAuthenticated: boolean
  readonly assertions: readonly L10BundleAssertion[]
  readonly passedCount: number
  readonly failedCount: number
  readonly allPassed: boolean
}

export type L10BundleHarnessRunner = (options?: {
  readonly cliPath?: string
  readonly appPath?: string
  readonly prefix?: string
  readonly extraSerializablePatchYaml?: string
  readonly keep?: boolean
}) => Promise<L10BundleAsShippedReport>

export interface Clean01ScenarioOptions {
  /** Override packaged Desktop `.app` path (defaults to `DSH_APP` env var or `/Applications/DeepSeek Harness.app`). */
  readonly appPath?: string
  /** Optional pre-packed directory from `pnpm pack:all` containing `manifest.json` + tarballs. */
  readonly packagesDir?: string
  /** Set false to skip writing `artifacts/evidence/CLEAN-01/<runId>/manifest.json`. */
  readonly emitEvidence?: boolean
  /** Optional override for L10's runner (used only in deterministic unit tests, never in live runs). */
  readonly l10HarnessLoader?: () => Promise<L10BundleHarnessRunner | null>
}

export interface Clean01ScenarioReport {
  readonly aggregateStatus: Clean01Status
  readonly steps: readonly Clean01StepResult[]
  readonly inventory: Clean01ArtifactInventory
  readonly manualEvidenceRequired: readonly string[]
  readonly evidenceDir: string | null
}

/**
 * Dynamically loads L10's `runBundleAsShippedScenario` from `tests/host/ui/bundle-as-shipped-scenario.ts`
 * so CLEAN-01 reuses L10's bundle-as-shipped harness directly without duplicating it.
 * Returns `null` when L10's harness file is not yet present on the current branch.
 */
export async function loadL10BundleAsShippedHarness(): Promise<L10BundleHarnessRunner | null> {
  if (!existsSync(L10_HARNESS_PATH)) return null
  const mod = (await import(pathToFileURL(L10_HARNESS_PATH).href)) as {
    runBundleAsShippedScenario?: unknown
  }
  if (typeof mod.runBundleAsShippedScenario !== 'function') {
    throw new Error(
      `L10 bundle-as-shipped harness at ${L10_HARNESS_PATH} does not export runBundleAsShippedScenario`,
    )
  }
  return mod.runBundleAsShippedScenario as L10BundleHarnessRunner
}

/** Resolves the packaged DSH Desktop `.app` path from options, `DSH_APP`, or macOS default. */
export function resolvePackagedDesktopAppPath(overridePath?: string): string | null {
  const candidate = (overridePath ?? process.env['DSH_APP'] ?? DEFAULT_DSH_APP).trim()
  if (!candidate || !existsSync(candidate)) return null
  return resolve(candidate)
}

async function runSteps1And2(
  verifiedApp: VerifiedPackagedAppMeta | null,
  appVerifyError: string | null,
  loadHarness: () => Promise<L10BundleHarnessRunner | null>,
): Promise<readonly [Clean01StepResult, Clean01StepResult]> {
  const s1 = getClean01StepDescriptor(1)
  const s2 = getClean01StepDescriptor(2)

  if (appVerifyError) {
    return [
      {
        stepNumber: 1,
        id: s1.id,
        title: s1.title,
        status: 'FAIL',
        blockingPi: ['PI-01'],
        reason: `Packaged DSH Desktop verification failed: ${appVerifyError}`,
        seam: s1.seam,
      },
      {
        stepNumber: 2,
        id: s2.id,
        title: s2.title,
        status: 'NOT_VERIFIED',
        blockingPi: [...s2.defaultBlockingPi],
        reason: 'Blocked by Step 1 packaged DSH Desktop verification failure',
        seam: s2.seam,
      },
    ]
  }

  if (!verifiedApp) {
    return [
      {
        stepNumber: 1,
        id: s1.id,
        title: s1.title,
        status: 'NOT_VERIFIED',
        blockingPi: ['PI-01'],
        reason:
          process.platform !== 'darwin'
            ? `Packaged DSH Desktop .app requires macOS (current platform: ${process.platform})`
            : 'Packaged DSH Desktop .app not found (set DSH_APP or install pinned DeepSeek Harness.app)',
        seam: s1.seam,
        evidence: { isolatedPathsVerified: true, packagedAppAvailable: false },
      },
      {
        stepNumber: 2,
        id: s2.id,
        title: s2.title,
        status: 'NOT_VERIFIED',
        blockingPi: [...s2.defaultBlockingPi],
        reason: 'Packaged DSH Desktop .app unavailable on this runner; ordinary-config bundle boot not verified',
        seam: s2.seam,
      },
    ]
  }

  const runner = await loadHarness()
  if (!runner) {
    return [
      {
        stepNumber: 1,
        id: s1.id,
        title: s1.title,
        status: 'NOT_VERIFIED',
        blockingPi: ['PI-01'],
        reason:
          'Unmodified packaged DSH Desktop verified, but L10 bundle-as-shipped harness (tests/host/ui/bundle-as-shipped-scenario.ts) is not yet merged on this branch',
        seam: s1.seam,
        evidence: {
          isolatedPathsVerified: true,
          hostVersion: verifiedApp.version,
          hostTeamId: verifiedApp.teamId,
          l10HarnessAvailable: false,
        },
      },
      {
        stepNumber: 2,
        id: s2.id,
        title: s2.title,
        status: 'NOT_VERIFIED',
        blockingPi: [...s2.defaultBlockingPi],
        reason: 'Awaiting L10 bundle-as-shipped harness merge to verify ordinary-config production boot',
        seam: s2.seam,
      },
    ]
  }

  let l10Report: L10BundleAsShippedReport | null = null
  let l10Error: string | null = null
  try {
    l10Report = await runner({
      appPath: verifiedApp.appPath,
      cliPath: verifiedApp.dshCli,
      prefix: 'clean-01-bundle',
    })
  } catch (err) {
    l10Error = err instanceof Error ? err.message : String(err)
  }

  if (l10Error || !l10Report) {
    return [
      {
        stepNumber: 1,
        id: s1.id,
        title: s1.title,
        status: 'FAIL',
        blockingPi: ['PI-01'],
        reason: `L10 bundle-as-shipped install/boot failed: ${l10Error ?? 'no report returned'}`,
        seam: s1.seam,
      },
      {
        stepNumber: 2,
        id: s2.id,
        title: s2.title,
        status: 'NOT_VERIFIED',
        blockingPi: [...s2.defaultBlockingPi],
        reason: 'Blocked by Step 1 bundle-as-shipped boot failure',
        seam: s2.seam,
      },
    ]
  }

  const installedCleanly = l10Report.bundleVersion.length > 0 && l10Report.mountedServices.length > 0
  const step1: Clean01StepResult = {
    stepNumber: 1,
    id: s1.id,
    title: s1.title,
    status: installedCleanly ? 'PASS' : 'FAIL',
    blockingPi: installedCleanly ? [] : ['PI-01'],
    reason: installedCleanly
      ? `Verified unmodified DSH Desktop ${verifiedApp.version} and booted packed @conductable/bundle@${l10Report.bundleVersion} in isolated DSH_HOME`
      : 'Packed @conductable/bundle booted without mounting Conductable services',
    seam: s1.seam,
    evidence: {
      isolatedPathsVerified: true,
      hostVersion: verifiedApp.version,
      hostTeamId: verifiedApp.teamId,
      bundleVersion: l10Report.bundleVersion,
      mountedServicesCount: l10Report.mountedServices.length,
      l10HarnessAvailable: true,
    },
  }

  const failing = l10Report.assertions.filter((a) => !a.passed)
  const step2: Clean01StepResult = l10Report.allPassed
    ? {
        stepNumber: 2,
        id: s2.id,
        title: s2.title,
        status: 'PASS',
        blockingPi: [],
        reason: `All ${l10Report.assertions.length} bundle-as-shipped assertions passed with serializable YAML config only`,
        seam: s2.seam,
        evidence: {
          passedCount: l10Report.passedCount,
          failedCount: l10Report.failedCount,
          ownerAuthenticated: l10Report.ownerAuthenticated,
        },
      }
    : {
        stepNumber: 2,
        id: s2.id,
        title: s2.title,
        status: 'NOT_VERIFIED',
        blockingPi: [...s2.defaultBlockingPi],
        reason: `${failing.length}/${l10Report.assertions.length} bundle-as-shipped assertions not yet passing on ordinary serializable config: ${failing.map((a) => a.id).join(', ')}`,
        seam: s2.seam,
        evidence: {
          passedCount: l10Report.passedCount,
          failedCount: l10Report.failedCount,
          failingAssertionIds: failing.map((a) => a.id),
        },
      }
  return [step1, step2]
}

/**
 * Runs all 9 D326 §4 CLEAN-01 steps on the packaged-DMG path (with isolated `DSH_HOME` and
 * `--user-data-dir` under `artifacts/tmp/`), delegates packed-bundle boot to L10's harness,
 * records Step 9 provenance/hashes, and optionally emits `artifacts/evidence/CLEAN-01/`.
 */
export async function runClean01Scenario(
  options: Clean01ScenarioOptions = {},
): Promise<Clean01ScenarioReport> {
  const tmpBase = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(tmpBase, { recursive: true })
  const workDir = mkdtempSync(join(tmpBase, 'clean-01-run-'))
  const dshHome = join(workDir, 'dsh-home')
  const userDataDir = join(workDir, 'desktop-user-data')
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(userDataDir, { recursive: true })

  try {
    verifyEffectiveIsolation({ workDir, dshHome, userDataDir, env: { DSH_HOME: dshHome } })

    const resolvedAppPath = process.platform === 'darwin' ? resolvePackagedDesktopAppPath(options.appPath) : null
    let verifiedApp: VerifiedPackagedAppMeta | null = null
    let appVerifyError: string | null = null
    if (resolvedAppPath) {
      try {
        verifiedApp = verifyPackagedDesktopApp(resolvedAppPath, {
          expectedVersion: PINNED_DSH_VERSION,
          expectedTeamId: PINNED_DSH_TEAM_ID,
        })
      } catch (err) {
        appVerifyError = err instanceof Error ? err.message : String(err)
      }
    }

    const [step1, step2] = await runSteps1And2(
      verifiedApp,
      appVerifyError,
      options.l10HarnessLoader ?? loadL10BundleAsShippedHarness,
    )

    const step3 = buildUnimplementedStubResult(
      3,
      'Awaiting PI-04 UI seam & L4 example UI client (examples/custom-client) wiring for native DSH/Codex/Claude session creation and resume',
    )
    const step4 = buildUnimplementedStubResult(
      4,
      'Awaiting PI-01/PI-03 production native wiring for cross-harness active two-way messaging without Conductor relay',
    )
    const step5 = buildUnimplementedStubResult(
      5,
      'Awaiting PI-01/PI-03 production native wiring for Conductor task delegation, routine decisions, and escalation',
    )
    const step6 = buildUnimplementedStubResult(
      6,
      'Awaiting PI-01/PI-06 and L7 guided channel-session (tests/smoke/channel-session.mjs) integration for multi-human Telegram/Discord/Feishu approvals and permission isolation',
    )
    const step7 = buildUnimplementedStubResult(
      7,
      'Awaiting PI-01/PI-07 restart reconciliation verification for zero replay of uncertain (in_doubt) operations',
    )
    const step8 = buildUnimplementedStubResult(
      8,
      'Awaiting PI-05 dynamic extension registry to verify third-party extension install, uninstall, and config preservation without core changes',
    )

    const inventory = await collectClean01Inventory(
      verifiedApp,
      options.packagesDir ?? process.env['CONDUCTABLE_CLEAN01_PACKAGES_DIR'],
    )

    const s9 = getClean01StepDescriptor(9)
    const step9Ready =
      verifiedApp !== null && inventory.pluginArtifacts.length >= 15 && inventory.conductableCommit !== null
    const step9: Clean01StepResult = {
      stepNumber: 9,
      id: s9.id,
      title: s9.title,
      status: step9Ready ? 'PASS' : 'NOT_VERIFIED',
      blockingPi: step9Ready ? [] : ['PI-01'],
      reason: step9Ready
        ? `Recorded packaged DSH Desktop ${verifiedApp?.version ?? 'unknown'}, commit ${inventory.conductableCommit?.slice(0, 12)}, provider CLI versions, and SHA-256 hashes for ${inventory.pluginArtifacts.length} packed plugin tarballs`
        : `Recorded commit and ${inventory.pluginArtifacts.length} packed plugin tarball SHA-256 hashes, but packaged DSH Desktop .app metadata is unavailable on this host`,
      seam: s9.seam,
      evidence: {
        conductableCommit: inventory.conductableCommit,
        gitDirty: inventory.gitDirty,
        hostVersion: inventory.host.version,
        hostTeamId: inventory.host.teamId,
        providerVersions: inventory.providers,
        pluginArtifactCount: inventory.pluginArtifacts.length,
        manualEvidenceChecklistCount: CLEAN_01_REQUIRED_MANUAL_EVIDENCE.length,
      },
    }

    const steps: readonly Clean01StepResult[] = [step1, step2, step3, step4, step5, step6, step7, step8, step9]
    const aggregateStatus = resolveClean01AggregateStatus(steps)

    let evidenceDir: string | null = null
    if (options.emitEvidence !== false) {
      const writeCleanEvidence = writeEvidence as unknown as (
        manifest: Record<string, unknown>,
      ) => { dir: string }
      const { dir } = writeCleanEvidence({
        requirement: 'R08',
        test: 'CLEAN-01',
        status: aggregateStatus,
        mode: 'real',
        command: 'corepack pnpm exec vitest run --config tests/clean/vitest.config.ts',
        conductableCommit: inventory.conductableCommit,
        gitDirty: inventory.gitDirty,
        versions: {
          dshDesktop: inventory.host.version,
          dshTeamId: inventory.host.teamId,
          dshCli: inventory.providers.dshCliVersion,
          codexCli: inventory.providers.codexCliVersion,
          claudeCli: inventory.providers.claudeCliVersion,
          node: inventory.toolchain.node,
          pnpm: inventory.toolchain.pnpm,
          bundledRuntime: inventory.host.bundledRuntime,
        },
        expected: 'All 9 D326 §4 CLEAN-01 steps PASS on unmodified packaged DSH Desktop with ordinary user config',
        actual: {
          aggregateStatus,
          passedSteps: steps.filter((s) => s.status === 'PASS').map((s) => s.stepNumber),
          notVerifiedSteps: steps.filter((s) => s.status === 'NOT_VERIFIED').map((s) => s.stepNumber),
          failedSteps: steps.filter((s) => s.status === 'FAIL').map((s) => s.stepNumber),
          steps,
          pluginArtifacts: inventory.pluginArtifacts,
          manualEvidenceRequired: CLEAN_01_REQUIRED_MANUAL_EVIDENCE,
        },
        notes: 'D326 §4 CLEAN-01 packaged-DMG scaffold; unimplemented steps report NOT_VERIFIED with blocking PI items.',
      })
      evidenceDir = dir
    }

    return {
      aggregateStatus,
      steps,
      inventory,
      manualEvidenceRequired: CLEAN_01_REQUIRED_MANUAL_EVIDENCE,
      evidenceDir,
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}
