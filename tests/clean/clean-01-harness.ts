/**
 * CLEAN-01 (D326 §4, R08) packaged-DMG scenario harness.
 *
 * Reuses:
 * - `scripts/lib/install-gate.mjs` for unmodified packaged DSH Desktop verification (`plutil`,
 *   deep Developer ID `codesign`, `TeamIdentifier`, Gatekeeper `spctl`) and fail-closed isolation
 *   validation under `artifacts/tmp/`.
 * - L10's `tests/host/ui/bundle-as-shipped-scenario.ts` (`runBundleAsShippedScenario`) via a
 *   typed dynamic loader so packed `@conductable/bundle` installation and ordinary-config boot
 *   checks are reused directly without duplicating L10's observer or scenario logic.
 * - `scripts/lib/evidence.mjs` for redacted `artifacts/evidence/CLEAN-01/<runId>/manifest.json`.
 *
 * All failure reasons persisted to `manifest.json` use fixed allowlisted codes and static
 * descriptions (never raw exception messages, stack traces, or local filesystem paths).
 */
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { writeEvidence } from '../../scripts/lib/evidence.mjs'
import {
  PINNED_DSH_TEAM_ID,
  PINNED_DSH_VERSION,
  assertPathContainedIn,
  verifyPackagedDesktopApp,
} from '../../scripts/lib/install-gate.mjs'
import {
  buildStep9Result,
  collectClean01Inventory,
  type Clean01ArtifactInventory,
  type VerifiedPackagedAppMeta,
} from './clean-01-inventory.js'
import {
  CLEAN_01_REQUIRED_MANUAL_EVIDENCE,
  REQUIRED_BUNDLE_ASSERTION_IDS,
  REQUIRED_MOUNTED_SERVICES,
  buildUnimplementedStubResult,
  getClean01StepDescriptor,
  resolveClean01AggregateStatus,
  type Clean01Status,
  type Clean01StepResult,
} from './clean-01-steps.js'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const TMP_BASE = join(REPO_ROOT, 'artifacts', 'tmp')
const DEFAULT_DSH_APP = '/Applications/DeepSeek Harness.app'
const L10_HARNESS_PATH = resolve(REPO_ROOT, 'tests/host/ui/bundle-as-shipped-scenario.ts')

/** Subset of L10's `BundleAsShippedReport` consumed by CLEAN-01 Steps 1–2 and Step 9 linkage. */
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
  /** Optional map of `@conductable/*` package name -> packed tarball SHA-256 installed by L10. */
  readonly artifactHashes?: Readonly<Record<string, string>>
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
  /** Deterministic test-only overrides (never used in live runs). */
  readonly l10HarnessLoader?: () => Promise<L10BundleHarnessRunner | null>
  readonly appVerifier?: (appPath: string) => VerifiedPackagedAppMeta
  readonly inventoryCollector?: (
    verifiedApp: VerifiedPackagedAppMeta | null,
    packagesDir?: string,
  ) => Promise<Clean01ArtifactInventory>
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
    throw new Error('L10_HARNESS_INVALID_EXPORT')
  }
  return mod.runBundleAsShippedScenario as L10BundleHarnessRunner
}

/** Resolves the packaged DSH Desktop `.app` path from options, `DSH_APP`, or macOS default. */
export function resolvePackagedDesktopAppPath(overridePath?: string): string | null {
  const candidate = (overridePath ?? process.env['DSH_APP'] ?? DEFAULT_DSH_APP).trim()
  if (!candidate || !existsSync(candidate)) return null
  return resolve(candidate)
}

function validateL10ReportForSteps1And2(
  verifiedApp: VerifiedPackagedAppMeta,
  report: L10BundleAsShippedReport,
): readonly [Clean01StepResult, Clean01StepResult] {
  const s1 = getClean01StepDescriptor(1)
  const s2 = getClean01StepDescriptor(2)

  // Validate effective isolation of the runner's actual DSH_HOME inside artifacts/tmp/.
  let homeIsolated = false
  if (typeof report.dshHome === 'string' && report.dshHome.trim().length > 0) {
    try {
      assertPathContainedIn(report.dshHome, TMP_BASE, 'l10-dshHome')
      homeIsolated = true
    } catch {
      homeIsolated = false
    }
  }
  const versionMatches = report.dshVersion === verifiedApp.version
  const mountedSet = new Set(report.mountedServices)
  const missingServices = REQUIRED_MOUNTED_SERVICES.filter((svc) => !mountedSet.has(svc))
  const step1Failures: string[] = []
  if (!homeIsolated) step1Failures.push('L10_ISOLATION_VIOLATION')
  if (!versionMatches) step1Failures.push('L10_VERSION_MISMATCH')
  if (!report.bundleVersion) step1Failures.push('L10_BUNDLE_VERSION_MISSING')
  if (missingServices.length > 0) step1Failures.push('L10_REQUIRED_SERVICES_MISSING')

  const step1Passed = step1Failures.length === 0
  const step1: Clean01StepResult = {
    stepNumber: 1,
    id: s1.id,
    title: s1.title,
    status: step1Passed ? 'PASS' : 'FAIL',
    blockingPi: step1Passed ? [] : ['PI-01'],
    reason: step1Passed
      ? `Verified unmodified DSH Desktop ${verifiedApp.version} and booted packed @conductable/bundle@${report.bundleVersion} in isolated artifacts/tmp DSH_HOME`
      : `FAIL (${step1Failures.join(', ')})`,
    seam: s1.seam,
    evidence: {
      homeIsolated,
      versionMatches,
      hostVersion: verifiedApp.version,
      hostTeamId: verifiedApp.teamId,
      bundleVersion: report.bundleVersion,
      mountedServicesCount: report.mountedServices.length,
      missingServices,
      failureCodes: step1Failures,
    },
  }

  // Step 2 requires ownerAuthenticated === true and all 7 exact unique required assertion IDs passing.
  const seenIds = new Set<string>()
  const duplicateIds: string[] = []
  const byId = new Map<string, L10BundleAssertion>()
  for (const assertion of report.assertions) {
    if (seenIds.has(assertion.id)) duplicateIds.push(assertion.id)
    seenIds.add(assertion.id)
    byId.set(assertion.id, assertion)
  }
  const missingAssertionIds = REQUIRED_BUNDLE_ASSERTION_IDS.filter((id) => !byId.has(id))
  const failingAssertionIds = REQUIRED_BUNDLE_ASSERTION_IDS.filter((id) => byId.get(id)?.passed !== true)
  const step2Failures: string[] = []
  if (!report.ownerAuthenticated) step2Failures.push('OWNER_NOT_AUTHENTICATED')
  if (duplicateIds.length > 0) step2Failures.push('DUPLICATE_ASSERTION_IDS')
  if (missingAssertionIds.length > 0) step2Failures.push('MISSING_ASSERTION_IDS')
  if (failingAssertionIds.length > 0) step2Failures.push('ASSERTIONS_FAILED')
  if (!report.allPassed) step2Failures.push('REPORT_ALL_PASSED_FALSE')

  const step2Passed = step1Passed && step2Failures.length === 0
  const step2: Clean01StepResult = {
    stepNumber: 2,
    id: s2.id,
    title: s2.title,
    status: step2Passed ? 'PASS' : 'FAIL',
    blockingPi: step2Passed ? [] : [...s2.defaultBlockingPi],
    reason: step2Passed
      ? `All ${REQUIRED_BUNDLE_ASSERTION_IDS.length} required bundle-as-shipped assertions passed with serializable YAML config only`
      : `FAIL (${step2Failures.join(', ')})`,
    seam: s2.seam,
    evidence: {
      ownerAuthenticated: report.ownerAuthenticated,
      requiredAssertionCount: REQUIRED_BUNDLE_ASSERTION_IDS.length,
      observedAssertionCount: report.assertions.length,
      missingAssertionIds,
      duplicateAssertionIds: duplicateIds,
      failingAssertionIds,
      failureCodes: step2Failures,
    },
  }
  return [step1, step2]
}

async function runSteps1And2(
  verifiedApp: VerifiedPackagedAppMeta | null,
  appVerifyFailed: boolean,
  loadHarness: () => Promise<L10BundleHarnessRunner | null>,
): Promise<{ readonly step1: Clean01StepResult; readonly step2: Clean01StepResult; readonly l10Report: L10BundleAsShippedReport | null }> {
  const s1 = getClean01StepDescriptor(1)
  const s2 = getClean01StepDescriptor(2)

  if (appVerifyFailed) {
    return {
      step1: {
        stepNumber: 1,
        id: s1.id,
        title: s1.title,
        status: 'FAIL',
        blockingPi: ['PI-01'],
        reason: 'FAIL (APP_VERIFY_FAILED): packaged DSH Desktop verification failed',
        seam: s1.seam,
        evidence: { failureCodes: ['APP_VERIFY_FAILED'] },
      },
      step2: {
        stepNumber: 2,
        id: s2.id,
        title: s2.title,
        status: 'NOT_VERIFIED',
        blockingPi: [...s2.defaultBlockingPi],
        reason: 'NOT_VERIFIED (BLOCKED_BY_STEP_1): packaged DSH Desktop verification failed',
        seam: s2.seam,
      },
      l10Report: null,
    }
  }

  if (!verifiedApp) {
    return {
      step1: {
        stepNumber: 1,
        id: s1.id,
        title: s1.title,
        status: 'NOT_VERIFIED',
        blockingPi: ['PI-01'],
        reason:
          process.platform !== 'darwin'
            ? `NOT_VERIFIED (NON_MACOS_RUNNER): packaged DSH Desktop .app requires macOS (${process.platform})`
            : 'NOT_VERIFIED (PACKAGED_APP_ABSENT): packaged DSH Desktop .app not found',
        seam: s1.seam,
        evidence: { packagedAppAvailable: false },
      },
      step2: {
        stepNumber: 2,
        id: s2.id,
        title: s2.title,
        status: 'NOT_VERIFIED',
        blockingPi: [...s2.defaultBlockingPi],
        reason: 'NOT_VERIFIED (PACKAGED_APP_ABSENT): ordinary-config bundle boot not run',
        seam: s2.seam,
      },
      l10Report: null,
    }
  }

  const runner = await loadHarness()
  if (!runner) {
    return {
      step1: {
        stepNumber: 1,
        id: s1.id,
        title: s1.title,
        status: 'NOT_VERIFIED',
        blockingPi: ['PI-01'],
        reason:
          'NOT_VERIFIED (L10_HARNESS_ABSENT): packaged DSH Desktop verified, awaiting L10 bundle-as-shipped harness merge',
        seam: s1.seam,
        evidence: {
          hostVersion: verifiedApp.version,
          hostTeamId: verifiedApp.teamId,
          l10HarnessAvailable: false,
        },
      },
      step2: {
        stepNumber: 2,
        id: s2.id,
        title: s2.title,
        status: 'NOT_VERIFIED',
        blockingPi: [...s2.defaultBlockingPi],
        reason: 'NOT_VERIFIED (L10_HARNESS_ABSENT): awaiting L10 bundle-as-shipped harness merge',
        seam: s2.seam,
      },
      l10Report: null,
    }
  }

  let l10Report: L10BundleAsShippedReport | null = null
  let runnerFailed = false
  try {
    l10Report = await runner({
      appPath: verifiedApp.appPath,
      cliPath: verifiedApp.dshCli,
      prefix: 'clean-01-bundle',
    })
  } catch {
    runnerFailed = true
  }

  if (runnerFailed || !l10Report) {
    return {
      step1: {
        stepNumber: 1,
        id: s1.id,
        title: s1.title,
        status: 'FAIL',
        blockingPi: ['PI-01'],
        reason: 'FAIL (L10_RUNNER_FAILED): bundle-as-shipped install/boot threw an error',
        seam: s1.seam,
        evidence: { failureCodes: ['L10_RUNNER_FAILED'] },
      },
      step2: {
        stepNumber: 2,
        id: s2.id,
        title: s2.title,
        status: 'NOT_VERIFIED',
        blockingPi: [...s2.defaultBlockingPi],
        reason: 'NOT_VERIFIED (BLOCKED_BY_STEP_1): bundle-as-shipped runner failed',
        seam: s2.seam,
      },
      l10Report: null,
    }
  }

  const [step1, step2] = validateL10ReportForSteps1And2(verifiedApp, l10Report)
  return { step1, step2, l10Report }
}

/**
 * Runs all 9 D326 §4 CLEAN-01 steps on the packaged-DMG path, delegates packed-bundle boot
 * to L10's harness, records Step 9 provenance/hashes, and optionally emits `artifacts/evidence/CLEAN-01/`.
 */
export async function runClean01Scenario(
  options: Clean01ScenarioOptions = {},
): Promise<Clean01ScenarioReport> {
  mkdirSync(TMP_BASE, { recursive: true })

  const resolvedAppPath = process.platform === 'darwin' ? resolvePackagedDesktopAppPath(options.appPath) : null
  let verifiedApp: VerifiedPackagedAppMeta | null = null
  let appVerifyFailed = false
  if (resolvedAppPath) {
    try {
      verifiedApp = options.appVerifier
        ? options.appVerifier(resolvedAppPath)
        : verifyPackagedDesktopApp(resolvedAppPath, {
            expectedVersion: PINNED_DSH_VERSION,
            expectedTeamId: PINNED_DSH_TEAM_ID,
          })
    } catch {
      appVerifyFailed = true
    }
  }

  const { step1, step2, l10Report } = await runSteps1And2(
    verifiedApp,
    appVerifyFailed,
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

  const collectInventory = options.inventoryCollector ?? collectClean01Inventory
  const inventory = await collectInventory(
    verifiedApp,
    options.packagesDir ?? process.env['CONDUCTABLE_CLEAN01_PACKAGES_DIR'],
  )
  const step9 = buildStep9Result(inventory, l10Report)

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
}
