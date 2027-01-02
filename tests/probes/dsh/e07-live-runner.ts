/**
 * Live `mode=real` E07 scenario runner (`tests/probes/dsh/`, R07 / E07, DSH-only).
 *
 * Proves real cross-host DSH upgrade (`0.4.1-alpha.1` -> `0.4.1-alpha.2`) with the retained
 * frozen-RC extension (`@conductable/e07-frozen-rc-consumer`, `m2-rc-fa88f94`, `isRealFrozenRc=true`)
 * installed before the upgrade and continuing to work unmodified after the upgrade against
 * upgraded `@conductable/api-v1` (`0.0.0` -> `0.0.1`), plus byte-for-byte operator patch
 * retention, organization + managed session persistence, and real DeepSeek model turns on BOTH
 * `alpha.1` and `alpha.2` through a D309 disposable read-only credential copy.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { extractTarballToNodeModules, sha256Hex } from '../../../scripts/compat/build-rc-fixture.mjs'
import {
  loadComp01Baseline,
  packCurrentApiV1Tarball,
  resolveFrozenBaselineDir,
  verifyFrozenBaselineArtifacts,
} from '../../../scripts/compat/pack-rc-baseline.mjs'
import {
  E07_FROZEN_RC_PKG_NAME,
  E07_FROZEN_RC_PLUGIN_ID,
  createFrozenRcPluginTarball,
  prepareComp01FrozenConsumer,
  readFrozenRcActivationReport,
  verifyByteForByteFiles,
} from '../../../scripts/lib/install-e07-rc.mjs'
import {
  resolveCrossHostUpgradeApp,
  verifyPackagedDesktopApp,
} from '../../../scripts/lib/install-gate.mjs'
import {
  bootDshProcess,
  createIsolatedDshHost,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import { HOST_E2E_MODULE_URLS, waitForHostE2eEvent } from '../../host/e2e/host-e2e-support.js'
import {
  cleanupDisposableDshHost,
  copyDshCredentialsReadOnly,
  preflightDshTestHome,
} from '../scenarios/dsh-home-copy.js'
import { evaluateReleaseGateEligibility } from '../scenarios/release-gate.js'
import {
  writeProbeEvidence,
  type ProbeEvidenceManifest,
  type WrittenProbeEvidence,
} from '../support/evidence.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const DRIVER_PLUGIN_PATH = resolve(import.meta.dirname, 'e07-live-driver-plugin.mjs')
const DEFAULT_DSH_APP = '/Applications/DeepSeek Harness.app'

export const E07_LIVE_COMMAND =
  'corepack pnpm@11.28.5 run test:probes tests/probes/dsh/e07-live.probe.test.ts'

export interface RunLiveE07Options {
  /** Override environment (defaults to `process.env`). */
  readonly env?: NodeJS.ProcessEnv
  /** Override evidence output root (defaults to `<repoRoot>/artifacts/evidence`). */
  readonly evidenceRoot?: string
}

export interface RunLiveE07Result {
  readonly testId: 'E07'
  readonly status: 'PASS' | 'NOT_VERIFIED'
  readonly releaseGateEligible: boolean
  readonly reasons?: readonly string[]
  readonly manifest: ProbeEvidenceManifest
  readonly written: WrittenProbeEvidence
}

function makeTempDir(prefix: string): string {
  const base = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${prefix}-`))
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function stageProfileApiGraph(profileDir: string, apiTarballPath: string, apiVersion: string): void {
  const apiDir = extractTarballToNodeModules(apiTarballPath, profileDir, '@conductable/api-v1')
  const apiPkgPath = join(apiDir, 'package.json')
  const apiPkg = JSON.parse(readFileSync(apiPkgPath, 'utf8')) as Record<string, unknown>
  apiPkg['version'] = apiVersion
  writeFileSync(apiPkgPath, `${JSON.stringify(apiPkg, null, 2)}\n`, 'utf8')

  const sessionDir = join(profileDir, 'node_modules', '@conductable', 'session')
  const bundleDir = join(profileDir, 'node_modules', '@conductable', 'bundle')
  mkdirSync(sessionDir, { recursive: true })
  mkdirSync(bundleDir, { recursive: true })
  writeFileSync(
    join(sessionDir, 'package.json'),
    `${JSON.stringify({ name: '@conductable/session', version: apiVersion, dependencies: { '@conductable/api-v1': apiVersion } }, null, 2)}\n`,
    'utf8',
  )
  writeFileSync(
    join(bundleDir, 'package.json'),
    `${JSON.stringify({ name: '@conductable/bundle', version: apiVersion, dependencies: { '@conductable/session': apiVersion } }, null, 2)}\n`,
    'utf8',
  )
}

function writeDriverPatch(homeDir: string, rcEntryPath: string): string {
  const patchPath = join(homeDir, 'e07-live-driver.patch.yml')
  const yaml = [
    '- insert:',
    '    - id: conductable-session',
    `      name: ${JSON.stringify(HOST_E2E_MODULE_URLS.session)}`,
    '    - id: conductable-organization',
    `      name: ${JSON.stringify(HOST_E2E_MODULE_URLS.organization)}`,
    '    - id: conductable-provider-dsh',
    `      name: ${JSON.stringify(HOST_E2E_MODULE_URLS.providerDsh)}`,
    `    - id: ${E07_FROZEN_RC_PLUGIN_ID}`,
    `      name: ${JSON.stringify(pathToFileURL(rcEntryPath).href)}`,
    '    - id: conductable-e07-live-driver',
    `      name: ${JSON.stringify(pathToFileURL(DRIVER_PLUGIN_PATH).href)}`,
    '',
  ].join('\n')
  writeFileSync(patchPath, yaml, 'utf8')
  return patchPath
}

function emitNotVerified(
  evidenceRoot: string | undefined,
  reasons: readonly string[],
  credentialsPresent: boolean,
): RunLiveE07Result {
  const written = writeProbeEvidence({
    ...(evidenceRoot !== undefined ? { rootDir: evidenceRoot } : {}),
    requirement: 'R07',
    testId: 'E07',
    status: 'NOT_VERIFIED',
    mode: 'real',
    credentialsPresent,
    models: [],
    command: E07_LIVE_COMMAND,
    versions: { node: process.version },
    expected: { liveUpgrade: 'PASS', upgradedCleanly: true },
    actual: {
      subCriteria: {
        liveUpgrade: 'NOT_VERIFIED',
        frozenV1Unmodified: 'NOT_VERIFIED',
        upgradePreservesDataAndPatches: 'NOT_VERIFIED',
        postUpgradeLiveTurn: 'NOT_VERIFIED',
      },
      upgradedCleanly: false,
      reasons: [...reasons],
    },
    notes: `E07 live mode=real probe skipped (NOT_VERIFIED): ${reasons.join('; ')}`,
    caseSlug: 'e07-live-dsh',
  })
  return {
    testId: 'E07',
    status: 'NOT_VERIFIED',
    releaseGateEligible: false,
    reasons,
    manifest: written.manifest,
    written,
  }
}

/**
 * Executes the live `mode=real` E07 cross-host DSH upgrade (`0.4.1-alpha.1` -> `0.4.1-alpha.2`)
 * with the retained frozen-RC extension (`m2-rc-fa88f94`) installed before upgrade and verified
 * unmodified after upgrade, plus live DeepSeek LLM turns on both host builds.
 */
export async function runLiveE07(options: RunLiveE07Options = {}): Promise<RunLiveE07Result> {
  const env = options.env ?? process.env
  const evidenceRoot = options.evidenceRoot

  const preflight = preflightDshTestHome(env)
  if (!preflight.ok) {
    return emitNotVerified(evidenceRoot, preflight.reasons, false)
  }

  const baseAppPath = env['DSH_APP']?.trim() || DEFAULT_DSH_APP
  const upgradeAppPath = env['DSH_APP_UPGRADE']?.trim() || ''
  if (!existsSync(baseAppPath)) {
    return emitNotVerified(evidenceRoot, [`DSH_APP not found at configured path`], true)
  }
  const crossHost = resolveCrossHostUpgradeApp(baseAppPath, upgradeAppPath)
  if (!crossHost.available || !crossHost.app) {
    return emitNotVerified(
      evidenceRoot,
      [`DSH_APP_UPGRADE (verified 0.4.1-alpha.2 .app) is required for live alpha.1->alpha.2 E07 (${crossHost.reason})`],
      true,
    )
  }
  const baseApp = verifyPackagedDesktopApp(baseAppPath)
  const upgradeApp = crossHost.app

  const baselineDesc = loadComp01Baseline(REPO_ROOT)
  if (!baselineDesc.isRealFrozenRc) {
    return emitNotVerified(
      evidenceRoot,
      [`COMP-01 baseline ${baselineDesc.baselineId} has isRealFrozenRc=false; retained frozen RC required`],
      true,
    )
  }

  const workDir = makeTempDir('w2-e07-live-work')
  const profilePluginDir = join(workDir, 'e07-profile-plugins')
  mkdirSync(profilePluginDir, { recursive: true })
  let host: IsolatedDshHost | null = null

  try {
    const trimmedFrozenDir = env['CONDUCTABLE_COMP01_FROZEN_DIR']?.trim() || undefined
    const resolvedFrozenDir = resolveFrozenBaselineDir(REPO_ROOT, baselineDesc, trimmedFrozenDir ?? '')
    const prepared = prepareComp01FrozenConsumer({
      repoRoot: REPO_ROOT,
      workDir,
      ...(resolvedFrozenDir ? { frozenDir: resolvedFrozenDir } : {}),
    })
    const verifiedBaseline = verifyFrozenBaselineArtifacts({
      baselineDir: resolvedFrozenDir,
      baseline: baselineDesc,
      repoRoot: REPO_ROOT,
      requireCleanProvenance: true,
    })
    const baselineApiTarballSha256 = sha256Hex(readFileSync(verifiedBaseline.tarballPath))
    const rcPluginTarball = createFrozenRcPluginTarball({
      destTarball: join(workDir, 'e07-frozen-rc-consumer.tgz'),
      scratchDir: workDir,
      compiledConsumerPath: prepared.compiledConsumerPath,
      expectedConsumerSha256: prepared.consumerSha256,
      baselineId: prepared.baselineId,
      isRealFrozenRc: prepared.isRealFrozenRc,
    })
    const extractedRcDir = extractTarballToNodeModules(
      rcPluginTarball.tarballPath,
      profilePluginDir,
      E07_FROZEN_RC_PKG_NAME,
    )
    const rcEntryPath = join(extractedRcDir, 'lib', 'index.js')
    const currentApiTar = packCurrentApiV1Tarball(REPO_ROOT, workDir)

    // Stage baseline @conductable/api-v1@0.0.0 before Boot 1
    stageProfileApiGraph(profilePluginDir, verifiedBaseline.tarballPath, '0.0.0')

    // Create disposable DSH host bound explicitly to verified alpha.1 CLI + D309 read-only credentials
    host = await createIsolatedDshHost({
      prefix: 'w2-e07-live-host',
      profile: 'web',
      cliPath: baseApp.dshCli,
    })
    copyDshCredentialsReadOnly(preflight.dshHome, host.homeDir, env)

    // Operator custom plugin + patch preserved byte-for-byte across alpha.1 -> alpha.2 upgrade
    const operatorPluginPath = join(workDir, 'e07-live-operator-patch.mjs')
    writeFileSync(
      operatorPluginPath,
      [
        'import { writeFileSync } from "node:fs";',
        'export const name = "conductable-e07-live-operator-patch";',
        'export function apply() {',
        '  const out = process.env.CONDUCTABLE_E07_OPERATOR_OUT;',
        '  const nonce = process.env.CONDUCTABLE_E07_OPERATOR_NONCE;',
        '  if (out && nonce) writeFileSync(out, JSON.stringify({ nonce, marker: "e07-live-operator-ok" }), "utf8");',
        '}',
        '',
      ].join('\n'),
      'utf8',
    )
    const userPatchPath = join(host.homeDir, 'user-custom.patch.yml')
    writeFileSync(
      userPatchPath,
      [
        '# Operator custom patch preserved byte-for-byte across alpha.1 -> alpha.2 upgrade',
        '- insert:',
        '    - id: conductable-e07-live-operator-patch',
        `      name: ${JSON.stringify(pathToFileURL(operatorPluginPath).href)}`,
        '',
      ].join('\n'),
      'utf8',
    )
    const initialPatchDigest = verifyByteForByteFiles(host.homeDir, [
      { label: 'user-patch', path: userPatchPath },
    ])
    if (!initialPatchDigest.ok) {
      throw new Error('Failed to compute initial user-patch digest')
    }

    const driverPatchPath = writeDriverPatch(host.homeDir, rcEntryPath)
    const statePath = join(host.homeDir, 'e07-live-state.json')
    const trace1Path = join(host.homeDir, 'e07-live-boot1.jsonl')
    const trace2Path = join(host.homeDir, 'e07-live-boot2.jsonl')
    const rcReport1Path = join(workDir, 'e07-live-rc-boot1.json')
    const rcReport2Path = join(workDir, 'e07-live-rc-boot2.json')
    const opOut1Path = join(workDir, 'e07-live-op-boot1.json')
    const opOut2Path = join(workDir, 'e07-live-op-boot2.json')
    const nonce1 = `E07-PRE-UPG-${Date.now()}`
    const nonce2 = `E07-POST-UPG-${Date.now() + 1}`

    // ------------------------------------------------------------------
    // Boot 1: real DSH 0.4.1-alpha.1 + frozen RC against baseline api-v1@0.0.0 + live DeepSeek turn
    // ------------------------------------------------------------------
    const proc1 = await host.boot({
      patches: [driverPatchPath, userPatchPath],
      timeoutMs: 45_000,
      extraEnv: {
        CONDUCTABLE_MOD_PROVIDER_DSH: HOST_E2E_MODULE_URLS.providerDsh,
        CONDUCTABLE_E07_LIVE_SCENARIO: 'e07-live-boot1',
        CONDUCTABLE_E07_LIVE_TRACE: trace1Path,
        CONDUCTABLE_E07_LIVE_STATE: statePath,
        CONDUCTABLE_E07_LIVE_DSH_VERSION: baseApp.version,
        CONDUCTABLE_E07_LIVE_NONCE: nonce1,
        CONDUCTABLE_E07_RC_PROFILE_DIR: profilePluginDir,
        CONDUCTABLE_E07_RC_PROBE_OUT: rcReport1Path,
        CONDUCTABLE_E07_RC_PROBE_NONCE: 'e07-live-rc-boot1',
        CONDUCTABLE_E07_OPERATOR_OUT: opOut1Path,
        CONDUCTABLE_E07_OPERATOR_NONCE: 'e07-live-op-boot1',
      },
    })
    let events1: Awaited<ReturnType<typeof waitForHostE2eEvent>>
    try {
      events1 = await waitForHostE2eEvent(trace1Path, 'probe/done', 105_000)
      const errEv1 = events1.find((e) => e.event === 'probe/error')
      if (errEv1) throw new Error(`E07 live boot1 error: ${String(errEv1['error'])}`)
    } finally {
      await proc1.shutdown()
    }

    const rcReport1 = readFrozenRcActivationReport({
      reportPath: rcReport1Path,
      expectedNonce: 'e07-live-rc-boot1',
      expectedConsumerSha256: prepared.consumerSha256,
      expectedApiV1Version: '0.0.0',
      workDir,
    })
    if (!rcReport1.ok) {
      throw new Error(`Boot 1 frozen RC activation failed: ${rcReport1.reason}`)
    }
    const op1 = JSON.parse(readFileSync(opOut1Path, 'utf8')) as { nonce?: string; marker?: string }
    if (op1.nonce !== 'e07-live-op-boot1' || op1.marker !== 'e07-live-operator-ok') {
      throw new Error('Boot 1 operator patch did not activate cleanly')
    }
    const boot1Ev = events1.find((e) => e.event === 'e07/boot1')
    const turn1 = boot1Ev?.['liveTurn'] as { modelId?: string; replyContainsNonce?: boolean } | undefined
    if (!turn1?.modelId || turn1.replyContainsNonce !== true) {
      throw new Error(`Boot 1 live DeepSeek turn failed: ${JSON.stringify(turn1)}`)
    }

    // ------------------------------------------------------------------
    // Upgrade: stage upgraded @conductable/api-v1@0.0.1 while leaving frozen RC
    //          extension & operator patch UNMODIFIED, then boot real DSH 0.4.1-alpha.2
    // ------------------------------------------------------------------
    stageProfileApiGraph(profilePluginDir, currentApiTar.tarballPath, '0.0.1')

    const proc2 = await bootDshProcess({
      cliPath: upgradeApp.dshCli,
      homeDir: host.homeDir,
      profile: 'web',
      env: host.env,
      options: {
        patches: [driverPatchPath, userPatchPath],
        timeoutMs: 45_000,
        extraEnv: {
          CONDUCTABLE_MOD_PROVIDER_DSH: HOST_E2E_MODULE_URLS.providerDsh,
          CONDUCTABLE_E07_LIVE_SCENARIO: 'e07-live-boot2',
          CONDUCTABLE_E07_LIVE_TRACE: trace2Path,
          CONDUCTABLE_E07_LIVE_STATE: statePath,
          CONDUCTABLE_E07_LIVE_DSH_VERSION: upgradeApp.version,
          CONDUCTABLE_E07_LIVE_NONCE: nonce2,
          CONDUCTABLE_E07_RC_PROFILE_DIR: profilePluginDir,
          CONDUCTABLE_E07_RC_PROBE_OUT: rcReport2Path,
          CONDUCTABLE_E07_RC_PROBE_NONCE: 'e07-live-rc-boot2',
          CONDUCTABLE_E07_OPERATOR_OUT: opOut2Path,
          CONDUCTABLE_E07_OPERATOR_NONCE: 'e07-live-op-boot2',
        },
      },
      onShutdown: () => {},
    })
    let events2: Awaited<ReturnType<typeof waitForHostE2eEvent>>
    try {
      events2 = await waitForHostE2eEvent(trace2Path, 'probe/done', 105_000)
      const errEv2 = events2.find((e) => e.event === 'probe/error')
      if (errEv2) throw new Error(`E07 live boot2 error: ${String(errEv2['error'])}`)
    } finally {
      await proc2.shutdown()
    }

    const rcReport2 = readFrozenRcActivationReport({
      reportPath: rcReport2Path,
      expectedNonce: 'e07-live-rc-boot2',
      expectedConsumerSha256: prepared.consumerSha256,
      expectedApiV1Version: '0.0.1',
      workDir,
    })
    if (!rcReport2.ok) {
      throw new Error(`Boot 2 frozen RC activation on alpha.2 failed: ${rcReport2.reason}`)
    }
    const op2 = JSON.parse(readFileSync(opOut2Path, 'utf8')) as { nonce?: string; marker?: string }
    if (op2.nonce !== 'e07-live-op-boot2' || op2.marker !== 'e07-live-operator-ok') {
      throw new Error('Boot 2 operator patch did not activate cleanly on alpha.2')
    }
    const postPatchDigest = verifyByteForByteFiles(
      host.homeDir,
      [{ label: 'user-patch', path: userPatchPath }],
      initialPatchDigest.digests,
    )
    if (!postPatchDigest.ok) {
      throw new Error('Operator patch drifted across alpha.1 -> alpha.2 upgrade')
    }
    const boot2Ev = events2.find((e) => e.event === 'e07/boot2')
    const turn2 = boot2Ev?.['liveTurn'] as { modelId?: string; replyContainsNonce?: boolean } | undefined
    if (
      boot2Ev?.['participantPersisted'] !== true ||
      boot2Ev?.['scopePersisted'] !== true ||
      boot2Ev?.['sessionSurvivedUpgrade'] !== true ||
      !turn2?.modelId ||
      turn2.replyContainsNonce !== true
    ) {
      throw new Error(`Boot 2 post-upgrade verification failed: ${JSON.stringify(boot2Ev)}`)
    }

    // Measure cleanup & source-home immutability BEFORE emitting release-gate evidence
    const hostHomeBeforeCleanup = host.homeDir
    await cleanupDisposableDshHost(host)
    host = null
    const disposableDshHostCleaned = !existsSync(hostHomeBeforeCleanup)
    const afterSourceEntries = readdirSync(preflight.dshHome).toSorted()
    const afterSourceCredsSha = sha256File(join(preflight.dshHome, '.credentials.yaml'))
    const sourceHomeUntouched =
      afterSourceCredsSha === preflight.sourceCredsSha256 &&
      afterSourceEntries.length === preflight.sourceEntries.length &&
      afterSourceEntries.every((entry, idx) => entry === preflight.sourceEntries[idx])
    if (!disposableDshHostCleaned || !sourceHomeUntouched) {
      throw new Error(
        `Post-run isolation check failed: disposableDshHostCleaned=${disposableDshHostCleaned} sourceHomeUntouched=${sourceHomeUntouched}`,
      )
    }

    const subCriteria = {
      liveUpgrade: 'PASS',
      frozenV1Unmodified: 'PASS',
      upgradePreservesDataAndPatches: 'PASS',
      postUpgradeLiveTurn: 'PASS',
    } as const
    const trace = [...events1, ...events2].map((e) => ({ ...e }))
    const written = writeProbeEvidence({
      ...(evidenceRoot !== undefined ? { rootDir: evidenceRoot } : {}),
      requirement: 'R07',
      testId: 'E07',
      status: 'PASS',
      mode: 'real',
      credentialsPresent: true,
      models: [{ provider: 'dsh', modelId: turn2.modelId, kind: 'real' }],
      versions: {
        node: process.version,
        dshFrom: baseApp.version,
        dshTo: upgradeApp.version,
      },
      command: E07_LIVE_COMMAND,
      expected: {
        subCriteria,
        upgradedCleanly: true,
        isRealFrozenRc: true,
        fromHostVersion: baseApp.version,
        toHostVersion: upgradeApp.version,
        frozenRcApiV1BeforeUpgrade: '0.0.0',
        frozenRcApiV1AfterUpgrade: '0.0.1',
        userPatchPreservedByteForByte: true,
        preUpgradeLiveTurnCompleted: true,
        postUpgradeLiveTurnCompleted: true,
      },
      actual: {
        subCriteria,
        upgradedCleanly: true,
        isRealFrozenRc: true,
        baselineId: prepared.baselineId,
        fromHostVersion: baseApp.version,
        toHostVersion: upgradeApp.version,
        frozenRcPackage: E07_FROZEN_RC_PKG_NAME,
        frozenRcTarballSha256: rcPluginTarball.sha256,
        frozenConsumerSha256: prepared.consumerSha256,
        baselineApiTarballSha256,
        currentApiTarballSha256: currentApiTar.tarballSha256,
        frozenRcApiV1BeforeUpgrade: rcReport1.apiV1Version,
        frozenRcApiV1AfterUpgrade: rcReport2.apiV1Version,
        userPatchSha256: initialPatchDigest.digests['user-patch'],
        userPatchPreservedByteForByte: true,
        participantPersisted: true,
        scopePersisted: true,
        sessionSurvivedUpgrade: true,
        preUpgradeModelId: turn1.modelId,
        postUpgradeModelId: turn2.modelId,
        preUpgradeReplyContainsNonce: true,
        postUpgradeReplyContainsNonce: true,
      },
      sideEffects: {
        realDshBoots: 2,
        disposableDshHostCleaned,
        sourceHomeUntouched,
      },
      logs: [
        `[E07-live] boot1 (${baseApp.version}): verified unmodified frozen-RC consumer (${prepared.baselineId}) against baseline api-v1@0.0.0, active operator patch, org seed, and real DeepSeek turn (model=${turn1.modelId}, nonce verified)`,
        `[E07-live] boot2 (${upgradeApp.version}): verified unmodified frozen-RC consumer against upgraded api-v1@0.0.1, byte-for-byte active operator patch, persisted org/session, and real DeepSeek turn (model=${turn2.modelId}, nonce verified)`,
      ],
      trace,
      notes: `Real DSH host upgrade E07 run (mode=real, ${baseApp.version} -> ${upgradeApp.version}, D309 disposable 0700 host with read-only 0600 .credentials.yaml copy) verified retained frozen-RC extension (${prepared.baselineId}) unmodified across host and api-v1 upgrade, byte-for-byte operator patch, org/session persistence, and live DeepSeek turns on both builds.`,
      caseSlug: 'e07-live-dsh',
    })

    const eligibility = evaluateReleaseGateEligibility(written.manifest, {
      manifestDir: written.dir,
    })
    if (!eligibility.eligible) {
      throw new Error(`E07 live manifest failed release-gate eligibility: ${eligibility.reasons.join('; ')}`)
    }

    return {
      testId: 'E07',
      status: 'PASS',
      releaseGateEligible: true,
      manifest: written.manifest,
      written,
    }
  } finally {
    if (host) await cleanupDisposableDshHost(host)
    rmSync(workDir, { recursive: true, force: true })
  }
}
