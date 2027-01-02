/**
 * Live `mode=real` E06 scenario runner (R07 / E06, DSH-only).
 *
 * Boots the unmodified pinned DSH host twice on a disposable mode-`0700` profile home under
 * `artifacts/tmp/` with `.credentials.yaml` copied read-only (`0600`) from
 * `CONDUCTABLE_TEST_DSH_HOME` (never booting directly in `CONDUCTABLE_TEST_DSH_HOME` or `~/.dsh`):
 * - Boot 1: zero-setup personal mode, `team-two-level-conductor` preview/apply, idempotent
 *   re-apply, user edit preservation, explicit `CONFLICT`, active operator config patch, and a
 *   real `deepseek-account` LLM turn via `@conductable/provider-dsh` (no scripted adapter).
 * - Boot 2 (after real DSH restart): restart persistence of applied template history, user edits,
 *   and byte-for-byte operator config patch, plus install/load/reload/uninstall of packed
 *   `@conductable/example-provider`, `@conductable/example-policy`, and
 *   `@conductable/example-custom-client` tarballs resolved strictly by bare package name.
 *
 * Fails closed (`status: 'NOT_VERIFIED'`, `credentialsPresent: false`) when
 * `CONDUCTABLE_TEST_DSH_HOME` is unset or lacks usable credentials.
 */
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { extractTarballToNodeModules, sha256Hex } from '../../../scripts/compat/build-rc-fixture.mjs'
import { verifyByteForByteFiles } from '../../../scripts/lib/install-e07-rc.mjs'
import {
  HOST_E2E_MODULE_URLS,
  waitForHostE2eEvent,
} from '../../host/e2e/host-e2e-support.js'
import {
  createIsolatedDshHost,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import type { ProbeEvidenceManifest, WrittenProbeEvidence } from '../support/evidence.js'
import {
  cleanupDisposableDshHost,
  copyDshCredentialsReadOnly,
  preflightDshTestHome,
  verifyDshSourceHomeUntouched,
} from './dsh-home-copy.js'
import { emitScenarioProbeEvidence, evaluateReleaseGateEligibility } from './release-gate.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const E06_LIVE_DRIVER_URL = pathToFileURL(
  resolve(import.meta.dirname, 'e06-live-driver-plugin.mjs'),
).href

export const E06_LIVE_DEFAULT_EVIDENCE_ROOT = join(REPO_ROOT, 'artifacts', 'evidence')
export const E06_LIVE_COMMAND =
  'CONDUCTABLE_TEST_DSH_HOME=<TEST_DSH_HOME> pnpm test:probes tests/probes/scenarios/e06-live.probe.test.ts'

export interface LiveE06RunOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly evidenceRoot?: string
}

export interface LiveE06RunResult {
  readonly testId: 'E06'
  readonly status: 'PASS' | 'NOT_VERIFIED' | 'FAIL'
  readonly releaseGateEligible: boolean
  readonly manifest: ProbeEvidenceManifest
  readonly written: WrittenProbeEvidence
}

function makeScratchDir(prefix: string): string {
  const base = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${prefix}-`))
}

function runPnpm(args: readonly string[], cwd: string): string {
  const execPath = process.env['npm_execpath']
  if (execPath && execPath.includes('pnpm')) {
    return execFileSync(process.execPath, [execPath, ...args], { cwd, encoding: 'utf8' })
  }
  return execFileSync('corepack', ['pnpm', ...args], { cwd, encoding: 'utf8' })
}

function packWorkspacePackage(pkgRelDir: string, packageName: string, tarDir: string) {
  mkdirSync(tarDir, { recursive: true })
  const pkgDir = resolve(REPO_ROOT, pkgRelDir)
  const tmpPack = mkdtempSync(join(tarDir, 'pack-'))
  try {
    const out = runPnpm(['pack', '--pack-destination', tmpPack, '--json'], pkgDir)
    const info = JSON.parse(out) as { filename?: string }
    const rawName = String(info.filename ?? '').split(/[\\/]/).pop() ?? ''
    if (!rawName) throw new Error(`pnpm pack did not report a tarball filename for ${packageName}`)
    const rawPath = join(tmpPack, rawName)
    const sha256 = sha256Hex(readFileSync(rawPath))
    const slug = packageName.replace(/^@/, '').replaceAll('/', '-')
    const tarballPath = join(tarDir, `${slug}-${sha256.slice(0, 12)}.tgz`)
    copyFileSync(rawPath, tarballPath)
    return { packageName, tarballPath, sha256 }
  } finally {
    rmSync(tmpPack, { recursive: true, force: true })
  }
}

function writeE06LiveDriverPatch(homeDir: string): string {
  const patchPath = join(homeDir, 'e06-live-driver.patch.yml')
  writeFileSync(
    patchPath,
    `- insert:\n    - id: conductable-e06-live-driver\n      name: ${JSON.stringify(E06_LIVE_DRIVER_URL)}\n`,
    'utf8',
  )
  return patchPath
}

function assertAllTrue(checks: Readonly<Record<string, boolean>>, label: string): void {
  const failed = Object.entries(checks)
    .filter(([, ok]) => !ok)
    .map(([k]) => k)
  if (failed.length > 0) {
    throw new Error(`${label} failed checks: ${failed.join(', ')}`)
  }
}

/**
 * Runs the `mode=real` E06 scenario against a disposable real DSH host copied from
 * `CONDUCTABLE_TEST_DSH_HOME`, emitting a per-criterion manifest under `evidenceRoot`.
 */
export async function runLiveE06(options: LiveE06RunOptions = {}): Promise<LiveE06RunResult> {
  const sourceEnv = options.env ?? process.env
  const evidenceRoot = options.evidenceRoot ?? E06_LIVE_DEFAULT_EVIDENCE_ROOT
  const preflight = preflightDshTestHome(sourceEnv)

  if (!preflight.ok) {
    const emitted = await emitScenarioProbeEvidence({
      evidenceRoot,
      requirement: 'R07',
      testId: 'E06',
      status: 'NOT_VERIFIED',
      credentialsPresent: false,
      models: [],
      versions: { node: process.version, dsh: preflight.dshVersion },
      command: E06_LIVE_COMMAND,
      expected: {
        personalDefaultZeroSetup: true,
        teamTemplatePreviewApply: true,
        templateReapplyIdempotent: true,
        templateUserEditsPreserved: true,
        templateConflictExplicit: true,
        thirdPartyTarballLifecycle: true,
        configPatchPreservedByteForByte: true,
        liveDshTurnCompleted: true,
      },
      actual: {
        skipped: true,
        missingReasons: preflight.reasons,
      },
      sideEffects: {
        disposableDshHostCleaned: true,
        dshHostLaunched: false,
      },
      logs: [`[E06-live] preflight failed closed (NOT_VERIFIED): ${preflight.reasons.join('; ')}`],
      trace: [{ step: 'preflight', ok: false, reasons: preflight.reasons }],
      notes: `E06 live probe skipped (NOT_VERIFIED): ${preflight.reasons.join('; ')}`,
      caseSlug: 'e06-live-not-verified',
    })
    return {
      testId: 'E06',
      status: 'NOT_VERIFIED',
      releaseGateEligible: false,
      manifest: emitted.manifest,
      written: emitted.written,
    }
  }

  const workDir = makeScratchDir('e06-live-work')
  const tarDir = join(workDir, 'tarballs')
  const installDir = join(workDir, 'isolated-extensions')
  mkdirSync(installDir, { recursive: true })

  let host: IsolatedDshHost | null = null
  try {
    host = await createIsolatedDshHost({
      prefix: 'e06-live-dsh',
      profile: 'web',
      cliPath: preflight.cliPath,
    })
    copyDshCredentialsReadOnly(preflight.dshHome, host.homeDir, sourceEnv)

    // Pack @conductable/api-v1 + all three third-party examples into real tarballs and extract
    // into an isolated node_modules/ directory with a bare-specifier ESM loader.
    const apiTar = packWorkspacePackage('packages/api-v1', '@conductable/api-v1', tarDir)
    const providerTar = packWorkspacePackage('examples/provider', '@conductable/example-provider', tarDir)
    const policyTar = packWorkspacePackage('examples/policy', '@conductable/example-policy', tarDir)
    const clientTar = packWorkspacePackage('examples/custom-client', '@conductable/example-custom-client', tarDir)
    extractTarballToNodeModules(apiTar.tarballPath, installDir, apiTar.packageName)
    extractTarballToNodeModules(providerTar.tarballPath, installDir, providerTar.packageName)
    extractTarballToNodeModules(policyTar.tarballPath, installDir, policyTar.packageName)
    extractTarballToNodeModules(clientTar.tarballPath, installDir, clientTar.packageName)
    writeFileSync(
      join(installDir, 'package.json'),
      `${JSON.stringify({ name: 'e06-live-isolated-install', private: true, type: 'module' }, null, 2)}\n`,
      'utf8',
    )
    writeFileSync(
      join(installDir, 'loader.mjs'),
      [
        'export const resolvePkg = (specifier) => import.meta.resolve(specifier)',
        'export const importPkg = (specifier) => import(specifier)',
        '',
      ].join('\n'),
      'utf8',
    )

    // Seed an operator-owned config patch loaded by the real DSH host on BOTH boots to verify
    // byte-for-byte config retention and active loading across restart.
    const operatorPluginPath = join(workDir, 'e06-live-operator-config.mjs')
    writeFileSync(
      operatorPluginPath,
      [
        'import { writeFileSync } from "node:fs";',
        'export const name = "conductable-e06-live-operator-config";',
        'export function apply() {',
        '  const out = process.env.CONDUCTABLE_E06_LIVE_OP_OUT;',
        '  const nonce = process.env.CONDUCTABLE_E06_LIVE_OP_NONCE;',
        '  if (out && nonce) writeFileSync(out, JSON.stringify({ nonce, marker: "e06-live-config-active" }), "utf8");',
        '}',
        '',
      ].join('\n'),
      'utf8',
    )
    const userPatchPath = join(host.homeDir, 'user-config.patch.yml')
    writeFileSync(
      userPatchPath,
      [
        '# Operator config patch verified byte-for-byte and active across DSH restart',
        '- insert:',
        '    - id: conductable-e06-live-operator-config',
        `      name: ${JSON.stringify(operatorPluginPath)}`,
        '',
      ].join('\n'),
      'utf8',
    )
    const initialPatchCheck = verifyByteForByteFiles(host.homeDir, [
      { label: 'user-config-patch', path: userPatchPath },
    ])
    if (!initialPatchCheck.ok) {
      throw new Error('Failed to hash initial user-config.patch.yml')
    }

    const driverPatch = writeE06LiveDriverPatch(host.homeDir)
    const statePath = join(host.homeDir, 'e06-live-state.json')
    const trace1Path = join(host.homeDir, 'e06-live-boot1.jsonl')
    const trace2Path = join(host.homeDir, 'e06-live-boot2.jsonl')
    const opOut1Path = join(workDir, 'e06-live-op-boot1.json')
    const opOut2Path = join(workDir, 'e06-live-op-boot2.json')
    const liveNonce = `E06LIVE-${randomBytes(4).toString('hex').toUpperCase()}`

    const baseModEnv = {
      CONDUCTABLE_MOD_SESSION: HOST_E2E_MODULE_URLS.session,
      CONDUCTABLE_MOD_ORG: HOST_E2E_MODULE_URLS.organization,
      CONDUCTABLE_MOD_MSG: HOST_E2E_MODULE_URLS.messaging,
      CONDUCTABLE_MOD_TOOLS: HOST_E2E_MODULE_URLS.agentTools,
      CONDUCTABLE_MOD_PROVIDER_DSH: HOST_E2E_MODULE_URLS.providerDsh,
    }

    // Boot 1: zero-setup personal mode, team template lifecycle, operator config patch, and live DSH turn
    const proc1 = await host.boot({
      patches: [driverPatch, userPatchPath],
      timeoutMs: 60_000,
      extraEnv: {
        ...baseModEnv,
        CONDUCTABLE_E06_LIVE_SCENARIO: 'e06-live-boot1',
        CONDUCTABLE_E06_LIVE_TRACE: trace1Path,
        CONDUCTABLE_E06_LIVE_STATE: statePath,
        CONDUCTABLE_E06_LIVE_DSH_VERSION: preflight.dshVersion,
        CONDUCTABLE_E06_LIVE_NONCE: liveNonce,
        CONDUCTABLE_E06_LIVE_OP_OUT: opOut1Path,
        CONDUCTABLE_E06_LIVE_OP_NONCE: 'e06-live-op-boot1',
      },
    })
    let events1: Awaited<ReturnType<typeof waitForHostE2eEvent>>
    try {
      events1 = await waitForHostE2eEvent(trace1Path, 'e06-live/done', 120_000)
      const errEv = events1.find(e => e.event === 'probe/error')
      if (errEv) throw new Error(`E06 live boot1 error: ${String(errEv['message'] ?? 'unknown')}`)
    } finally {
      await proc1.shutdown()
    }

    const op1 = existsSync(opOut1Path)
      ? (JSON.parse(readFileSync(opOut1Path, 'utf8')) as Record<string, unknown>)
      : null
    const boot1 = events1.find(e => e.event === 'e06/boot1')
    const liveTurn = events1.find(e => e.event === 'e06-live/turn')
    if (!boot1 || !liveTurn) {
      throw new Error('E06 live boot1 missing expected e06/boot1 or e06-live/turn events')
    }

    const observedModelId = typeof liveTurn['modelId'] === 'string' ? liveTurn['modelId'].trim() : ''
    if (!observedModelId) {
      throw new Error('E06 live boot1 did not report a real observed DSH modelId')
    }

    assertAllTrue(
      {
        hasPersonalScope: boot1['hasPersonalScope'] === true,
        hasOwnerParticipant: boot1['hasOwnerParticipant'] === true,
        builtinTemplates:
          Array.isArray(boot1['builtinTemplateIds']) &&
          boot1['builtinTemplateIds'].includes('personal-default') &&
          boot1['builtinTemplateIds'].includes('team-two-level-conductor'),
        initialAppliedCount: boot1['initialAppliedCount'] === 0,
        initialInboxCount: boot1['initialInboxCount'] === 0,
        initialSessionCount: boot1['initialSessionCount'] === 0,
        preview1Status: boot1['preview1Status'] === 'ready',
        apply1AlreadyApplied: boot1['apply1AlreadyApplied'] === false,
        apply1AppliedCount: Number(boot1['apply1AppliedCount']) > 0,
        allTeamParticipantsPresent: boot1['allTeamParticipantsPresent'] === true,
        appliedHistoryRecorded: boot1['appliedHistoryRecorded'] === true,
        preview2Status: boot1['preview2Status'] === 'already-applied',
        apply2AlreadyApplied: boot1['apply2AlreadyApplied'] === true,
        apply2AppliedCount: boot1['apply2AppliedCount'] === 0,
        reapplySameRevision: boot1['reapplySameRevision'] === true,
        reapplySameCounts: boot1['reapplySameCounts'] === true,
        preview3KeepUserEdit: boot1['preview3KeepUserEdit'] === true,
        apply3AppliedCount: boot1['apply3AppliedCount'] === 0,
        preservedWorkerName: boot1['preservedWorkerName'] === 'Worker A (Real Host Custom Name)',
        conflictPreviewStatus: boot1['conflictPreviewStatus'] === 'conflicts',
        conflictApplyErrorCode: boot1['conflictApplyErrorCode'] === 'CONFLICT',
        operatorConfigBoot1Active:
          op1?.['nonce'] === 'e06-live-op-boot1' && op1?.['marker'] === 'e06-live-config-active',
        liveDshTurnSettled: liveTurn['settledOutcome'] === 'completed',
        liveDshReplyContainsNonce: liveTurn['replyContainsNonce'] === true,
      },
      'E06 live boot1',
    )

    // Boot 2: restart persistence of template history, user edits, config patch, and third-party tarballs
    const proc2 = await host.boot({
      patches: [driverPatch, userPatchPath],
      timeoutMs: 60_000,
      extraEnv: {
        ...baseModEnv,
        CONDUCTABLE_E06_LIVE_SCENARIO: 'e06-live-boot2',
        CONDUCTABLE_E06_LIVE_TRACE: trace2Path,
        CONDUCTABLE_E06_LIVE_STATE: statePath,
        CONDUCTABLE_E06_INSTALL_DIR: installDir,
        CONDUCTABLE_E06_LIVE_OP_OUT: opOut2Path,
        CONDUCTABLE_E06_LIVE_OP_NONCE: 'e06-live-op-boot2',
      },
    })
    let events2: Awaited<ReturnType<typeof waitForHostE2eEvent>>
    try {
      events2 = await waitForHostE2eEvent(trace2Path, 'e06-live/done', 60_000)
      const errEv = events2.find(e => e.event === 'probe/error')
      if (errEv) throw new Error(`E06 live boot2 error: ${String(errEv['message'] ?? 'unknown')}`)
    } finally {
      await proc2.shutdown()
    }

    const op2 = existsSync(opOut2Path)
      ? (JSON.parse(readFileSync(opOut2Path, 'utf8')) as Record<string, unknown>)
      : null
    const patchAfterRestart = verifyByteForByteFiles(
      host.homeDir,
      [{ label: 'user-config-patch', path: userPatchPath }],
      initialPatchCheck.digests,
    )
    const boot2 = events2.find(e => e.event === 'e06/boot2')
    if (!boot2) {
      throw new Error('E06 live boot2 missing expected e06/boot2 event')
    }

    assertAllTrue(
      {
        restartedAppliedRecorded: boot2['restartedAppliedRecorded'] === true,
        restartedWorkerName: boot2['restartedWorkerName'] === 'Worker A (Real Host Custom Name)',
        restartedAllTeamPresent: boot2['restartedAllTeamPresent'] === true,
        restartedKeepUserEdit: boot2['restartedKeepUserEdit'] === true,
        restartedConflictsCount: boot2['restartedConflictsCount'] === 0,
        operatorConfigBoot2Active:
          op2?.['nonce'] === 'e06-live-op-boot2' && op2?.['marker'] === 'e06-live-config-active',
        configPatchByteForByte: patchAfterRestart.ok === true,
        providerCreateSupported: boot2['providerCreateSupported'] === true,
        providerHistoryCount: Number(boot2['providerHistoryCount']) > 0,
        providerUnloadCode: boot2['providerUnloadCode'] === 'UNAVAILABLE',
        providerReloadDistinctSessionId: boot2['providerReloadDistinctSessionId'] === true,
        providerReloadReadbackTitle: boot2['providerReloadReadbackTitle'] === 'E06 Host Reloaded Provider Session',
        providerUninstallCode: boot2['providerUninstallCode'] === 'UNAVAILABLE',
        providerDirRemoved: boot2['providerDirRemoved'] === true,
        policyLoadedDenyCode: boot2['policyLoadedDenyCode'] === 'FORBIDDEN',
        policyReloadedDenyCode: boot2['policyReloadedDenyCode'] === 'FORBIDDEN',
        policyDirRemoved: boot2['policyDirRemoved'] === true,
        clientHandshakeVersion: boot2['clientHandshakeVersion'] === '1.0.0',
        clientHasTeamTemplate: boot2['clientHasTeamTemplate'] === true,
        clientCommandAccepted: boot2['clientCommandAccepted'] === true,
        clientSpoofCode: boot2['clientSpoofCode'] === 'INVALID',
        client1DisconnectedNull: boot2['client1DisconnectedNull'] === true,
        client1DisconnectedErrCode: boot2['client1DisconnectedErrCode'] === 'CONFLICT',
        client2DisconnectedNull: boot2['client2DisconnectedNull'] === true,
        client2DisconnectedErrCode: boot2['client2DisconnectedErrCode'] === 'CONFLICT',
        clientDirRemoved: boot2['clientDirRemoved'] === true,
      },
      'E06 live boot2',
    )

    // Clean up the credential-bearing disposable host BEFORE emitting the manifest so both
    // `disposableDshHostCleaned` and `sourceHomeUntouched` are measured facts, not literals.
    const hostToClean = host
    host = null
    const disposableDshHostCleaned = await cleanupDisposableDshHost(hostToClean)
    const sourceHomeUntouched = verifyDshSourceHomeUntouched(
      preflight.dshHome,
      preflight.sourceCredsSha256,
      preflight.sourceEntries,
    )
    if (!disposableDshHostCleaned || !sourceHomeUntouched) {
      throw new Error(
        `Post-run isolation check failed: disposableDshHostCleaned=${disposableDshHostCleaned} sourceHomeUntouched=${sourceHomeUntouched}`,
      )
    }

    const subCriteria = {
      personalDefaultZeroSetup: 'PASS',
      teamTemplatePreviewApply: 'PASS',
      templateReapplyIdempotent: 'PASS',
      templateUserEditsPreserved: 'PASS',
      templateConflictExplicit: 'PASS',
      thirdPartyTarballLifecycle: 'PASS',
    } as const

    const trace = [...events1, ...events2].map(e => ({ ...e }))
    const emitted = await emitScenarioProbeEvidence({
      evidenceRoot,
      requirement: 'R07',
      testId: 'E06',
      status: 'PASS',
      credentialsPresent: true,
      models: [{ provider: 'dsh', modelId: observedModelId, kind: 'real' }],
      versions: { node: process.version, dsh: preflight.dshVersion },
      command: E06_LIVE_COMMAND,
      expected: {
        subCriteria,
        personalDefaultZeroSetup: true,
        teamTemplatePreviewApply: true,
        templateReapplyIdempotent: true,
        templateUserEditsPreserved: true,
        templateConflictExplicit: true,
        thirdPartyTarballLifecycle: true,
        configPatchPreservedByteForByte: true,
        liveDshTurnCompleted: true,
      },
      actual: {
        subCriteria,
        personalDefaultZeroSetup: true,
        teamTemplatePreviewApply: true,
        templateReapplyIdempotent: true,
        templateUserEditsPreserved: true,
        templateConflictExplicit: true,
        thirdPartyTarballLifecycle: true,
        configPatchPreservedByteForByte: true,
        userConfigPatchSha256: initialPatchCheck.digests['user-config-patch'],
        liveDshTurnCompleted: true,
        liveDshReplyContainsNonce: liveTurn['replyContainsNonce'] === true,
        observedModelId,
        tarballSha256s: {
          coreContractPkg: apiTar.sha256,
          providerPkg: providerTar.sha256,
          policyPkg: policyTar.sha256,
          customClientPkg: clientTar.sha256,
        },
      },
      sideEffects: {
        realDshBoots: 2,
        disposableDshHostCleaned,
        sourceHomeUntouched,
      },
      logs: [
        `[E06-live] boot1 verified personal-default zero-setup, team-two-level-conductor preview/apply/idempotency/user-edit/CONFLICT, active operator config patch, and live DSH turn (model=${observedModelId}, nonce containment verified)`,
        '[E06-live] boot2 verified restart persistence of template history, user edits, byte-for-byte operator config patch, and packed third-party provider/policy/custom-client tarball lifecycle',
      ],
      trace,
      notes:
        'Real pinned DSH host E06 run (mode=real, DSH-only, disposable 0700 host with read-only 0600 .credentials.yaml copy) verified zero-setup personal mode, team template lifecycle, config/edit retention across restart, real DeepSeek LLM turn (nonce containment), and packed third-party tarball lifecycle.',
      caseSlug: 'e06-live-dsh',
    })

    const eligibility = evaluateReleaseGateEligibility(emitted.manifest, {
      manifestDir: emitted.written.dir,
    })
    if (!eligibility.eligible) {
      throw new Error(`E06 live manifest failed release-gate eligibility: ${eligibility.reasons.join('; ')}`)
    }

    return {
      testId: 'E06',
      status: 'PASS',
      releaseGateEligible: true,
      manifest: emitted.manifest,
      written: emitted.written,
    }
  } finally {
    if (host) await cleanupDisposableDshHost(host)
    rmSync(workDir, { recursive: true, force: true })
  }
}
