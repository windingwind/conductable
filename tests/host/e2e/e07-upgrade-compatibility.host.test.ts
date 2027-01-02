/**
 * Wave-2 real-DSH-host E07 scenario driver (`tests/host/e2e/`, spec p.36; ADR-0004, ADR-0008).
 *
 * Composes L4's E07 frozen-RC plugin packaging & byte-for-byte user-file verification
 * (`scripts/lib/install-e07-rc.mjs`, #183), L6's test-v2 coexistence & range-refusal contract
 * (#175), and L8's real-DSH-host multi-boot harness across three real DSH process boots:
 * - Boot 1: activates the packed unmodified `@conductable/e07-frozen-rc-consumer` plugin inside
 *   the real DSH host (validated via `readFrozenRcActivationReport`), seeds `team-two-level-conductor`
 *   + user edit, verifies v1 + test-v2 provider/policy coexistence, and verifies incompatible
 *   API-range refusal with zero partial registration and live v1/v2 providers surviving.
 * - Boot 2 (upgraded real DSH process): verifies byte-for-byte user patch preservation via
 *   `verifyByteForByteFiles`, persisted template/worker state, fresh-nonce RC consumer activation
 *   against upgraded `@conductable/api-v1` (`0.0.1`), and applies a post-upgrade edit.
 * - Boot 3 (after SQLite rollback): verifies user patch file remains byte-for-byte identical and
 *   organization state rolled back cleanly to the pre-upgrade worker name and template history.
 *
 * Run via: `corepack pnpm@11.28.5 run test:host tests/host/e2e/e07-upgrade-compatibility.host.test.ts`
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { buildApiReport } from '../../../scripts/api-report.mjs'
import { extractTarballToNodeModules, sha256Hex } from '../../../scripts/compat/build-rc-fixture.mjs'
import {
  loadComp01Baseline,
  packCurrentApiV1Tarball,
  verifyFrozenBaselineArtifacts,
} from '../../../scripts/compat/pack-rc-baseline.mjs'
import {
  E07_FROZEN_RC_PKG_NAME,
  createFrozenRcPluginTarball,
  prepareComp01FrozenConsumer,
  readFrozenRcActivationReport,
  verifyByteForByteFiles,
} from '../../../scripts/lib/install-e07-rc.mjs'
import {
  createIsolatedDshHost,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import { emitAndValidateHostScenarioEvidence } from './host-evidence.js'
import {
  HOST_E2E_MODULE_URLS,
  waitForHostE2eEvent,
  writeHostE2ePatchFile,
} from './host-e2e-support.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const HOST_COMMAND = 'corepack pnpm@11.28.5 run test:host tests/host/e2e/e07-upgrade-compatibility.host.test.ts'
const EXAMPLE_PROVIDER_URL = pathToFileURL(resolve(REPO_ROOT, 'examples/provider/lib/index.js')).href

function baseModuleEnv(): Record<string, string> {
  return {
    CONDUCTABLE_MOD_SESSION: HOST_E2E_MODULE_URLS.session,
    CONDUCTABLE_MOD_ORG: HOST_E2E_MODULE_URLS.organization,
    CONDUCTABLE_MOD_MSG: HOST_E2E_MODULE_URLS.messaging,
    CONDUCTABLE_MOD_TOOLS: HOST_E2E_MODULE_URLS.agentTools,
    CONDUCTABLE_MOD_PROVIDER_DSH: HOST_E2E_MODULE_URLS.providerDsh,
    CONDUCTABLE_MOD_EXAMPLE_PROVIDER: EXAMPLE_PROVIDER_URL,
  }
}

function makeTempDir(prefix: string): string {
  const base = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${prefix}-`))
}

/**
 * Stages a minimal bundle -> session -> api-v1 package graph inside `profileDir/node_modules`
 * with the packed `@conductable/api-v1` tarball stamped to `apiVersion`, matching the exact
 * resolution path used by L4's `@conductable/e07-frozen-rc-consumer` plugin.
 */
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

function findProfileSqlitePath(homeDir: string, filename: string): string {
  const direct = join(homeDir, 'data', 'profiles', 'web', filename)
  if (existsSync(direct)) return direct
  const out = execFileSync('find', [homeDir, '-name', filename, '-type', 'f'], { encoding: 'utf8' })
    .split(/\r?\n/)
    .map(s => s.trim())
    .find(Boolean)
  if (!out) throw new Error(`Could not locate ${filename} under ${homeDir}`)
  return out
}

function ensureBaselineCommitAvailable(repoRoot: string, gitRef: string): void {
  try {
    execFileSync('git', ['rev-parse', '--verify', `${gitRef}^{commit}`], { cwd: repoRoot, stdio: 'ignore' })
  } catch {
    execFileSync('git', ['fetch', '--no-tags', '--depth=1', 'origin', gitRef], { cwd: repoRoot, stdio: 'ignore' })
  }
}

describe('Wave-2 real-DSH-host E07 scenario driver (upgrade compatibility, v1+v2 coexistence, rollback)', () => {
  const hosts: IsolatedDshHost[] = []
  const tempDirs: string[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it('E07 (real DSH host): verifies packed RC consumer activation across api-v1 upgrade, v1+v2 coexistence, range refusal, byte-for-byte user patch, and rollback', async () => {
    const host = await createIsolatedDshHost({ prefix: 'w2-host-e07', profile: 'web' })
    hosts.push(host)
    const workDir = makeTempDir('w2-host-e07-work')
    const evidenceRoot = join(workDir, 'evidence')
    const profilePluginDir = join(workDir, 'e07-profile-plugins')
    const backupDir = join(workDir, 'sqlite-backup')
    tempDirs.push(workDir)
    mkdirSync(profilePluginDir, { recursive: true })
    mkdirSync(backupDir, { recursive: true })

    // Prepare L4's packed unmodified COMP-01 RC consumer plugin tarball + baseline & candidate @conductable/api-v1 tarballs.
    const trimmedFrozenDir = process.env['CONDUCTABLE_COMP01_FROZEN_DIR']?.trim() || undefined
    const baselineDesc = loadComp01Baseline(REPO_ROOT)
    if (!trimmedFrozenDir && !baselineDesc.isRealFrozenRc) {
      ensureBaselineCommitAvailable(REPO_ROOT, baselineDesc.gitRef)
    }
    const prepared = prepareComp01FrozenConsumer({
      repoRoot: REPO_ROOT,
      workDir,
      ...(trimmedFrozenDir ? { frozenDir: trimmedFrozenDir } : {}),
    })
    expect(prepared.isRealFrozenRc).toBe(baselineDesc.isRealFrozenRc)
    const baselineApiTarballPath =
      baselineDesc.isRealFrozenRc || trimmedFrozenDir
        ? verifyFrozenBaselineArtifacts({
            baselineDir: trimmedFrozenDir,
            baseline: baselineDesc,
            repoRoot: REPO_ROOT,
            requireCleanProvenance: baselineDesc.isRealFrozenRc,
          }).tarballPath
        : (() => {
            const baseRoot = resolve(dirname(prepared.compiledConsumerPath), '../..')
            const manifest = JSON.parse(readFileSync(join(baseRoot, 'baseline-manifest.json'), 'utf8')) as {
              tarball: string
            }
            return resolve(baseRoot, manifest.tarball)
          })()
    const baselineApiTarballSha256 = sha256Hex(readFileSync(baselineApiTarballPath))
    const rcPluginTarball = createFrozenRcPluginTarball({
      destTarball: join(workDir, 'e07-frozen-rc-consumer.tgz'),
      scratchDir: workDir,
      compiledConsumerPath: prepared.compiledConsumerPath,
      expectedConsumerSha256: prepared.consumerSha256,
      baselineId: prepared.baselineId,
      isRealFrozenRc: prepared.isRealFrozenRc,
    })
    extractTarballToNodeModules(rcPluginTarball.tarballPath, profilePluginDir, E07_FROZEN_RC_PKG_NAME)
    const currentApiTar = packCurrentApiV1Tarball(REPO_ROOT, workDir)
    expect(currentApiTar.tarballSha256).not.toBe(baselineApiTarballSha256)

    // Boot 1 stages the real BASELINE @conductable/api-v1 tarball.
    stageProfileApiGraph(profilePluginDir, baselineApiTarballPath, '0.0.0')
    const stagedApiDir = join(profilePluginDir, 'node_modules', '@conductable', 'api-v1')
    const baselineApiReportSha = sha256Hex(buildApiReport(stagedApiDir))

    // Seed a valid operator-owned Cordis plugin + patch file loaded on ALL THREE boots and verify
    // both its observable activation effect AND byte-for-byte patch preservation.
    const operatorPluginPath = join(workDir, 'user-operator-plugin.mjs')
    writeFileSync(
      operatorPluginPath,
      [
        'import { writeFileSync } from "node:fs";',
        'export const name = "conductable-e07-operator-patch";',
        'export function apply() {',
        '  const out = process.env.CONDUCTABLE_E07_OPERATOR_OUT;',
        '  const nonce = process.env.CONDUCTABLE_E07_OPERATOR_NONCE;',
        '  if (out && nonce) writeFileSync(out, JSON.stringify({ nonce, marker: "operator-patch-active-v1" }), "utf8");',
        '}',
        '',
      ].join('\n'),
      'utf8',
    )
    const userPatchPath = join(host.homeDir, 'user-custom.patch.yml')
    writeFileSync(
      userPatchPath,
      [
        '# Operator custom patch loaded on all three boots and preserved byte-for-byte',
        '- insert:',
        '    - id: conductable-e07-operator-patch',
        `      name: ${JSON.stringify(operatorPluginPath)}`,
        '',
      ].join('\n'),
      'utf8',
    )
    const initialUserFiles = verifyByteForByteFiles(host.homeDir, [{ label: 'user-patch', path: userPatchPath }])
    expect(initialUserFiles.ok).toBe(true)

    const patchFile = writeHostE2ePatchFile(host.homeDir)
    const statePath = join(host.homeDir, 'e07-state.json')
    const trace1Path = join(host.homeDir, 'e07-boot1.jsonl')
    const trace2Path = join(host.homeDir, 'e07-boot2.jsonl')
    const trace3Path = join(host.homeDir, 'e07-boot3.jsonl')
    const rcReport1Path = join(workDir, 'e07-rc-report-boot1.json')
    const rcReport2Path = join(workDir, 'e07-rc-report-boot2.json')
    const rcReport3Path = join(workDir, 'e07-rc-report-boot3.json')
    const opOut1Path = join(workDir, 'e07-op-boot1.json')
    const opOut2Path = join(workDir, 'e07-op-boot2.json')
    const opOut3Path = join(workDir, 'e07-op-boot3.json')

    // ------------------------------------------------------------------
    // Boot 1: v1+v2 coexistence, range refusal, zero partial registration,
    //         RC consumer activation against BASELINE api-v1@0.0.0, seed template + edit
    // ------------------------------------------------------------------
    const proc1 = await host.boot({
      patches: [patchFile, userPatchPath],
      timeoutMs: 45_000,
      extraEnv: {
        ...baseModuleEnv(),
        CONDUCTABLE_HOST_E2E_SCENARIO: 'e07-boot1',
        CONDUCTABLE_HOST_E2E_TRACE: trace1Path,
        CONDUCTABLE_HOST_E2E_STATE: statePath,
        CONDUCTABLE_E07_RC_PROFILE_DIR: profilePluginDir,
        CONDUCTABLE_E07_RC_PROBE_OUT: rcReport1Path,
        CONDUCTABLE_E07_RC_PROBE_NONCE: 'e07-boot1-nonce',
        CONDUCTABLE_E07_OPERATOR_OUT: opOut1Path,
        CONDUCTABLE_E07_OPERATOR_NONCE: 'e07-op-boot1',
      },
    })
    let events1: Awaited<ReturnType<typeof waitForHostE2eEvent>>
    try {
      events1 = await waitForHostE2eEvent(trace1Path, 'probe/done', 30_000)
      expect(events1.find(e => e.event === 'probe/error')).toBeUndefined()
    } finally {
      await proc1.shutdown()
    }

    expect(JSON.parse(readFileSync(opOut1Path, 'utf8'))).toEqual({
      nonce: 'e07-op-boot1',
      marker: 'operator-patch-active-v1',
    })
    const rcReport1 = readFrozenRcActivationReport({
      reportPath: rcReport1Path,
      expectedNonce: 'e07-boot1-nonce',
      expectedConsumerSha256: prepared.consumerSha256,
      expectedApiV1Version: '0.0.0',
      workDir,
    })
    expect(rcReport1.ok).toBe(true)

    const boot1 = events1.find(e => e.event === 'e07/boot1')
    expect(boot1).toBeDefined()
    expect(boot1?.['sessionV2ServiceMajor']).toBe(2)
    expect(boot1?.['orgV2ServiceMajor']).toBe(2)
    expect(boot1?.['sessionV2ClientMajor']).toBe(2)
    expect(boot1?.['orgV2ClientMajor']).toBe(2)
    expect(boot1?.['distinctSessionIds']).toBe(true)
    expect(boot1?.['v1ListHasBoth']).toBe(true)
    expect(boot1?.['v2ListHasBoth']).toBe(true)
    expect(boot1?.['v1ViaV2Title']).toBe('E07 Host V1 Session')
    expect(boot1?.['v2ViaV1Title']).toBe('E07 Host V2 Session')
    expect(boot1?.['deniedByV2Allowed']).toBe(false)
    expect(boot1?.['allowedAfterPolicyDispose']).toBe(true)
    expect(boot1?.['postRefusalV1Title']).toBe('Post-Refusal Host V1')
    expect(boot1?.['postRefusalV2Title']).toBe('Post-Refusal Host V2')
    const refusals = boot1?.['refusals'] as Record<string, { threw: boolean; code: string; message: string }>
    expect(refusals['refuseV2Old']?.code).toBe('UNSUPPORTED')
    expect(refusals['refuseV2Old']?.message).toContain('^1.0.0')
    expect(refusals['refuseV2New']?.code).toBe('UNSUPPORTED')
    expect(refusals['refuseV2New']?.message).toContain('^3.0.0')
    expect(refusals['refuseV1New']?.code).toBe('UNSUPPORTED')
    expect(refusals['refuseV1New']?.message).toContain('^2.0.0')
    expect(refusals['refusePolicyOld']?.code).toBe('UNSUPPORTED')
    expect(refusals['refusePolicyNew']?.code).toBe('UNSUPPORTED')

    // Backup pre-upgrade SQLite databases and upgrade staged api-v1 from BASELINE to CURRENT CANDIDATE (0.0.1).
    const orgDbPath = findProfileSqlitePath(host.homeDir, 'organization.sqlite')
    const msgDbPath = findProfileSqlitePath(host.homeDir, 'messaging.sqlite')
    const orgBackupPath = join(backupDir, 'organization.sqlite.bak')
    const msgBackupPath = join(backupDir, 'messaging.sqlite.bak')
    copyFileSync(orgDbPath, orgBackupPath)
    copyFileSync(msgDbPath, msgBackupPath)
    stageProfileApiGraph(profilePluginDir, currentApiTar.tarballPath, '0.0.1')
    const upgradedApiReportSha = sha256Hex(buildApiReport(stagedApiDir))
    expect(upgradedApiReportSha).not.toBe(baselineApiReportSha)

    // ------------------------------------------------------------------
    // Boot 2: upgraded real DSH process — verify byte-for-byte user patch +
    //         active operator plugin, persisted template/worker state, RC
    //         consumer at candidate api-v1@0.0.1, and apply post-upgrade edit
    // ------------------------------------------------------------------
    const proc2 = await host.boot({
      patches: [patchFile, userPatchPath],
      timeoutMs: 45_000,
      extraEnv: {
        ...baseModuleEnv(),
        CONDUCTABLE_HOST_E2E_SCENARIO: 'e07-boot2',
        CONDUCTABLE_HOST_E2E_TRACE: trace2Path,
        CONDUCTABLE_HOST_E2E_STATE: statePath,
        CONDUCTABLE_E07_RC_PROFILE_DIR: profilePluginDir,
        CONDUCTABLE_E07_RC_PROBE_OUT: rcReport2Path,
        CONDUCTABLE_E07_RC_PROBE_NONCE: 'e07-boot2-nonce',
        CONDUCTABLE_E07_OPERATOR_OUT: opOut2Path,
        CONDUCTABLE_E07_OPERATOR_NONCE: 'e07-op-boot2',
      },
    })
    let events2: Awaited<ReturnType<typeof waitForHostE2eEvent>>
    try {
      events2 = await waitForHostE2eEvent(trace2Path, 'probe/done', 30_000)
      expect(events2.find(e => e.event === 'probe/error')).toBeUndefined()
    } finally {
      await proc2.shutdown()
    }

    expect(JSON.parse(readFileSync(opOut2Path, 'utf8'))).toEqual({
      nonce: 'e07-op-boot2',
      marker: 'operator-patch-active-v1',
    })
    const rcReport2 = readFrozenRcActivationReport({
      reportPath: rcReport2Path,
      expectedNonce: 'e07-boot2-nonce',
      expectedConsumerSha256: prepared.consumerSha256,
      expectedApiV1Version: '0.0.1',
      workDir,
    })
    expect(rcReport2.ok).toBe(true)

    const userFilesAfterUpgrade = verifyByteForByteFiles(
      host.homeDir,
      [{ label: 'user-patch', path: userPatchPath }],
      initialUserFiles.digests,
    )
    expect(userFilesAfterUpgrade.ok).toBe(true)

    const boot2 = events2.find(e => e.event === 'e07/boot2')
    expect(boot2?.['templatePersisted']).toBe(true)
    expect(boot2?.['workerNameOnBoot2']).toBe('Worker A (Pre-Upgrade Real Host)')
    expect(boot2?.['workerNameAfterPostUpgradeEdit']).toBe('Worker A (Post-Upgrade Real Host)')

    // ------------------------------------------------------------------
    // Boot 3: restore BOTH pre-upgrade SQLite backup AND baseline api-v1@0.0.0
    //         tarball (rollback) while leaving user patch untouched; verify
    //         fresh baseline RC activation, active operator patch, and rollback state
    // ------------------------------------------------------------------
    copyFileSync(orgBackupPath, orgDbPath)
    copyFileSync(msgBackupPath, msgDbPath)
    stageProfileApiGraph(profilePluginDir, baselineApiTarballPath, '0.0.0')
    const rolledBackApiReportSha = sha256Hex(buildApiReport(stagedApiDir))
    expect(rolledBackApiReportSha).toBe(baselineApiReportSha)

    const proc3 = await host.boot({
      patches: [patchFile, userPatchPath],
      timeoutMs: 45_000,
      extraEnv: {
        ...baseModuleEnv(),
        CONDUCTABLE_HOST_E2E_SCENARIO: 'e07-boot3',
        CONDUCTABLE_HOST_E2E_TRACE: trace3Path,
        CONDUCTABLE_HOST_E2E_STATE: statePath,
        CONDUCTABLE_E07_RC_PROFILE_DIR: profilePluginDir,
        CONDUCTABLE_E07_RC_PROBE_OUT: rcReport3Path,
        CONDUCTABLE_E07_RC_PROBE_NONCE: 'e07-boot3-nonce',
        CONDUCTABLE_E07_OPERATOR_OUT: opOut3Path,
        CONDUCTABLE_E07_OPERATOR_NONCE: 'e07-op-boot3',
      },
    })
    let events3: Awaited<ReturnType<typeof waitForHostE2eEvent>>
    try {
      events3 = await waitForHostE2eEvent(trace3Path, 'probe/done', 30_000)
      expect(events3.find(e => e.event === 'probe/error')).toBeUndefined()
    } finally {
      await proc3.shutdown()
    }

    expect(JSON.parse(readFileSync(opOut3Path, 'utf8'))).toEqual({
      nonce: 'e07-op-boot3',
      marker: 'operator-patch-active-v1',
    })
    const rcReport3 = readFrozenRcActivationReport({
      reportPath: rcReport3Path,
      expectedNonce: 'e07-boot3-nonce',
      expectedConsumerSha256: prepared.consumerSha256,
      expectedApiV1Version: '0.0.0',
      workDir,
    })
    expect(rcReport3.ok).toBe(true)

    const userFilesAfterRollback = verifyByteForByteFiles(
      host.homeDir,
      [{ label: 'user-patch', path: userPatchPath }],
      initialUserFiles.digests,
    )
    expect(userFilesAfterRollback.ok).toBe(true)

    const boot3 = events3.find(e => e.event === 'e07/boot3')
    expect(boot3?.['templatePersistedAfterRollback']).toBe(true)
    expect(boot3?.['workerNameAfterRollback']).toBe('Worker A (Pre-Upgrade Real Host)')

    const usedRetainedSource = prepared.source === 'frozen-dir' && prepared.isRealFrozenRc
    const subCriteria = {
      standinBaselineRehearsal: usedRetainedSource ? 'NOT_APPLICABLE' : 'PASS',
      frozenV1Unmodified: usedRetainedSource ? 'PASS' : 'NOT_VERIFIED',
      v1V2Coexistence: 'PASS',
      incompatibleRangeRefused: 'PASS',
      upgradePreservesDataAndPatches: 'PASS',
      rollbackRestoresPreviousVersion: 'PASS',
    } as const

    const ev = await emitAndValidateHostScenarioEvidence({
      requirement: 'R07',
      testId: 'E07',
      status: 'PASS',
      command: HOST_COMMAND,
      expected: {
        subCriteria,
        userPatchSha256: initialUserFiles.digests['user-patch'],
      },
      actual: {
        subCriteria,
        consumerSource: prepared.source,
        userPatchSha256: initialUserFiles.digests['user-patch'],
        baselineApiTarballSha256,
        rcPluginTarballSha256: rcPluginTarball.sha256,
        rcConsumerSha256: prepared.consumerSha256,
        currentApiTarballSha256: currentApiTar.tarballSha256,
      },
      sideEffects: {
        realDshBoots: 3,
        sqliteRollbackVerified: true,
        apiTarballRollbackVerified: true,
      },
      logs: [
        '[E07-host] boot1 verified packed RC consumer activation against baseline api-v1@0.0.0, active operator patch, v1+v2 coexistence (major 2 services+clients), and incompatible range refusal with zero partial registration',
        '[E07-host] boot2 verified byte-for-byte + active operator patch, persisted template/worker state, and packed RC consumer activation against upgraded candidate api-v1@0.0.1',
        '[E07-host] boot3 verified rollback restored pre-upgrade SQLite + baseline api-v1@0.0.0 with fresh RC activation report and byte-for-byte + active operator patch',
      ],
      trace: [...events1, ...events2, ...events3].map(e => ({ ...e })),
      notes: usedRetainedSource
        ? 'Real pinned DSH host E07 run verified retained frozen RC consumer across baseline -> candidate -> baseline rollback, active byte-for-byte operator patch, and v1+test-v2 coexistence.'
        : 'Real pinned DSH host E07 run verified stand-in baseline -> candidate -> baseline rollback, active byte-for-byte operator patch, and v1+test-v2 coexistence; frozenV1Unmodified remains NOT_VERIFIED until retained RC artifacts are pinned.',
      evidenceRoot,
      caseSlug: 'e07-host-scripted',
    })
    expect(ev.manifest.test).toBe('E07')
    expect(ev.manifest.status).toBe('PASS')
    const persistedSub = (ev.manifest.actual as Record<string, unknown>)['subCriteria'] as Record<string, string>
    expect(persistedSub['frozenV1Unmodified']).toBe(usedRetainedSource ? 'PASS' : 'NOT_VERIFIED')
    expect(persistedSub['standinBaselineRehearsal']).toBe(usedRetainedSource ? 'NOT_APPLICABLE' : 'PASS')
  }, 150_000)
})
