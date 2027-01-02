/**
 * E07 Scenario Driver (fake tier): Upgrade compatibility, frozen v1 + minimal test-v2 facade
 * coexistence, API-range refusal, and user data/patch preservation across simulated upgrade
 * and rollback (`R07`, `R08`, `E07`; spec p.36; ADR-0004, ADR-0009, ADR-0015).
 *
 * Composes:
 * 1. Frozen v1 baseline compatibility (`scripts/compat/pack-rc-baseline.mjs`): pre-compiled
 *    baseline RC consumer runs unmodified against both its baseline tarball and the current
 *    tree's `@conductable/api-v1` tarball.
 * 2. L6's minimal test-v2 facade (`tests/compat/e07-v2-facade.ts`, #175): attaches
 *    `conductableSessionV2` and `conductableOrganizationV2` alongside v1 on the live composed
 *    Cordis stack, verifying v1 + v2 provider/policy coexistence over one shared store and
 *    fail-closed `UNSUPPORTED` refusal for incompatible API ranges with zero partial state.
 * 3. Simulated upgrade and rollback over SQLite + user patch file: verifies user patch bytes
 *    are preserved byte-for-byte (SHA-256) and durable org/template user edits survive upgrade
 *    and restore cleanly on rollback.
 *
 * Note: Real `dsh plugin add` + RC -> current DSH host upgrade/rollback is tracked for the
 * real-host E07 tier (`tests/host/e2e/`) once L4's install/upgrade half lands; this fake-tier
 * manifest explicitly records `realDshPluginInstallUpgrade: 'NOT_VERIFIED'`.
 */
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AGENT_TOOLS_DSH_INGRESS_ID } from '../../../packages/agent-tools/src/index.js'
import type { AccessServiceV1 } from '../../../packages/api-v1/src/access/index.js'
import { asRequestId, isConductableErrorV1 } from '../../../packages/api-v1/src/common/index.js'
import {
  TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
  type PolicyId,
} from '../../../packages/api-v1/src/organization/index.js'
import {
  RECOVERY_GATE_SERVICE_KEY,
  SESSION_SERVICE_KEY,
  asProviderInstanceId,
  type RecoveryGateObserverV1,
  type SessionRegistryV1,
} from '../../../packages/api-v1/src/session/index.js'
import type { AccessServiceHandle } from '../../../packages/session/src/index.js'
import {
  ExampleRuntimeProvider,
  buildExampleProviderRegistration,
} from '../../../examples/provider/src/index.js'
import { sha256Hex } from '../../../scripts/compat/build-rc-fixture.mjs'
import {
  loadComp01Baseline,
  packBaselineFromGitRef,
  packCurrentApiV1Tarball,
  resolveComp01Status,
  runUnmodifiedConsumerAgainstTarball,
  verifyBaselineManifest,
  verifyFrozenBaselineArtifacts,
} from '../../../scripts/compat/pack-rc-baseline.mjs'
import { attachV2Facade } from '../../compat/e07-v2-facade.js'
import { composeCordisPlugins, unwrapOk } from '../support/compose.js'
import { emitAndValidateScenarioEvidence } from './scenario-evidence.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const E07_FAKE_CMD = 'corepack pnpm@11.28.5 exec vitest run tests/e2e/scenarios/e07-upgrade-compatibility.test.ts'

function makeTempDir(prefix: string): string {
  const base = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${prefix}-`))
}

function expectUnsupportedError(fn: () => unknown, rangeSnippet: string): void {
  let caught: unknown
  try {
    fn()
  } catch (err) {
    caught = err
  }
  expect(isConductableErrorV1(caught)).toBe(true)
  if (isConductableErrorV1(caught)) {
    expect(caught.code).toBe('UNSUPPORTED')
    expect(caught.message).toContain(rangeSnippet)
  }
}

describe('E07 (fake tier): frozen v1 + test-v2 coexistence, version refusal, and upgrade/rollback data & patch preservation', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('verifies unmodified baseline v1 consumer, v1+v2 coexistence, range refusal, and byte-for-byte user patch + data preservation across upgrade/rollback', async () => {
    const workDir = makeTempDir('e07-fake')
    const evidenceRoot = join(workDir, 'evidence')
    const baselineDir = join(workDir, 'baseline')
    const runtimeDataDir = join(workDir, 'runtime-data')
    const backupDir = join(workDir, 'backup')
    tempDirs.push(workDir)
    mkdirSync(runtimeDataDir, { recursive: true })
    mkdirSync(backupDir, { recursive: true })

    const logs: string[] = []
    const trace: Record<string, unknown>[] = []

    // ------------------------------------------------------------------
    // 1. Baseline v1 consumer runs unmodified against current api-v1
    //    (stand-in rehearsal stays NOT_VERIFIED for frozenV1Unmodified until
    //    independently pinned retained RC artifacts are supplied).
    // ------------------------------------------------------------------
    const baseline = loadComp01Baseline(REPO_ROOT)
    const usedRetainedFrozenArtifacts = baseline.isRealFrozenRc
    const builtBaseline = baseline.isRealFrozenRc
      ? verifyFrozenBaselineArtifacts({
          baselineDir: process.env['CONDUCTABLE_COMP01_FROZEN_DIR'],
          baseline,
          repoRoot: REPO_ROOT,
          requireCleanProvenance: true,
        })
      : packBaselineFromGitRef({
          repoRoot: REPO_ROOT,
          gitRef: baseline.gitRef,
          outDir: baselineDir,
          baselineId: baseline.baselineId,
          consumerPath: baseline.consumerPath,
          packageName: baseline.packageName,
          expectedPackageVersion: baseline.packageVersion,
          expectedReportSha256: baseline.contractReportSha256,
          expectedExports: baseline.expectedExports,
        })
    verifyBaselineManifest(builtBaseline.manifestPath, dirname(builtBaseline.manifestPath))

    const baselineOut = runUnmodifiedConsumerAgainstTarball({
      consumerDir: builtBaseline.consumerDir,
      compiledEntry: builtBaseline.compiledEntry,
      expectedConsumerSha256: builtBaseline.manifest.compiledConsumerSha256,
      tarballPath: builtBaseline.tarballPath,
      expectedTarballSha256: builtBaseline.manifest.tarballSha256,
      packageName: baseline.packageName,
    })
    const currentTar = packCurrentApiV1Tarball(REPO_ROOT, baselineDir)
    const upgradedOut = runUnmodifiedConsumerAgainstTarball({
      consumerDir: builtBaseline.consumerDir,
      compiledEntry: builtBaseline.compiledEntry,
      expectedConsumerSha256: builtBaseline.manifest.compiledConsumerSha256,
      tarballPath: currentTar.tarballPath,
      expectedTarballSha256: currentTar.tarballSha256,
      packageName: baseline.packageName,
    })
    expect(upgradedOut).toEqual(baselineOut)

    const frozenV1Status = resolveComp01Status({ baseline, usedRetainedFrozenArtifacts })
    expect(frozenV1Status).toBe(baseline.isRealFrozenRc ? 'PASS' : 'NOT_VERIFIED')

    logs.push(
      baseline.isRealFrozenRc
        ? 'sub-criterion frozenV1Unmodified: PASS (retained frozen RC consumer ran unmodified against current api-v1 tarball)'
        : 'sub-criterion standinBaselineRehearsal: PASS; frozenV1Unmodified: NOT_VERIFIED (stand-in baseline rebuilt from gitRef, awaiting retained RC artifacts)',
    )
    trace.push({
      step: baseline.isRealFrozenRc ? 'frozenV1Unmodified' : 'standinBaselineRehearsal',
      isRealFrozenRc: baseline.isRealFrozenRc,
      frozenV1Status,
      baselineTarballSha256: builtBaseline.manifest.tarballSha256,
      currentTarballSha256: currentTar.tarballSha256,
      compiledConsumerSha256: builtBaseline.manifest.compiledConsumerSha256,
    })

    // ------------------------------------------------------------------
    // 2. Seed pre-upgrade org state + user patch file, then verify v1+v2
    //    coexistence and incompatible API-range refusal
    // ------------------------------------------------------------------
    const userPatchPath = join(runtimeDataDir, 'user-custom.patch.yml')
    const userPatchContent = [
      '# Operator-owned custom patch preserved byte-for-byte across upgrades and rollbacks',
      '- insert:',
      '    - id: custom-user-override',
      '      name: example-user-plugin',
      '',
    ].join('\n')
    writeFileSync(userPatchPath, userPatchContent, 'utf8')
    const initialPatchSha256 = sha256Hex(readFileSync(userPatchPath))

    let composed = await composeCordisPlugins({
      order: ['session', 'organization', 'messaging', 'agent-tools'],
      dataDir: runtimeDataDir,
    })

    try {
      let access = composed.ctx.get('conductableAccessV1') as AccessServiceHandle & AccessServiceV1
      let owner = unwrapOk(
        await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
      )

      // Apply team template + user edit before upgrade.
      const preview = unwrapOk(
        await owner.organization.query('previewTemplate', {
          templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
        }),
      )
      const applied = unwrapOk(
        await owner.organization.command('applyTemplate', {
          requestId: asRequestId('e07-pre-upgrade-apply'),
          templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
          expectedRevision: preview.baseOrganizationRevision,
          planDigest: preview.planDigest,
        }),
      )
      const workerAId = preview.resolvedParticipants['worker_a']!
      const participantsBefore = unwrapOk(await owner.organization.query('participants', {}))
      const workerARec = participantsBefore.items.find(p => p.id === workerAId)!
      const preUpgradeName = 'Worker A (Pre-Upgrade User Edit)'
      unwrapOk(
        await owner.organization.command('commit', {
          requestId: asRequestId('e07-pre-upgrade-edit'),
          expectedRevision: applied.organizationRevision,
          changes: [
            { kind: 'updateParticipant', id: workerAId, name: preUpgradeName, expectedRevision: workerARec.rev },
          ],
        }),
      )

      // Attach minimal test-v2 facade alongside v1 on the live composed Cordis context.
      const v2 = attachV2Facade(composed.ctx)
      const sessionV1Reg = composed.ctx.get(SESSION_SERVICE_KEY) as SessionRegistryV1

      const v1ProviderId = asProviderInstanceId('example:e07-v1')
      const v2ProviderId = asProviderInstanceId('example:e07-v2')
      const v1Provider = new ExampleRuntimeProvider({ id: v1ProviderId })
      const v2Provider = new ExampleRuntimeProvider({ id: v2ProviderId })
      const disposeV1Prov = sessionV1Reg.register(
        'provider',
        buildExampleProviderRegistration(v1Provider, { id: v1ProviderId, apiRange: '^1.0.0' }),
      )
      const disposeV2Prov = v2.sessionV2.register(
        'provider',
        buildExampleProviderRegistration(v2Provider, { id: v2ProviderId, apiRange: '^2.0.0' }),
      )
      const disposeV2Policy = v2.organizationV2.register('policy', {
        id: 'e07-v2-restrictive-policy' as PolicyId,
        name: 'E07 V2 Restrictive Policy',
        apiRange: '^2.0.0',
        evaluate(input) {
          if (input.scopeId === 'delivery') {
            return { effect: 'deny', reason: 'denied by v2 policy' }
          }
          return undefined
        },
      })

      const sessionV2Client = v2.sessionV2.openClient(owner)

      // Bind worker_a (who holds a template messaging.send grant on 'delivery') so we can verify
      // the v2 restrictive policy denies worker_a on 'delivery' and restores access on dispose.
      unwrapOk(
        await owner.organization.command('bindEndpoint', {
          requestId: asRequestId('e07-bind-worker-a'),
          participantId: workerAId,
          endpointRef: 'dsh:e07-worker-a',
          primary: true,
        }),
      )
      const gate = composed.ctx.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1 | undefined
      if (gate) await gate.waitFor('outbox')
      await new Promise(r => setImmediate(r))
      const workerClient = unwrapOk(
        await access.authenticate({
          kind: 'hostCall',
          ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
          context: { agent: 'e07-worker-a' },
        }),
      )
      const workerOrgV2 = v2.organizationV2.openClient(workerClient)

      // Create sessions through v1 and v2 facades and verify cross-facade visibility + readback.
      const v1Created = unwrapOk(
        await owner.session.command('create', {
          requestId: asRequestId('e07-v1-create'),
          providerInstanceId: v1ProviderId,
          title: 'E07 V1 Session',
        }),
      )
      const v2Created = unwrapOk(
        await sessionV2Client.createSession({
          requestId: asRequestId('e07-v2-create'),
          providerInstanceId: v2ProviderId,
          title: 'E07 V2 Session',
        }),
      )
      expect(v1Created.sessionId).toBeDefined()
      expect(v2Created.sessionId).toBeDefined()
      expect(v2Created.sessionId).not.toBe(v1Created.sessionId)

      const v1List = unwrapOk(await owner.session.query('list', {}))
      const v2List = unwrapOk(await sessionV2Client.listSessions())
      expect(v1List.items.map(s => s.ref.id)).toEqual(
        expect.arrayContaining([v1Created.sessionId, v2Created.sessionId]),
      )
      expect(v2List.items.map(s => s.ref.id)).toEqual(
        expect.arrayContaining([v1Created.sessionId, v2Created.sessionId]),
      )
      const v1ViaV2 = unwrapOk(await sessionV2Client.getSession(v1Created.sessionId!))
      const v2ViaV1 = unwrapOk(await owner.session.query('get', { sessionId: v2Created.sessionId! }))
      expect(v1ViaV2.title).toBe('E07 V1 Session')
      expect(v2ViaV1.title).toBe('E07 V2 Session')

      // Verify v2 restrictive policy denies worker_a on 'delivery' despite template grant, and
      // disposing the v2 policy restores worker_a's grant cleanly.
      const deniedV2 = unwrapOk(
        await workerOrgV2.explainAuthority({ action: 'messaging.send', scopeId: 'delivery' }),
      )
      expect(deniedV2.allowed).toBe(false)

      logs.push('sub-criterion v1V2Coexistence: PASS (v1 and test-v2 facades share session/org state cleanly)')
      trace.push({
        step: 'v1V2Coexistence',
        v1SessionId: v1Created.sessionId,
        v2SessionId: v2Created.sessionId,
      })

      // ------------------------------------------------------------------
      // 3. Incompatible API-range refusal with zero partial registration
      //    and live v1/v2 providers surviving refusals
      // ------------------------------------------------------------------
      const badOldProvider = new ExampleRuntimeProvider({ id: 'example:e07-bad-old' })
      const badNewProvider = new ExampleRuntimeProvider({ id: 'example:e07-bad-new' })
      expectUnsupportedError(
        () =>
          v2.sessionV2.register(
            'provider',
            buildExampleProviderRegistration(badOldProvider, { id: 'example:e07-bad-old', apiRange: '^1.0.0' }),
          ),
        '^1.0.0',
      )
      expectUnsupportedError(
        () =>
          v2.sessionV2.register(
            'provider',
            buildExampleProviderRegistration(badNewProvider, { id: 'example:e07-bad-new', apiRange: '^3.0.0' }),
          ),
        '^3.0.0',
      )
      expectUnsupportedError(
        () =>
          sessionV1Reg.register(
            'provider',
            buildExampleProviderRegistration(badNewProvider, { id: 'example:e07-bad-v1', apiRange: '^2.0.0' }),
          ),
        '^2.0.0',
      )
      expectUnsupportedError(
        () =>
          v2.organizationV2.register('policy', {
            id: 'e07-bad-policy-old' as PolicyId,
            name: 'Bad Old Policy',
            apiRange: '^1.0.0',
            evaluate: () => undefined,
          }),
        '^1.0.0',
      )
      expectUnsupportedError(
        () =>
          v2.organizationV2.register('policy', {
            id: 'e07-bad-policy-new' as PolicyId,
            name: 'Bad New Policy',
            apiRange: '^3.0.0',
            evaluate: () => undefined,
          }),
        '^3.0.0',
      )

      // Verify zero partial registration: every refused provider and policy ID must still be
      // cleanly registerable with a compatible range (would throw CONFLICT if partially registered).
      const cleanOldProv = v2.sessionV2.register(
        'provider',
        buildExampleProviderRegistration(badOldProvider, { id: 'example:e07-bad-old', apiRange: '^2.0.0' }),
      )
      cleanOldProv()
      const cleanNewProv = v2.sessionV2.register(
        'provider',
        buildExampleProviderRegistration(badNewProvider, { id: 'example:e07-bad-new', apiRange: '^2.0.0' }),
      )
      cleanNewProv()
      const cleanV1Prov = sessionV1Reg.register(
        'provider',
        buildExampleProviderRegistration(badNewProvider, { id: 'example:e07-bad-v1', apiRange: '^1.0.0' }),
      )
      cleanV1Prov()
      const cleanOldPolicy = v2.organizationV2.register('policy', {
        id: 'e07-bad-policy-old' as PolicyId,
        name: 'Clean Old Policy',
        apiRange: '^2.0.0',
        evaluate: () => undefined,
      })
      cleanOldPolicy()
      const cleanNewPolicy = v2.organizationV2.register('policy', {
        id: 'e07-bad-policy-new' as PolicyId,
        name: 'Clean New Policy',
        apiRange: '^2.0.0',
        evaluate: () => undefined,
      })
      cleanNewPolicy()
      badOldProvider.dispose()
      badNewProvider.dispose()

      // Live v1 and v2 providers still create and read back sessions cleanly after refusals.
      const postRefusalV1 = unwrapOk(
        await owner.session.command('create', {
          requestId: asRequestId('e07-post-refusal-v1'),
          providerInstanceId: v1ProviderId,
          title: 'Post-Refusal V1 Session',
        }),
      )
      const postRefusalV2 = unwrapOk(
        await sessionV2Client.createSession({
          requestId: asRequestId('e07-post-refusal-v2'),
          providerInstanceId: v2ProviderId,
          title: 'Post-Refusal V2 Session',
        }),
      )
      expect(unwrapOk(await owner.session.query('get', { sessionId: postRefusalV1.sessionId! })).title).toBe(
        'Post-Refusal V1 Session',
      )
      expect(unwrapOk(await sessionV2Client.getSession(postRefusalV2.sessionId!)).title).toBe(
        'Post-Refusal V2 Session',
      )

      disposeV2Policy()
      const allowedAfterPolicyDispose = unwrapOk(
        await workerOrgV2.explainAuthority({ action: 'messaging.send', scopeId: 'delivery' }),
      )
      expect(allowedAfterPolicyDispose.allowed).toBe(true)
      disposeV2Prov()
      disposeV1Prov()
      v2Provider.dispose()
      v1Provider.dispose()
      v2.dispose()

      logs.push('sub-criterion incompatibleRangeRefused: PASS (too-old and too-new ranges rejected with UNSUPPORTED; live providers unaffected)')
      trace.push({ step: 'incompatibleRangeRefused', refusedRanges: ['^1.0.0', '^2.0.0', '^3.0.0'] })

      // ------------------------------------------------------------------
      // 4. Simulated upgrade & rollback: byte-for-byte user patch + durable
      //    org/template data preservation
      // ------------------------------------------------------------------
      await composed.dispose()

      // Backup pre-upgrade SQLite databases before upgrade.
      const orgDbPath = join(runtimeDataDir, 'organization.sqlite')
      const msgDbPath = join(runtimeDataDir, 'messaging.sqlite')
      const orgBackupPath = join(backupDir, 'organization.sqlite.bak')
      const msgBackupPath = join(backupDir, 'messaging.sqlite.bak')
      copyFileSync(orgDbPath, orgBackupPath)
      copyFileSync(msgDbPath, msgBackupPath)

      // Recompose ("upgraded" runtime with v2 facade attached) on the same dataDir.
      composed = await composeCordisPlugins({
        order: ['session', 'organization', 'messaging', 'agent-tools'],
        dataDir: runtimeDataDir,
      })
      const upgradedV2 = attachV2Facade(composed.ctx)
      access = composed.ctx.get('conductableAccessV1') as AccessServiceHandle & AccessServiceV1
      owner = unwrapOk(
        await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
      )

      // Verify user patch is byte-for-byte identical and pre-upgrade org data + template history survived.
      expect(sha256Hex(readFileSync(userPatchPath))).toBe(initialPatchSha256)
      const upgradedTemplates = unwrapOk(await owner.organization.query('listTemplates', {}))
      expect(upgradedTemplates.applied.some(a => a.templateId === TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID)).toBe(true)
      const upgradedParticipants = unwrapOk(await upgradedV2.organizationV2.openClient(owner).listParticipants())
      const workerAfterUpgrade = upgradedParticipants.items.find(p => p.id === workerAId)!
      expect(workerAfterUpgrade.name).toBe(preUpgradeName)

      // Make a post-upgrade edit, then roll back to the pre-upgrade SQLite backup while keeping user patch untouched.
      const postUpgradeName = 'Worker A (Post-Upgrade Edit)'
      unwrapOk(
        await owner.organization.command('commit', {
          requestId: asRequestId('e07-post-upgrade-edit'),
          changes: [
            { kind: 'updateParticipant', id: workerAId, name: postUpgradeName, expectedRevision: workerAfterUpgrade.rev },
          ],
        }),
      )
      expect(
        unwrapOk(await owner.organization.query('participants', {})).items.find(p => p.id === workerAId)?.name,
      ).toBe(postUpgradeName)

      upgradedV2.dispose()
      await composed.dispose()

      // Restore pre-upgrade SQLite backup (rollback) and recompose.
      copyFileSync(orgBackupPath, orgDbPath)
      copyFileSync(msgBackupPath, msgDbPath)
      composed = await composeCordisPlugins({
        order: ['session', 'organization', 'messaging', 'agent-tools'],
        dataDir: runtimeDataDir,
      })
      access = composed.ctx.get('conductableAccessV1') as AccessServiceHandle & AccessServiceV1
      owner = unwrapOk(
        await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
      )

      expect(sha256Hex(readFileSync(userPatchPath))).toBe(initialPatchSha256)
      const rolledBackParticipants = unwrapOk(await owner.organization.query('participants', {}))
      expect(rolledBackParticipants.items.find(p => p.id === workerAId)?.name).toBe(preUpgradeName)
      const rolledBackTemplates = unwrapOk(await owner.organization.query('listTemplates', {}))
      expect(rolledBackTemplates.applied.some(a => a.templateId === TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID)).toBe(true)

      logs.push('sub-criterion upgradePreservesDataAndPatches: PASS (user patch SHA-256 unchanged; template history & user edit survived)')
      logs.push('sub-criterion rollbackRestoresPreviousVersion: PASS (rollback restored pre-upgrade state and preserved user patch byte-for-byte)')
      trace.push({
        step: 'upgradeAndRollback',
        userPatchSha256: initialPatchSha256,
        preUpgradeName,
        postUpgradeName,
        rolledBackName: rolledBackParticipants.items.find(p => p.id === workerAId)?.name,
      })

      // ------------------------------------------------------------------
      // 5. Emit E07 fake-tier evidence manifest with per-sub-criterion fields
      // ------------------------------------------------------------------
      const subCriteria = {
        standinBaselineRehearsal: baseline.isRealFrozenRc ? 'NOT_APPLICABLE' : 'PASS',
        frozenV1Unmodified: frozenV1Status,
        v1V2Coexistence: 'PASS',
        incompatibleRangeRefused: 'PASS',
        upgradePreservesDataAndPatches: 'PASS',
        rollbackRestoresPreviousVersion: 'PASS',
        realDshPluginInstallUpgrade: 'NOT_VERIFIED',
      } as const

      const evidence = await emitAndValidateScenarioEvidence({
        requirement: 'R07',
        testId: 'E07',
        status: 'PASS',
        mode: 'fake',
        command: E07_FAKE_CMD,
        expected: {
          subCriteria,
          userPatchSha256: initialPatchSha256,
        },
        actual: {
          subCriteria,
          userPatchSha256: initialPatchSha256,
          baselineTarballSha256: builtBaseline.manifest.tarballSha256,
          currentTarballSha256: currentTar.tarballSha256,
          compiledConsumerSha256: builtBaseline.manifest.compiledConsumerSha256,
        },
        sideEffects: {
          disposableTempDir: true,
          simulatedUpgradeAndRollback: true,
        },
        logs,
        trace,
        notes: baseline.isRealFrozenRc
          ? 'E07 fake-tier scenario verified retained frozen RC consumer reuse (zero compilation, clean provenance), v1+test-v2 coexistence, incompatible range refusal with zero partial registration, byte-for-byte user patch preservation (SHA-256), and persisted template/worker-name survival across simulated upgrade/rollback; realDshPluginInstallUpgrade remains NOT_VERIFIED in this fake tier (covered by tests/host/e2e/e07-upgrade-compatibility.host.test.ts and scripts/test-install.mjs).'
          : 'E07 fake-tier scenario verified stand-in baseline consumer reuse, v1+test-v2 coexistence, incompatible range refusal with zero partial registration, byte-for-byte user patch preservation (SHA-256), and persisted template/worker-name survival across simulated upgrade/rollback; frozenV1Unmodified (on stand-in) and realDshPluginInstallUpgrade remain NOT_VERIFIED in this fake tier.',
        evidenceRoot,
        caseSlug: 'e07-fake-upgrade-compat',
      })
      expect(evidence.manifest.test).toBe('E07')
      expect(evidence.manifest.mode).toBe('fake')
      expect(evidence.manifest.status).toBe('PASS')
      const persistedSub = (evidence.manifest.actual as Record<string, unknown>)['subCriteria'] as Record<string, string>
      expect(persistedSub['frozenV1Unmodified']).toBe(baseline.isRealFrozenRc ? 'PASS' : 'NOT_VERIFIED')
      expect(persistedSub['standinBaselineRehearsal']).toBe(baseline.isRealFrozenRc ? 'NOT_APPLICABLE' : 'PASS')
      expect(persistedSub['realDshPluginInstallUpgrade']).toBe('NOT_VERIFIED')
    } finally {
      await composed.dispose()
    }
  }, 60_000)
})
