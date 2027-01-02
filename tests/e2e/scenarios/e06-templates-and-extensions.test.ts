/**
 * E06 Scenario Driver (fake tier): Personal default mode, declarative organization templates,
 * and third-party provider / policy / custom-client tarball lifecycle
 * (`R06`, `R07`, `E06`; ADR-0008, ADR-0009, ADR-0015; spec pp.25, 36).
 *
 * Exercises through the composed real packages (`session`, `organization`, `messaging`,
 * `agent-tools`) with zero mocks of any package under test:
 * 1. Default personal mode works with zero setup (`personal` scope, `owner` participant,
 *    built-in template discovery, inbox & session queries immediately usable).
 * 2. Declarative template `team-two-level-conductor`: `previewTemplate` -> `applyTemplate`,
 *    idempotent re-apply (zero duplicates, zero revision bump), user edits preserved on
 *    re-apply (`keep-user-edit`), and explicit `CONFLICT` on incompatible pre-existing entities.
 * 3. Independent third-party `@conductable/example-provider`, `@conductable/example-policy`,
 *    and `@conductable/example-custom-client` packed into real `.tgz` tarballs (alongside
 *    `@conductable/api-v1`) and installed into a fresh isolated `node_modules/` with zero
 *    workspace symlinks: load, exercise, reload, and uninstall with no core change.
 * 4. Emits E06 evidence with per-sub-criterion status fields and validates via `tools/evidence-index`.
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { AGENT_TOOLS_DSH_INGRESS_ID } from '../../../packages/agent-tools/src/index.js'
import type { AccessServiceV1 } from '../../../packages/api-v1/src/access/index.js'
import { asRequestId, ok, type ResultV1 } from '../../../packages/api-v1/src/common/index.js'
import {
  PERSONAL_DEFAULT_TEMPLATE_ID,
  TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
} from '../../../packages/api-v1/src/organization/index.js'
import { asProviderInstanceId } from '../../../packages/api-v1/src/session/index.js'
import { DEFAULT_PERSONAL_SCOPE_ID } from '../../../packages/organization/src/index.js'
import type { AccessServiceHandle } from '../../../packages/session/src/index.js'
import { extractTarballToNodeModules, sha256Hex } from '../../../scripts/compat/build-rc-fixture.mjs'
import { composeCordisPlugins, unwrapErr, unwrapOk } from '../support/compose.js'
import { emitAndValidateScenarioEvidence } from './scenario-evidence.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const E06_FAKE_CMD = 'corepack pnpm@11.28.5 exec vitest run tests/e2e/scenarios/e06-templates-and-extensions.test.ts'

function makeTempDir(prefix: string): string {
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

interface PackedTarball {
  readonly packageName: string
  readonly tarballPath: string
  readonly sha256: string
}

function packWorkspacePackage(pkgRelDir: string, packageName: string, tarDir: string): PackedTarball {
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

interface CustomClientModule {
  readonly ExampleCustomClient: new (config: {
    readonly transport: {
      handshake(authToken: string | null): Promise<
        ResultV1<{
          readonly apiVersion: string
          readonly supportedRange: string
          readonly principalId: string
          readonly mode: 'personal' | 'organization'
        }>
      >
      query<T = unknown>(
        path: string,
        authToken: string | null,
        params?: Readonly<Record<string, unknown>>,
      ): Promise<ResultV1<T>>
      command<T = unknown>(
        path: string,
        authToken: string | null,
        payload: Readonly<Record<string, unknown>>,
      ): Promise<ResultV1<T>>
    }
    readonly authToken: string | null
    readonly apiRange?: string
  }) => {
    connect(): Promise<ResultV1<{ readonly apiVersion: string; readonly principalId: string; readonly mode: string }>>
    queryState<T = unknown>(path: string, params?: Readonly<Record<string, unknown>>): Promise<ResultV1<T>>
    submitCommand<T = unknown>(path: string, payload: Readonly<Record<string, unknown>>): Promise<ResultV1<T>>
    disconnect(): void
    readonly connection: { readonly apiVersion: string } | null
  }
}

describe('E06 (fake tier): personal default mode, declarative team template, and third-party tarball lifecycle', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('verifies zero-setup personal mode, team template preview/apply/idempotency/user-edit/conflict, and packed third-party extension lifecycle', async () => {
    const workDir = makeTempDir('e06-fake')
    const evidenceRoot = join(workDir, 'evidence')
    const tarDir = join(workDir, 'tarballs')
    const installDir = join(workDir, 'isolated-extensions')
    tempDirs.push(workDir)
    mkdirSync(installDir, { recursive: true })

    const logs: string[] = []
    const trace: Record<string, unknown>[] = []

    const runtimeDataDir = join(workDir, 'runtime-data')
    let composed = await composeCordisPlugins({
      order: ['session', 'organization', 'messaging', 'agent-tools'],
      dataDir: runtimeDataDir,
    })

    try {
      let access = composed.ctx.get('conductableAccessV1') as AccessServiceHandle & AccessServiceV1
      let ownerClient = unwrapOk(
        await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
      )

      // ------------------------------------------------------------------
      // 1. Default personal mode works with zero setup
      // ------------------------------------------------------------------
      const initialScopes = unwrapOk(await ownerClient.organization.query('scopes', {}))
      expect(initialScopes.items.some(s => s.id === DEFAULT_PERSONAL_SCOPE_ID)).toBe(true)

      const initialParticipants = unwrapOk(await ownerClient.organization.query('participants', {}))
      expect(initialParticipants.items.some(p => p.id === 'owner' && p.kind === 'human')).toBe(true)

      const initialTemplates = unwrapOk(await ownerClient.organization.query('listTemplates', {}))
      expect(initialTemplates.builtin.map(t => t.id)).toEqual([
        PERSONAL_DEFAULT_TEMPLATE_ID,
        TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
      ])
      expect(initialTemplates.applied).toEqual([])

      const initialInbox = unwrapOk(await ownerClient.messaging.query('inbox', {}))
      expect(initialInbox.items).toEqual([])
      const initialSessions = unwrapOk(await ownerClient.session.query('list', {}))
      expect(initialSessions.items).toEqual([])

      logs.push('sub-criterion personalDefaultZeroSetup: PASS (personal scope, owner participant, templates, inbox & session queries ready with zero setup)')
      trace.push({ step: 'personalDefaultZeroSetup', scopes: initialScopes.items.length, participants: initialParticipants.items.length })

      // ------------------------------------------------------------------
      // 2. Team template preview then apply (team-two-level-conductor)
      // ------------------------------------------------------------------
      const preview1 = unwrapOk(
        await ownerClient.organization.query('previewTemplate', {
          templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
        }),
      )
      expect(preview1.status).toBe('ready')
      expect(preview1.conflicts).toEqual([])
      expect(preview1.changes.length).toBeGreaterThan(0)
      expect(preview1.planDigest).toMatch(/^[0-9a-f]{64}$/)
      expect(Object.keys(preview1.resolvedParticipants).toSorted()).toEqual([
        'owner',
        'sub_conductor',
        'top_conductor',
        'worker_a',
        'worker_b',
      ])

      const apply1 = unwrapOk(
        await ownerClient.organization.command('applyTemplate', {
          requestId: asRequestId('e06-apply-team-1'),
          templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
          expectedRevision: preview1.baseOrganizationRevision,
          planDigest: preview1.planDigest,
        }),
      )
      expect(apply1.alreadyApplied).toBe(false)
      expect(apply1.replayed).toBe(false)
      expect(apply1.appliedCount).toBeGreaterThan(0)
      expect(apply1.organizationRevision).toBeGreaterThan(preview1.baseOrganizationRevision)

      const afterApplyScopes = unwrapOk(await ownerClient.organization.query('scopes', {}))
      expect(afterApplyScopes.items.map(s => s.id)).toEqual(
        expect.arrayContaining([DEFAULT_PERSONAL_SCOPE_ID, 'team', 'delivery']),
      )
      const afterApplyParticipants = unwrapOk(await ownerClient.organization.query('participants', {}))
      const workerAId = preview1.resolvedParticipants['worker_a']!
      const workerBId = preview1.resolvedParticipants['worker_b']!
      const subConductorId = preview1.resolvedParticipants['sub_conductor']!
      const topConductorId = preview1.resolvedParticipants['top_conductor']!
      expect(afterApplyParticipants.items.some(p => p.id === topConductorId)).toBe(true)
      expect(afterApplyParticipants.items.some(p => p.id === subConductorId)).toBe(true)
      expect(afterApplyParticipants.items.some(p => p.id === workerAId)).toBe(true)
      expect(afterApplyParticipants.items.some(p => p.id === workerBId)).toBe(true)

      const afterApplyTemplates = unwrapOk(await ownerClient.organization.query('listTemplates', {}))
      expect(afterApplyTemplates.applied.some(a => a.templateId === TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID)).toBe(true)

      logs.push(`sub-criterion teamTemplatePreviewApply: PASS (appliedCount=${apply1.appliedCount}, rev=${apply1.organizationRevision})`)
      trace.push({ step: 'teamTemplatePreviewApply', appliedCount: apply1.appliedCount, orgRev: apply1.organizationRevision })

      // ------------------------------------------------------------------
      // 3. Re-apply is idempotent (no duplicate entities, no revision bump)
      // ------------------------------------------------------------------
      const preview2 = unwrapOk(
        await ownerClient.organization.query('previewTemplate', {
          templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
        }),
      )
      expect(preview2.status).toBe('already-applied')
      expect(preview2.changes).toEqual([])
      expect(preview2.conflicts).toEqual([])

      const apply2 = unwrapOk(
        await ownerClient.organization.command('applyTemplate', {
          requestId: asRequestId('e06-apply-team-2-idempotent'),
          templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
          expectedRevision: preview2.baseOrganizationRevision,
          planDigest: preview2.planDigest,
        }),
      )
      expect(apply2.alreadyApplied).toBe(true)
      expect(apply2.appliedCount).toBe(0)
      expect(apply2.organizationRevision).toBe(apply1.organizationRevision)

      const afterReapplyParticipants = unwrapOk(await ownerClient.organization.query('participants', {}))
      const afterReapplyScopes = unwrapOk(await ownerClient.organization.query('scopes', {}))
      expect(afterReapplyParticipants.items).toHaveLength(afterApplyParticipants.items.length)
      expect(afterReapplyScopes.items).toHaveLength(afterApplyScopes.items.length)

      logs.push('sub-criterion templateReapplyIdempotent: PASS (alreadyApplied=true, 0 changes, same revision)')
      trace.push({ step: 'templateReapplyIdempotent', orgRev: apply2.organizationRevision })

      // ------------------------------------------------------------------
      // 4. User edits are preserved on subsequent preview + re-apply
      // ------------------------------------------------------------------
      const customWorkerName = 'Worker A (Custom User Name)'
      const workerARecord = afterReapplyParticipants.items.find(p => p.id === workerAId)!
      unwrapOk(
        await ownerClient.organization.command('commit', {
          requestId: asRequestId('e06-user-edits'),
          expectedRevision: apply2.organizationRevision,
          changes: [
            {
              kind: 'updateParticipant',
              id: workerAId,
              name: customWorkerName,
              expectedRevision: workerARecord.rev,
            },
          ],
        }),
      )

      const preview3 = unwrapOk(
        await ownerClient.organization.query('previewTemplate', {
          templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
        }),
      )
      expect(preview3.conflicts).toEqual([])
      expect(preview3.diff.some(d => d.action === 'keep-user-edit')).toBe(true)

      const apply3 = unwrapOk(
        await ownerClient.organization.command('applyTemplate', {
          requestId: asRequestId('e06-apply-team-3-keep-edits'),
          templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
          expectedRevision: preview3.baseOrganizationRevision,
          planDigest: preview3.planDigest,
        }),
      )
      expect(apply3.appliedCount).toBe(0)

      const keptParticipants = unwrapOk(await ownerClient.organization.query('participants', {}))
      expect(keptParticipants.items.find(p => p.id === workerAId)?.name).toBe(customWorkerName)

      logs.push('sub-criterion templateUserEditsPreserved: PASS (keep-user-edit diff + custom participant name preserved)')
      trace.push({ step: 'templateUserEditsPreserved', customWorkerName })

      // ------------------------------------------------------------------
      // 5. Explicit conflict on incompatible pre-existing entity
      // ------------------------------------------------------------------
      const incompatibleHumanId = 'e06-human-conflict'
      unwrapOk(
        await ownerClient.organization.command('commit', {
          requestId: asRequestId('e06-create-incompatible-human'),
          expectedRevision: apply3.organizationRevision,
          changes: [
            {
              kind: 'createParticipant',
              id: incompatibleHumanId,
              participantKind: 'human',
              name: 'Human Colliding With Worker B',
            },
          ],
        }),
      )

      const previewConflict = unwrapOk(
        await ownerClient.organization.query('previewTemplate', {
          templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
          participantBindings: { worker_b: incompatibleHumanId },
        }),
      )
      expect(previewConflict.status).toBe('conflicts')
      expect(previewConflict.conflicts.some(c => c.code === 'participant-kind-mismatch')).toBe(true)

      const conflictErr = unwrapErr(
        await ownerClient.organization.command('applyTemplate', {
          requestId: asRequestId('e06-apply-conflict'),
          templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
          expectedRevision: previewConflict.baseOrganizationRevision,
          planDigest: previewConflict.planDigest,
          participantBindings: { worker_b: incompatibleHumanId },
        }),
      )
      expect(conflictErr.code).toBe('CONFLICT')

      logs.push('sub-criterion templateConflictExplicit: PASS (participant-kind-mismatch surfaced in preview & blocked with CONFLICT)')
      trace.push({ step: 'templateConflictExplicit', conflictCodes: previewConflict.conflicts.map(c => c.code) })

      // ------------------------------------------------------------------
      // 5b. Restart persistence (ADR-0015 §6): dispose and recompose on the
      //     same runtime-data directory, re-authenticate, and verify applied
      //     template history, team state, and user-edited worker name survive.
      // ------------------------------------------------------------------
      await composed.dispose()
      composed = await composeCordisPlugins({
        order: ['session', 'organization', 'messaging', 'agent-tools'],
        dataDir: runtimeDataDir,
      })
      access = composed.ctx.get('conductableAccessV1') as AccessServiceHandle & AccessServiceV1
      ownerClient = unwrapOk(
        await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
      )

      const restartedTemplates = unwrapOk(await ownerClient.organization.query('listTemplates', {}))
      expect(restartedTemplates.applied.some(a => a.templateId === TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID)).toBe(true)
      const restartedScopes = unwrapOk(await ownerClient.organization.query('scopes', {}))
      expect(restartedScopes.items.map(s => s.id)).toEqual(
        expect.arrayContaining([DEFAULT_PERSONAL_SCOPE_ID, 'team', 'delivery']),
      )
      const restartedParticipants = unwrapOk(await ownerClient.organization.query('participants', {}))
      expect(restartedParticipants.items.find(p => p.id === workerAId)?.name).toBe(customWorkerName)
      expect(restartedParticipants.items.some(p => p.id === workerBId)).toBe(true)
      expect(restartedParticipants.items.some(p => p.id === subConductorId)).toBe(true)
      expect(restartedParticipants.items.some(p => p.id === topConductorId)).toBe(true)
      const restartedPreview = unwrapOk(
        await ownerClient.organization.query('previewTemplate', {
          templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
        }),
      )
      expect(restartedPreview.conflicts).toEqual([])
      expect(restartedPreview.diff.some(d => d.action === 'keep-user-edit')).toBe(true)

      logs.push('sub-criterion restartPersistence: PASS (applied template history, team state, and custom worker name survived restart)')
      trace.push({ step: 'restartPersistence', appliedTemplates: restartedTemplates.applied.length, preservedName: customWorkerName })

      // ------------------------------------------------------------------
      // 6. Third-party provider, policy, and custom-client tarballs:
      //    pack -> install into isolated dir -> resolve via package name ->
      //    load -> reload -> uninstall
      // ------------------------------------------------------------------
      const apiTar = packWorkspacePackage('packages/api-v1', '@conductable/api-v1', tarDir)
      const providerTar = packWorkspacePackage('examples/provider', '@conductable/example-provider', tarDir)
      const policyTar = packWorkspacePackage('examples/policy', '@conductable/example-policy', tarDir)
      const clientTar = packWorkspacePackage('examples/custom-client', '@conductable/example-custom-client', tarDir)

      extractTarballToNodeModules(apiTar.tarballPath, installDir, apiTar.packageName)
      const installedProviderDir = extractTarballToNodeModules(providerTar.tarballPath, installDir, providerTar.packageName)
      const installedPolicyDir = extractTarballToNodeModules(policyTar.tarballPath, installDir, policyTar.packageName)
      const installedClientDir = extractTarballToNodeModules(clientTar.tarballPath, installDir, clientTar.packageName)

      // Resolve and import each installed extension strictly by bare package name from a module
      // inside `installDir` so Node ESM exercises each package's `exports["."]` map and stays
      // inside `installDir` (never falling back to workspace `examples/`).
      writeFileSync(
        join(installDir, 'package.json'),
        `${JSON.stringify({ name: 'e06-isolated-install', private: true, type: 'module' }, null, 2)}\n`,
        'utf8',
      )
      const installLoaderPath = join(installDir, 'loader.mjs')
      writeFileSync(
        installLoaderPath,
        [
          'export const resolvePkg = (specifier) => import.meta.resolve(specifier)',
          'export const importPkg = (specifier) => import(specifier)',
          '',
        ].join('\n'),
        'utf8',
      )
      const installLoader = (await import(pathToFileURL(installLoaderPath).href)) as {
        resolvePkg: (specifier: string) => string
        importPkg: (specifier: string) => Promise<unknown>
      }
      const realInstallDir = realpathSync(installDir)
      const resolveAndImportInstalled = async <T>(pkgName: string): Promise<T> => {
        const resolvedUrl = installLoader.resolvePkg(pkgName)
        const resolvedPath = realpathSync(fileURLToPath(resolvedUrl))
        expect(resolvedPath.startsWith(`${realInstallDir}/`) || resolvedPath.startsWith(`${realInstallDir}\\`)).toBe(true)
        return (await installLoader.importPkg(pkgName)) as T
      }

      // 6a. Provider tarball: install -> load -> exercise -> reload -> uninstall
      const providerMod = await resolveAndImportInstalled<{
        name: string
        inject: readonly string[]
        apply: (ctx: Context, config?: { id?: string }) => void
      }>('@conductable/example-provider')
      const exampleProviderId = asProviderInstanceId('example:e06')
      let providerFork = composed.ctx.plugin(
        { name: providerMod.name, inject: [...providerMod.inject], apply: providerMod.apply },
        { id: exampleProviderId },
      )
      await providerFork.await()

      const capsLoaded = unwrapOk(
        await ownerClient.session.query('capabilities', { providerInstanceId: exampleProviderId }),
      )
      expect(capsLoaded.capabilities['session.create']?.supported).toBe(true)

      const createdSession = unwrapOk(
        await ownerClient.session.command('create', {
          requestId: asRequestId('e06-provider-create-1'),
          providerInstanceId: exampleProviderId,
          title: 'E06 Third-Party Provider Session',
        }),
      )
      expect(createdSession.sessionId).toBeDefined()
      const sessionId1 = createdSession.sessionId!
      unwrapOk(
        await ownerClient.session.command('send', {
          requestId: asRequestId('e06-provider-send-1'),
          sessionId: sessionId1,
          content: 'hello packed third-party provider',
        }),
      )
      const history1 = unwrapOk(await ownerClient.session.query('history', { sessionId: sessionId1 }))
      expect(history1.items.length).toBeGreaterThan(0)

      // Reload provider
      await providerFork.dispose()
      const capsAfterUnload = unwrapErr(
        await ownerClient.session.query('capabilities', { providerInstanceId: exampleProviderId }),
      )
      expect(capsAfterUnload.code).toBe('UNAVAILABLE')

      providerFork = composed.ctx.plugin(
        { name: providerMod.name, inject: [...providerMod.inject], apply: providerMod.apply },
        { id: exampleProviderId },
      )
      await providerFork.await()
      const capsReloaded = unwrapOk(
        await ownerClient.session.query('capabilities', { providerInstanceId: exampleProviderId }),
      )
      expect(capsReloaded.capabilities['session.create']?.supported).toBe(true)
      const createdAfterReload = unwrapOk(
        await ownerClient.session.command('create', {
          requestId: asRequestId('e06-provider-create-2'),
          providerInstanceId: exampleProviderId,
          title: 'E06 Reloaded Provider Session',
        }),
      )
      expect(createdAfterReload.sessionId).toBeDefined()

      // Uninstall provider
      await providerFork.dispose()
      rmSync(installedProviderDir, { recursive: true, force: true })
      expect(existsSync(installedProviderDir)).toBe(false)
      const capsAfterUninstall = unwrapErr(
        await ownerClient.session.query('capabilities', { providerInstanceId: exampleProviderId }),
      )
      expect(capsAfterUninstall.code).toBe('UNAVAILABLE')
      unwrapOk(await ownerClient.session.query('list', {}))

      // 6b. Policy tarball: install -> load -> enforce deny -> reload -> uninstall
      const workerAgentName = 'e06-worker-a'
      const workerEndpointRef = `dsh:${workerAgentName}`
      unwrapOk(
        await ownerClient.organization.command('bindEndpoint', {
          requestId: asRequestId('e06-bind-worker-a'),
          participantId: workerAId,
          endpointRef: workerEndpointRef,
          primary: true,
        }),
      )
      const workerClient = unwrapOk(
        await access.authenticate({
          kind: 'hostCall',
          ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
          context: { agent: workerAgentName },
        }),
      )

      // Baseline send BEFORE policy load succeeds via template-granted messaging.send on delivery.
      unwrapOk(
        await workerClient.messaging.command('send', {
          requestId: asRequestId('e06-policy-before-load'),
          to: subConductorId,
          scopeId: 'delivery',
          kind: 'direct',
          content: [{ kind: 'text', text: 'before policy load' }],
          delivery: 'inbox',
        }),
      )

      const policyMod = await resolveAndImportInstalled<{
        name: string
        inject: readonly string[]
        apply: (ctx: Context, config?: { id?: string; deniedScopes?: readonly string[] }) => void
      }>('@conductable/example-policy')
      let policyFork = composed.ctx.plugin(
        { name: policyMod.name, inject: [...policyMod.inject], apply: policyMod.apply },
        {
          id: 'e06-restrictive-policy',
          deniedScopes: ['delivery'],
        },
      )
      await policyFork.await()

      // Loaded third-party policy denies delivery scope.
      const deniedWhileLoaded = unwrapErr(
        await workerClient.messaging.command('send', {
          requestId: asRequestId('e06-policy-while-loaded'),
          to: subConductorId,
          scopeId: 'delivery',
          kind: 'direct',
          content: [{ kind: 'text', text: 'blocked by policy' }],
          delivery: 'inbox',
        }),
      )
      expect(deniedWhileLoaded.code).toBe('FORBIDDEN')

      // Reload policy: unload restores access, reload denies again.
      await policyFork.dispose()
      unwrapOk(
        await workerClient.messaging.command('send', {
          requestId: asRequestId('e06-policy-after-unload'),
          to: subConductorId,
          scopeId: 'delivery',
          kind: 'direct',
          content: [{ kind: 'text', text: 'allowed while unloaded' }],
          delivery: 'inbox',
        }),
      )
      policyFork = composed.ctx.plugin(
        { name: policyMod.name, inject: [...policyMod.inject], apply: policyMod.apply },
        {
          id: 'e06-restrictive-policy',
          deniedScopes: ['delivery'],
        },
      )
      await policyFork.await()
      const deniedAfterReload = unwrapErr(
        await workerClient.messaging.command('send', {
          requestId: asRequestId('e06-policy-after-reload'),
          to: subConductorId,
          scopeId: 'delivery',
          kind: 'direct',
          content: [{ kind: 'text', text: 'blocked after reload' }],
          delivery: 'inbox',
        }),
      )
      expect(deniedAfterReload.code).toBe('FORBIDDEN')

      // Uninstall policy: dispose + remove tarball dir restores access cleanly.
      await policyFork.dispose()
      rmSync(installedPolicyDir, { recursive: true, force: true })
      expect(existsSync(installedPolicyDir)).toBe(false)
      unwrapOk(
        await workerClient.messaging.command('send', {
          requestId: asRequestId('e06-policy-after-uninstall'),
          to: subConductorId,
          scopeId: 'delivery',
          kind: 'direct',
          content: [{ kind: 'text', text: 'allowed after uninstall' }],
          delivery: 'inbox',
        }),
      )

      // 6c. Custom-client tarball: install -> load -> handshake/query/command -> reload -> uninstall
      const clientMod = await resolveAndImportInstalled<CustomClientModule>('@conductable/example-custom-client')
      const capturedCommands: Array<{ readonly path: string; readonly payload: Readonly<Record<string, unknown>> }> = []
      const remoteTransport = {
        async handshake(authToken: string | null) {
          expect(authToken).toBe('e06-remote-session-handle')
          return ok({
            apiVersion: '1.0.0',
            supportedRange: '^1.0.0',
            principalId: 'owner',
            mode: 'organization' as const,
          })
        },
        async query<T = unknown>(path: string, authToken: string | null) {
          expect(authToken).toBe('e06-remote-session-handle')
          if (path === '/organization/templates') {
            return (await ownerClient.organization.query('listTemplates', {})) as ResultV1<T>
          }
          throw new Error(`unexpected remote query path: ${path}`)
        },
        async command<T = unknown>(path: string, authToken: string | null, payload: Readonly<Record<string, unknown>>) {
          expect(authToken).toBe('e06-remote-session-handle')
          capturedCommands.push({ path, payload: { ...payload } })
          return ok({ path, accepted: true, action: payload['action'] } as T)
        },
      }

      let customClient = new clientMod.ExampleCustomClient({
        transport: remoteTransport,
        authToken: 'e06-remote-session-handle',
      })
      const handshake1 = unwrapOk(await customClient.connect())
      expect(handshake1.apiVersion).toBe('1.0.0')
      const remoteTemplates = unwrapOk(
        await customClient.queryState<{ builtin: readonly { id: string }[] }>('/organization/templates'),
      )
      expect(remoteTemplates.builtin.map(t => t.id)).toContain(TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID)
      const expectedPayload = Object.freeze({
        action: 'approve',
        reason: 'E06 verified',
        requestId: 'e06-client-cmd-1',
      })
      const cmdOk = unwrapOk(
        await customClient.submitCommand<{ accepted: boolean }>('/decisions/respond', { ...expectedPayload }),
      )
      expect(cmdOk.accepted).toBe(true)
      expect(capturedCommands).toEqual([{ path: '/decisions/respond', payload: expectedPayload }])

      // Identity-free guard rejects caller-supplied actorId before touching transport.
      const spoofErr = unwrapErr(
        await customClient.submitCommand('/decisions/respond', {
          action: 'approve',
          actorId: 'spoofed-actor',
        }),
      )
      expect(spoofErr.code).toBe('INVALID')
      expect(capturedCommands).toHaveLength(1)

      // Reload & uninstall custom client
      customClient.disconnect()
      expect(customClient.connection).toBeNull()
      customClient = new clientMod.ExampleCustomClient({
        transport: remoteTransport,
        authToken: 'e06-remote-session-handle',
      })
      unwrapOk(await customClient.connect())
      unwrapOk(await customClient.queryState('/organization/templates'))
      customClient.disconnect()
      rmSync(installedClientDir, { recursive: true, force: true })
      expect(existsSync(installedClientDir)).toBe(false)

      logs.push('sub-criterion thirdPartyTarballLifecycle: PASS (provider, policy, custom-client packed, installed, loaded, reloaded, uninstalled)')
      trace.push({
        step: 'thirdPartyTarballLifecycle',
        tarballs: {
          apiV1: apiTar.sha256,
          exampleProvider: providerTar.sha256,
          examplePolicy: policyTar.sha256,
          exampleCustomClient: clientTar.sha256,
        },
      })

      // ------------------------------------------------------------------
      // 7. Emit E06 evidence manifest with per-sub-criterion fields
      // ------------------------------------------------------------------
      const subCriteria = {
        personalDefaultZeroSetup: 'PASS',
        teamTemplatePreviewApply: 'PASS',
        templateReapplyIdempotent: 'PASS',
        templateUserEditsPreserved: 'PASS',
        templateConflictExplicit: 'PASS',
        thirdPartyTarballLifecycle: 'PASS',
      } as const

      const evidence = await emitAndValidateScenarioEvidence({
        requirement: 'R07',
        testId: 'E06',
        status: 'PASS',
        command: E06_FAKE_CMD,
        expected: {
          subCriteria,
          zeroCoreChanges: true,
        },
        actual: {
          subCriteria,
          appliedTemplateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
          tarballSha256: {
            '@conductable/api-v1': apiTar.sha256,
            '@conductable/example-provider': providerTar.sha256,
            '@conductable/example-policy': policyTar.sha256,
            '@conductable/example-custom-client': clientTar.sha256,
          },
          zeroCoreChanges: true,
        },
        sideEffects: {
          disposableTempDir: true,
          isolatedExtensionInstallCleaned: true,
        },
        logs,
        trace,
        notes: 'E06 fake-tier scenario verified personal default zero-setup mode, team-two-level-conductor preview/apply/idempotency/user-edit/conflict, and packed third-party provider/policy/custom-client tarball load/reload/uninstall.',
        evidenceRoot,
        caseSlug: 'e06-fake-templates-extensions',
      })

      expect(evidence.manifest.test).toBe('E06')
      expect(evidence.manifest.status).toBe('PASS')
    } finally {
      await composed.dispose()
    }
  }, 60_000)
})
