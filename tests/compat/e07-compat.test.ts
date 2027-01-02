/**
 * E07 Compatibility Half (`R07`, `R08`, `ADR-0004 §6`, `ADR-0009 §1`, spec p.36):
 *
 * 1. `E07-compat.frozen-v1-unchanged`: loads the pinned v1 baseline artifact via L8's `COMP-01`
 *    baseline harness (`fixtures/legacy-plugins/comp01-baseline.json`) and executes the pre-compiled
 *    v1 consumer unmodified against the current `@conductable/api-v1` tarball AND alongside the
 *    composed Cordis host with the v2 facade attached.
 * 2. `E07-compat.v2-facade-coexistence`: exposes the minimal test-only v2 facade (`2.0.0`)
 *    alongside v1 (`1.0.0`) in the same Cordis composition, runs a pre-compiled v2 consumer
 *    unmodified without recompiling, and proves v1 and v2 share the exact same underlying session
 *    registry, organization authorization, and durable SQLite data with zero duplication.
 * 3. `E07-compat.incompatible-version-refusal`: proves incompatible `apiRange` registrations on
 *    BOTH v1 (too old / too new) and v2 (too old / too new) fail closed with structured `UNSUPPORTED`
 *    errors naming the rejected range and zero partial registration, leaving active v1 and v2
 *    providers/policies undisturbed.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import {
  ACCESS_SERVICE_KEY,
  type AccessServiceV1,
  type IngressId,
  type IngressVerifierV1,
} from '../../packages/api-v1/src/access/index.js'
import {
  asRequestId,
  isConductableErrorV1,
  type ConductableErrorV1,
} from '../../packages/api-v1/src/common/index.js'
import {
  ORGANIZATION_SERVICE_KEY,
  type PolicyId,
} from '../../packages/api-v1/src/organization/index.js'
import {
  SESSION_SERVICE_KEY,
  type ProviderRegistrationV1,
  type SessionRegistryV1,
} from '../../packages/api-v1/src/session/index.js'
import {
  DEFAULT_OWNER_ENDPOINT_REF,
  DEFAULT_PERSONAL_SCOPE_ID,
} from '../../packages/organization/src/index.js'
import type { AccessServiceHandle } from '../../packages/session/src/index.js'
import {
  ExampleRuntimeProvider,
  buildExampleProviderRegistration,
} from '../../examples/provider/src/index.js'
import { extractTarballToNodeModules } from '../../scripts/compat/build-rc-fixture.mjs'
import {
  loadComp01Baseline,
  packBaselineFromGitRef,
  packCurrentApiV1Tarball,
  resolveComp01Status,
  resolveFrozenBaselineDir,
  runUnmodifiedConsumerAgainstTarball,
  verifyBaselineManifest,
  verifyFrozenBaselineArtifacts,
} from '../../scripts/compat/pack-rc-baseline.mjs'
import { composeCordisPlugins } from '../e2e/support/compose.js'
import { emitCompatEvidence } from './compat-evidence.js'
import {
  API_V2_VERSION,
  CONDUCTABLE_API_V2_MAJOR,
  ORGANIZATION_SERVICE_V2_KEY,
  SESSION_SERVICE_V2_KEY,
  attachV2Facade,
  type PolicyHookV2,
} from './e07-v2-facade.js'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const TSC_BIN = join(REPO_ROOT, 'node_modules/.bin/tsc')
const ARTIFACTS_TMP = join(REPO_ROOT, 'artifacts', 'tmp')
const E07_COMPAT_CMD = 'corepack pnpm exec vitest run tests/compat/e07-compat.test.ts'

function makeTempDir(prefix: string, createdDirs: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`))
  createdDirs.push(dir)
  return dir
}

function makeWorkspaceTmpDir(prefix: string, createdDirs: string[]): string {
  mkdirSync(ARTIFACTS_TMP, { recursive: true })
  const dir = mkdtempSync(join(ARTIFACTS_TMP, `${prefix}-`))
  createdDirs.push(dir)
  return dir
}

function catchConductableError(fn: () => unknown): ConductableErrorV1 {
  try {
    fn()
  } catch (err) {
    expect(isConductableErrorV1(err), `Expected ConductableErrorV1, got ${String(err)}`).toBe(true)
    return err as ConductableErrorV1
  }
  throw new Error('Expected function to throw ConductableErrorV1, but it succeeded')
}

function makeTrackedProviderSpec(id: string, apiRange: string): {
  spec: ProviderRegistrationV1
  subscribeCalls: () => number
} {
  const provider = new ExampleRuntimeProvider({ id })
  let subCalls = 0
  const trackedImpl: ProviderRegistrationV1['implementation'] = {
    describe: () => provider.describe(),
    discover: () => provider.discover(),
    snapshot: ref => provider.snapshot(ref),
    capabilities: () => provider.capabilities(),
    create: input => provider.create(input),
    execute: (ref, cmd) => provider.execute(ref, cmd),
    subscribe: listener => {
      subCalls += 1
      return provider.subscribe(listener)
    },
  }
  const base = buildExampleProviderRegistration(provider, { apiRange })
  return {
    spec: { ...base, implementation: trackedImpl },
    subscribeCalls: () => subCalls,
  }
}

describe('E07 (compat half): frozen v1 + minimal test-v2 facade coexistence and incompatible version refusal', () => {
  const createdDirs: string[] = []
  const baseline = loadComp01Baseline(REPO_ROOT)

  // Dynamically attested fields — all default to false / FAIL.
  let frozenV1UnmodifiedLoaded = false
  let v2FacadeCoexists = false
  let sharedRegistryVerified = false
  let sharedAuthorizationVerified = false
  let sharedDataVerified = false
  let v2ConsumerUnmodifiedLoaded = false
  let incompatibleV1Refused = false
  let incompatibleV2Refused = false
  let noPartialRegistration = false
  let passedCases = 0
  const expectedCases = 3

  afterEach(() => {
    for (const dir of createdDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  afterAll(() => {
    const v2CoexistenceOk =
      v2FacadeCoexists &&
      sharedRegistryVerified &&
      sharedAuthorizationVerified &&
      sharedDataVerified &&
      v2ConsumerUnmodifiedLoaded
    const refusalOk = incompatibleV1Refused && incompatibleV2Refused && noPartialRegistration
    const allChecksOk = frozenV1UnmodifiedLoaded && v2CoexistenceOk && refusalOk && passedCases === expectedCases

    const frozenStatus = !frozenV1UnmodifiedLoaded
      ? 'FAIL'
      : resolveComp01Status({ baseline, usedRetainedFrozenArtifacts: baseline.isRealFrozenRc })
    const overallStatus = !allChecksOk
      ? 'FAIL'
      : frozenStatus === 'PASS'
        ? 'PASS'
        : 'NOT_VERIFIED'

    emitCompatEvidence({
      requirement: 'R07',
      test: 'E07-compat',
      status: overallStatus,
      command: E07_COMPAT_CMD,
      expected: {
        isRealFrozenRc: true,
        frozenV1UnmodifiedLoaded: true,
        v2FacadeCoexists: true,
        sharedRegistryVerified: true,
        sharedAuthorizationVerified: true,
        sharedDataVerified: true,
        v2ConsumerUnmodifiedLoaded: true,
        incompatibleV1Refused: true,
        incompatibleV2Refused: true,
        noPartialRegistration: true,
        subcriteria: {
          'E07-compat.frozen-v1-unchanged': 'PASS',
          'E07-compat.v2-facade-coexistence': 'PASS',
          'E07-compat.incompatible-version-refusal': 'PASS',
        },
      },
      actual: {
        baselineId: baseline.baselineId,
        baselineGitRef: baseline.gitRef,
        isRealFrozenRc: baseline.isRealFrozenRc,
        frozenV1UnmodifiedLoaded,
        v2FacadeCoexists,
        sharedRegistryVerified,
        sharedAuthorizationVerified,
        sharedDataVerified,
        v2ConsumerUnmodifiedLoaded,
        incompatibleV1Refused,
        incompatibleV2Refused,
        noPartialRegistration,
        subcriteria: {
          'E07-compat.frozen-v1-unchanged': frozenStatus,
          'E07-compat.v2-facade-coexistence': v2CoexistenceOk ? 'PASS' : 'FAIL',
          'E07-compat.incompatible-version-refusal': refusalOk ? 'PASS' : 'FAIL',
        },
        passedCases,
        expectedCases,
      },
      notes: !allChecksOk
        ? `E07 compat half failed (${passedCases}/${expectedCases} cases passed).`
        : overallStatus === 'PASS'
          ? `E07 compat half PASS: retained frozen v1 artifact (${baseline.baselineId}) loaded unchanged alongside coexisting test-v2 facade sharing registry/authz/data, with incompatible v1/v2 ranges refused.`
          : `E07 compat half rehearsal passed against stand-in baseline ${baseline.baselineId} (v2 facade coexistence, shared registry/authz/data, pre-compiled v1+v2 consumers, and incompatible v1/v2 refusal all PASS); overall status remains NOT_VERIFIED until a real frozen RC artifact is pinned (isRealFrozenRc=true).`,
    })
  })

  it('E07-compat.frozen-v1-unchanged: runs the pinned pre-compiled v1 consumer against current api-v1 tarball and verifies baseline service keys against the v1+v2 Cordis composition', async () => {
    const outDir = makeWorkspaceTmpDir('e07-v1-baseline', createdDirs)
    const frozenDir = baseline.isRealFrozenRc ? resolveFrozenBaselineDir(REPO_ROOT, baseline) : undefined
    const built = baseline.isRealFrozenRc
      ? verifyFrozenBaselineArtifacts({
          baselineDir: frozenDir,
          baseline,
          requireCleanProvenance: true,
        })
      : packBaselineFromGitRef({
          repoRoot: REPO_ROOT,
          gitRef: baseline.gitRef,
          outDir,
          baselineId: baseline.baselineId,
          consumerPath: baseline.consumerPath,
          packageName: baseline.packageName,
          expectedPackageVersion: baseline.packageVersion,
          expectedReportSha256: baseline.contractReportSha256,
          expectedExports: baseline.expectedExports,
        })

    verifyBaselineManifest(
      built.manifestPath,
      baseline.isRealFrozenRc ? frozenDir! : outDir,
    )

    // Execute the pre-compiled baseline v1 consumer against the current tree's @conductable/api-v1
    // tarball with zero recompilation.
    const currentTar = packCurrentApiV1Tarball(REPO_ROOT, outDir)
    const v1Out = runUnmodifiedConsumerAgainstTarball({
      consumerDir: built.consumerDir,
      compiledEntry: built.compiledEntry,
      expectedConsumerSha256: built.manifest.compiledConsumerSha256,
      tarballPath: currentTar.tarballPath,
      expectedTarballSha256: currentTar.tarballSha256,
      packageName: baseline.packageName,
    }) as Record<string, unknown>

    expect(v1Out['major']).toBe(1)
    expect(v1Out['rangeOk']).toBe(true)
    expect(v1Out['rangeDenied']).toBe(false)
    expect(v1Out['unsupportedErrorValid']).toBe(true)

    // Load the unmodified baseline v1 tarball's keys into the final composed Cordis host WITH the
    // v2 facade attached alongside v1.
    const probeDir = makeTempDir('e07-v1-probe', createdDirs)
    const extractedBaselineApi = extractTarballToNodeModules(built.tarballPath, probeDir, baseline.packageName)
    const baselineRoot = (await import(pathToFileURL(join(extractedBaselineApi, 'lib/index.js')).href)) as {
      ACCESS_SERVICE_KEY: string
    }
    const baselineSession = (await import(pathToFileURL(join(extractedBaselineApi, 'lib/session/index.js')).href)) as {
      SESSION_SERVICE_KEY: string
    }
    const baselineOrg = (await import(pathToFileURL(join(extractedBaselineApi, 'lib/organization/index.js')).href)) as {
      ORGANIZATION_SERVICE_KEY: string
    }

    const composed = await composeCordisPlugins({
      order: ['session', 'organization', 'messaging', 'agent-tools'],
      dataDir: join(probeDir, 'host-data'),
    })
    const v2 = attachV2Facade(composed.ctx)
    try {
      const rec = composed.ctx as unknown as Record<string, unknown>
      expect(rec[baselineRoot.ACCESS_SERVICE_KEY]).toBeDefined()
      expect(rec[baselineSession.SESSION_SERVICE_KEY]).toBeDefined()
      expect(rec[baselineOrg.ORGANIZATION_SERVICE_KEY]).toBeDefined()
      expect(rec[SESSION_SERVICE_V2_KEY]).toBe(v2.sessionV2)
      expect(rec[ORGANIZATION_SERVICE_V2_KEY]).toBe(v2.organizationV2)

      const access = rec[baselineRoot.ACCESS_SERVICE_KEY] as AccessServiceHandle
      const ownerAuth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
      expect(ownerAuth.ok).toBe(true)
    } finally {
      v2.dispose()
      await composed.dispose()
    }

    frozenV1UnmodifiedLoaded = true
    passedCases += 1
  }, 30_000)

  it('E07-compat.v2-facade-coexistence: v1 and minimal test-v2 facade share registry, authorization, and durable data, and a pre-compiled v2 consumer runs unmodified', async () => {
    const workDir = makeTempDir('e07-v2-coexist', createdDirs)

    // 1. Compile a standalone v2 consumer once against minimal v2 contract declarations in
    // os.tmpdir() (zero recompilation afterwards). The compiled module exports `runV2ConsumerProbe`,
    // which resolves the live published v2 services on the composed Cordis context, verifies all
    // four service/client `apiMajor` values, and reads shared sessions/scopes through the live v2 facade.
    const v2ConsumerDir = join(workDir, 'v2-consumer')
    const v2PkgDir = join(v2ConsumerDir, 'node_modules/@conductable/api-v2-test')
    mkdirSync(join(v2PkgDir, 'lib'), { recursive: true })
    mkdirSync(join(v2ConsumerDir, 'src'), { recursive: true })

    writeFileSync(
      join(v2PkgDir, 'package.json'),
      JSON.stringify({
        name: '@conductable/api-v2-test',
        version: API_V2_VERSION,
        type: 'module',
        exports: { '.': { types: './lib/index.d.ts', default: './lib/index.js' } },
      }),
      'utf8',
    )
    writeFileSync(
      join(v2PkgDir, 'lib/index.d.ts'),
      [
        `export declare const CONDUCTABLE_API_V2_MAJOR: 2`,
        `export declare const API_V2_VERSION: '2.0.0'`,
        `export declare const SESSION_SERVICE_V2_KEY: 'conductableSessionV2'`,
        `export declare const ORGANIZATION_SERVICE_V2_KEY: 'conductableOrganizationV2'`,
        `export interface SessionClientV2 {`,
        `  readonly apiMajor: number`,
        `  listSessions(): Promise<{ readonly ok: boolean; readonly value?: { readonly items: readonly { readonly ref: { readonly id: string } }[] } }>`,
        `  getSession(sessionId: string): Promise<{ readonly ok: boolean; readonly value?: { readonly ref: { readonly id: string } } }>`,
        `}`,
        `export interface OrganizationClientV2 {`,
        `  readonly apiMajor: number`,
        `  listScopes(): Promise<{ readonly ok: boolean; readonly value?: { readonly items: readonly { readonly id: string }[] } }>`,
        `}`,
        `export interface SessionFacadeV2 {`,
        `  readonly apiMajor: number`,
        `  readonly apiVersion: string`,
        `  openClient(client: unknown): SessionClientV2`,
        `}`,
        `export interface OrganizationFacadeV2 {`,
        `  readonly apiMajor: number`,
        `  readonly apiVersion: string`,
        `  openClient(client: unknown): OrganizationClientV2`,
        `}`,
      ].join('\n') + '\n',
      'utf8',
    )
    writeFileSync(
      join(v2PkgDir, 'lib/index.js'),
      [
        `export const CONDUCTABLE_API_V2_MAJOR = ${CONDUCTABLE_API_V2_MAJOR}`,
        `export const API_V2_VERSION = ${JSON.stringify(API_V2_VERSION)}`,
        `export const SESSION_SERVICE_V2_KEY = ${JSON.stringify(SESSION_SERVICE_V2_KEY)}`,
        `export const ORGANIZATION_SERVICE_V2_KEY = ${JSON.stringify(ORGANIZATION_SERVICE_V2_KEY)}`,
      ].join('\n') + '\n',
      'utf8',
    )
    writeFileSync(
      join(v2ConsumerDir, 'package.json'),
      JSON.stringify({ name: 'e07-v2-consumer', private: true, type: 'module' }),
      'utf8',
    )
    writeFileSync(
      join(v2ConsumerDir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2023',
          lib: ['ES2023', 'DOM'],
          types: [],
          module: 'Node16',
          moduleResolution: 'node16',
          strict: true,
          skipLibCheck: false,
          rootDir: './src',
          outDir: './dist',
        },
        include: ['src/**/*.ts'],
      }),
      'utf8',
    )
    writeFileSync(
      join(v2ConsumerDir, 'src/consumer.ts'),
      [
        `import {`,
        `  API_V2_VERSION,`,
        `  CONDUCTABLE_API_V2_MAJOR,`,
        `  ORGANIZATION_SERVICE_V2_KEY,`,
        `  SESSION_SERVICE_V2_KEY,`,
        `  type OrganizationFacadeV2,`,
        `  type SessionFacadeV2,`,
        `} from '@conductable/api-v2-test'`,
        `export async function runV2ConsumerProbe(`,
        `  ctx: Record<string, unknown>,`,
        `  boundClient: unknown,`,
        `  expectedSessionId: string,`,
        `) {`,
        `  const sessionService = ctx[SESSION_SERVICE_V2_KEY] as SessionFacadeV2 | undefined`,
        `  const orgService = ctx[ORGANIZATION_SERVICE_V2_KEY] as OrganizationFacadeV2 | undefined`,
        `  if (!sessionService || !orgService) {`,
        `    throw new Error('Published v2 services missing from composed Cordis context')`,
        `  }`,
        `  const sessionClient = sessionService.openClient(boundClient)`,
        `  const orgClient = orgService.openClient(boundClient)`,
        `  const got = await sessionClient.getSession(expectedSessionId)`,
        `  const listed = await sessionClient.listSessions()`,
        `  const scopes = await orgClient.listScopes()`,
        `  return {`,
        `    expectedMajor: CONDUCTABLE_API_V2_MAJOR,`,
        `    expectedVersion: API_V2_VERSION,`,
        `    sessionServiceMajor: sessionService.apiMajor,`,
        `    sessionServiceVersion: sessionService.apiVersion,`,
        `    orgServiceMajor: orgService.apiMajor,`,
        `    orgServiceVersion: orgService.apiVersion,`,
        `    sessionClientMajor: sessionClient.apiMajor,`,
        `    orgClientMajor: orgClient.apiMajor,`,
        `    sessionReadOk: got.ok,`,
        `    readSessionId: got.ok ? got.value?.ref.id : undefined,`,
        `    listedSessionIds: listed.ok ? (listed.value?.items.map(s => s.ref.id) ?? []).toSorted() : [],`,
        `    scopeIds: scopes.ok ? (scopes.value?.items.map(s => s.id) ?? []) : [],`,
        `  }`,
        `}`,
      ].join('\n') + '\n',
      'utf8',
    )

    const tscRes = spawnSync(TSC_BIN, ['-p', join(v2ConsumerDir, 'tsconfig.json')], {
      cwd: v2ConsumerDir,
      encoding: 'utf8',
    })
    expect(tscRes.status, `v2 consumer tsc failed:\n${tscRes.stdout}\n${tscRes.stderr}`).toBe(0)
    const compiledV2ConsumerPath = join(v2ConsumerDir, 'dist/consumer.js')

    // 2. Boot the real composed Cordis host with v1 AND the attached v2 facade.
    const composed = await composeCordisPlugins({
      order: ['session', 'organization', 'messaging', 'agent-tools'],
      dataDir: join(workDir, 'coexist-data'),
    })
    const v2 = attachV2Facade(composed.ctx)

    try {
      const rec = composed.ctx as unknown as Record<string, unknown>
      const access = rec[ACCESS_SERVICE_KEY] as AccessServiceHandle & AccessServiceV1
      const sessionV1 = rec[SESSION_SERVICE_KEY] as SessionRegistryV1
      expect(rec[ORGANIZATION_SERVICE_KEY]).toBeDefined()
      v2FacadeCoexists = true

      // Register one v1 provider (^1.0.0) on v1 and one v2 provider (^2.0.0) on v2 simultaneously.
      const v1Prov = makeTrackedProviderSpec('example:e07-v1', '^1.0.0')
      const v2Prov = makeTrackedProviderSpec('example:e07-v2', '^2.0.0')
      const disposeV1Prov = sessionV1.register('provider', v1Prov.spec)
      const disposeV2Prov = v2.sessionV2.register('provider', v2Prov.spec)
      expect(v1Prov.subscribeCalls()).toBe(1)
      expect(v2Prov.subscribeCalls()).toBe(1)

      const ownerAuth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
      expect(ownerAuth.ok).toBe(true)
      if (!ownerAuth.ok) throw new Error(ownerAuth.error.message)

      const boundClient = ownerAuth.value
      const sessionClientV2 = v2.sessionV2.openClient(boundClient)
      const orgClientV2 = v2.organizationV2.openClient(boundClient)

      // Create a session on the v1 provider via v1 client, then read it through the v2 client.
      const createdByV1 = await boundClient.session.command('create', {
        requestId: asRequestId('e07-create-v1'),
        providerInstanceId: v1Prov.spec.id,
      })
      expect(createdByV1.ok).toBe(true)
      if (!createdByV1.ok) throw new Error(createdByV1.error.message)
      const v1SessionId = createdByV1.value.sessionId
      expect(v1SessionId).toBeDefined()

      // Create a session on the v2 provider via v2 client, then read it through the v1 client.
      const createdByV2 = await sessionClientV2.createSession({
        requestId: asRequestId('e07-create-v2'),
        providerInstanceId: v2Prov.spec.id,
      })
      expect(createdByV2.ok).toBe(true)
      if (!createdByV2.ok) throw new Error(createdByV2.error.message)
      const v2SessionId = createdByV2.value.sessionId
      expect(v2SessionId).toBeDefined()

      // Both clients observe BOTH sessions from the single shared registry and SQLite store.
      const listFromV1 = await boundClient.session.query('list', {})
      const listFromV2 = await sessionClientV2.listSessions()
      expect(listFromV1.ok).toBe(true)
      expect(listFromV2.ok).toBe(true)
      if (!listFromV1.ok || !listFromV2.ok) throw new Error('listSessions failed')

      const v1Ids = listFromV1.value.items.map(s => s.ref.id).toSorted()
      const v2Ids = listFromV2.value.items.map(s => s.ref.id).toSorted()
      expect(v1Ids).toEqual([v1SessionId!, v2SessionId!].toSorted())
      expect(v2Ids).toEqual(v1Ids)

      const v1ReadV2 = await boundClient.session.query('get', { sessionId: v2SessionId! })
      const v2ReadV1 = await sessionClientV2.getSession(v1SessionId!)
      expect(v1ReadV2.ok).toBe(true)
      expect(v2ReadV1.ok).toBe(true)

      const scopesFromV2 = await orgClientV2.listScopes()
      expect(scopesFromV2.ok).toBe(true)
      if (scopesFromV2.ok) {
        expect(scopesFromV2.value.items.some(s => s.id === DEFAULT_PERSONAL_SCOPE_ID)).toBe(true)
      }

      // Execute the pre-compiled v2 consumer bytes directly against the live composed Cordis context,
      // verifying all four actual published service/client apiMajor values and shared session reads.
      const compiledV2Consumer = (await import(pathToFileURL(compiledV2ConsumerPath).href)) as {
        runV2ConsumerProbe: (
          ctx: Record<string, unknown>,
          client: unknown,
          expectedSessionId: string,
        ) => Promise<{
          expectedMajor: number
          expectedVersion: string
          sessionServiceMajor: number
          sessionServiceVersion: string
          orgServiceMajor: number
          orgServiceVersion: string
          sessionClientMajor: number
          orgClientMajor: number
          sessionReadOk: boolean
          readSessionId: string | undefined
          listedSessionIds: string[]
          scopeIds: string[]
        }>
      }
      const probeResult = await compiledV2Consumer.runV2ConsumerProbe(rec, boundClient, v1SessionId!)
      expect(probeResult.sessionServiceMajor).toBe(CONDUCTABLE_API_V2_MAJOR)
      expect(probeResult.sessionServiceVersion).toBe(API_V2_VERSION)
      expect(probeResult.orgServiceMajor).toBe(CONDUCTABLE_API_V2_MAJOR)
      expect(probeResult.orgServiceVersion).toBe(API_V2_VERSION)
      expect(probeResult.sessionClientMajor).toBe(CONDUCTABLE_API_V2_MAJOR)
      expect(probeResult.orgClientMajor).toBe(CONDUCTABLE_API_V2_MAJOR)
      expect(probeResult.sessionReadOk).toBe(true)
      expect(probeResult.readSessionId).toBe(v1SessionId)
      expect(probeResult.listedSessionIds).toEqual([v1SessionId!, v2SessionId!].toSorted())
      expect(probeResult.scopeIds).toContain(DEFAULT_PERSONAL_SCOPE_ID)
      v2ConsumerUnmodifiedLoaded = true
      sharedRegistryVerified = true
      sharedDataVerified = true

      // 3. Prove shared authorization: register a restrictive v2 policy on conductableOrganizationV2
      // and verify it denies a bound participant on BOTH v1 and v2 clients, then restores on dispose.
      const ingressVerifier: IngressVerifierV1 = {
        id: 'ingress:e07-test' as IngressId,
        accepts: ['endpointBinding'],
        async verify(cred) {
          if (cred.kind === 'endpointBinding' && cred.token === 'tok-e07-owner') {
            return { endpointRef: DEFAULT_OWNER_ENDPOINT_REF, epoch: 1 }
          }
          return undefined
        },
      }
      const disposeIngress = access.register('ingress', ingressVerifier)
      const participantAuth = await access.authenticate({
        kind: 'endpointBinding',
        ingressId: ingressVerifier.id,
        token: 'tok-e07-owner',
      })
      expect(participantAuth.ok).toBe(true)
      if (!participantAuth.ok) throw new Error(participantAuth.error.message)
      const participantV1 = participantAuth.value
      const participantV2Org = v2.organizationV2.openClient(participantV1)

      const authQuery = { action: 'session.read', scopeId: DEFAULT_PERSONAL_SCOPE_ID } as const

      // Baseline: bound participant is authorized on DEFAULT_PERSONAL_SCOPE_ID through both v1 and v2.
      const baseV1Auth = await participantV1.organization!.query('explainAuthority', authQuery)
      const baseV2Auth = await participantV2Org.explainAuthority(authQuery)
      expect(baseV1Auth.ok && baseV1Auth.value.allowed).toBe(true)
      expect(baseV2Auth.ok && baseV2Auth.value.allowed).toBe(true)

      // Register a v2 restrictive policy denying DEFAULT_PERSONAL_SCOPE_ID.
      const v2Policy: PolicyHookV2 = {
        id: 'policy-e07-v2-deny' as PolicyId,
        name: 'E07 V2 Restrictive Policy',
        apiRange: '^2.0.0',
        evaluate(input) {
          if (input.scopeId === DEFAULT_PERSONAL_SCOPE_ID) {
            return { effect: 'deny', reason: 'restricted by policy-e07-v2-deny' }
          }
          return undefined
        },
      }
      const disposeV2Policy = v2.organizationV2.register('policy', v2Policy)

      // Both v1 and v2 participant clients are denied by the shared v2 policy!
      const v1Denied = await participantV1.organization!.query('explainAuthority', authQuery)
      const v2Denied = await participantV2Org.explainAuthority(authQuery)
      expect(v1Denied.ok).toBe(true)
      expect(v2Denied.ok).toBe(true)
      if (v1Denied.ok) {
        expect(v1Denied.value.allowed).toBe(false)
        expect(v1Denied.value.reason).toContain('policy-e07-v2-deny')
      }
      if (v2Denied.ok) {
        expect(v2Denied.value.allowed).toBe(false)
        expect(v2Denied.value.reason).toContain('policy-e07-v2-deny')
      }

      // Disposing the v2 policy restores authorization on both v1 and v2.
      disposeV2Policy()
      const restoredV1 = await participantV1.organization!.query('explainAuthority', authQuery)
      const restoredV2 = await participantV2Org.explainAuthority(authQuery)
      expect(restoredV1.ok && restoredV1.value.allowed).toBe(true)
      expect(restoredV2.ok && restoredV2.value.allowed).toBe(true)
      sharedAuthorizationVerified = true

      disposeIngress()
      disposeV2Prov()
      disposeV1Prov()
    } finally {
      v2.dispose()
      await composed.dispose()
    }

    passedCases += 1
  }, 30_000)

  it('E07-compat.incompatible-version-refusal: refuses incompatible apiRanges on both v1 and v2 with UNSUPPORTED naming the range and zero partial registration', async () => {
    const workDir = makeTempDir('e07-refusal', createdDirs)
    const composed = await composeCordisPlugins({
      order: ['session', 'organization', 'messaging', 'agent-tools'],
      dataDir: join(workDir, 'refusal-data'),
    })
    const v2 = attachV2Facade(composed.ctx)

    try {
      const rec = composed.ctx as unknown as Record<string, unknown>
      const access = rec[ACCESS_SERVICE_KEY] as AccessServiceHandle & AccessServiceV1
      const sessionV1 = rec[SESSION_SERVICE_KEY] as SessionRegistryV1

      const ownerAuth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
      expect(ownerAuth.ok).toBe(true)
      if (!ownerAuth.ok) throw new Error(ownerAuth.error.message)
      const boundClient = ownerAuth.value
      const sessionClientV2 = v2.sessionV2.openClient(boundClient)

      // Seed active v1 and v2 providers so we prove refusals do not disturb or evict either.
      const liveV1 = makeTrackedProviderSpec('example:live-v1', '^1.0.0')
      const liveV2 = makeTrackedProviderSpec('example:live-v2', '^2.0.0')
      const disposeLiveV1 = sessionV1.register('provider', liveV1.spec)
      const disposeLiveV2 = v2.sessionV2.register('provider', liveV2.spec)

      const assertAcceptedCreateAndReadBack = async (
        res: Awaited<ReturnType<typeof sessionClientV2.createSession>>,
        expectedProviderId: ProviderRegistrationV1['id'],
        readViaV2: boolean,
      ): Promise<void> => {
        expect(res.ok).toBe(true)
        if (!res.ok) throw new Error(res.error.message)
        expect(res.value.state).toBe('dispatched')
        expect(res.value.sessionId).toBeDefined()
        const sessionId = res.value.sessionId!
        const readBack = readViaV2
          ? await sessionClientV2.getSession(sessionId)
          : await boundClient.session.query('get', { sessionId })
        expect(readBack.ok).toBe(true)
        if (!readBack.ok) throw new Error(readBack.error.message)
        expect(readBack.value.ref.id).toBe(sessionId)
        expect(readBack.value.ref.providerInstanceId).toBe(expectedProviderId)
      }

      // V1 incompatible ranges (too old + too new) fail closed with UNSUPPORTED naming the range.
      for (const badV1Range of ['^0.9.0', '<1.0.0', '^2.0.0', '>=2.0.0'] as const) {
        const bad = makeTrackedProviderSpec('example:v1-refused', badV1Range)
        const err = catchConductableError(() => sessionV1.register('provider', bad.spec))
        expect(err.code).toBe('UNSUPPORTED')
        expect(err.message).toContain(badV1Range)
        expect(bad.subscribeCalls()).toBe(0)
      }
      // Prove BOTH original providers remain live and usable after v1 refusals (dispatched + readable).
      const v1StillLiveA = await boundClient.session.command('create', {
        requestId: asRequestId('e07-refusal-live-v1-after-v1'),
        providerInstanceId: liveV1.spec.id,
      })
      const v2StillLiveA = await sessionClientV2.createSession({
        requestId: asRequestId('e07-refusal-live-v2-after-v1'),
        providerInstanceId: liveV2.spec.id,
      })
      await assertAcceptedCreateAndReadBack(v1StillLiveA, liveV1.spec.id, false)
      await assertAcceptedCreateAndReadBack(v2StillLiveA, liveV2.spec.id, true)

      // Re-using the refused ID with a compatible v1 range succeeds cleanly (zero partial registration).
      const okV1AfterRefusal = makeTrackedProviderSpec('example:v1-refused', '^1.0.0')
      const disposeOkV1 = sessionV1.register('provider', okV1AfterRefusal.spec)
      expect(okV1AfterRefusal.subscribeCalls()).toBe(1)
      disposeOkV1()
      incompatibleV1Refused = true

      // V2 incompatible ranges (too old + too new) fail closed on both sessionV2 and organizationV2.
      for (const badV2Range of ['^1.0.0', '<2.0.0', '^3.0.0', '>=3.0.0', '^2.1.0'] as const) {
        const badProv = makeTrackedProviderSpec('example:v2-refused', badV2Range)
        const provErr = catchConductableError(() => v2.sessionV2.register('provider', badProv.spec))
        expect(provErr.code).toBe('UNSUPPORTED')
        expect(provErr.message).toContain(badV2Range)
        expect(badProv.subscribeCalls()).toBe(0)

        const badPolicy: PolicyHookV2 = {
          id: 'policy-v2-refused' as PolicyId,
          name: 'Bad V2 Policy',
          apiRange: badV2Range,
          evaluate: () => undefined,
        }
        const polErr = catchConductableError(() => v2.organizationV2.register('policy', badPolicy))
        expect(polErr.code).toBe('UNSUPPORTED')
        expect(polErr.message).toContain(badV2Range)
      }
      // Prove BOTH original providers remain live and usable after v2 refusals (dispatched + readable).
      const v1StillLiveB = await boundClient.session.command('create', {
        requestId: asRequestId('e07-refusal-live-v1-after-v2'),
        providerInstanceId: liveV1.spec.id,
      })
      const v2StillLiveB = await sessionClientV2.createSession({
        requestId: asRequestId('e07-refusal-live-v2-after-v2'),
        providerInstanceId: liveV2.spec.id,
      })
      await assertAcceptedCreateAndReadBack(v1StillLiveB, liveV1.spec.id, false)
      await assertAcceptedCreateAndReadBack(v2StillLiveB, liveV2.spec.id, true)

      // Re-using both refused IDs with compatible v2 ranges succeeds cleanly (zero partial registration).
      const okV2Prov = makeTrackedProviderSpec('example:v2-refused', '^2.0.0')
      const disposeOkV2Prov = v2.sessionV2.register('provider', okV2Prov.spec)
      expect(okV2Prov.subscribeCalls()).toBe(1)
      disposeOkV2Prov()

      const disposeOkV2Policy = v2.organizationV2.register('policy', {
        id: 'policy-v2-refused' as PolicyId,
        name: 'Good V2 Policy',
        apiRange: '^2.0.0',
        evaluate: () => undefined,
      })
      disposeOkV2Policy()

      incompatibleV2Refused = true
      noPartialRegistration = true

      disposeLiveV2()
      disposeLiveV1()
    } finally {
      v2.dispose()
      await composed.dispose()
    }

    passedCases += 1
  }, 30_000)
})
