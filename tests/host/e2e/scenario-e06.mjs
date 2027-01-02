/**
 * Real-DSH-host E06 scenario (`e06-boot1` + `e06-boot2`):
 * - Boot 1: default personal mode zero-setup, `team-two-level-conductor` preview/apply,
 *   idempotent re-apply, user edit preservation (`keep-user-edit`), and explicit `CONFLICT`.
 * - Boot 2 (after real DSH process restart on the same profile home): restart persistence of
 *   applied template history + user edits, followed by install/load/reload/uninstall of packed
 *   third-party `@conductable/example-provider`, `@conductable/example-policy`, and
 *   `@conductable/example-custom-client` tarballs resolved strictly by bare package name inside
 *   `CONDUCTABLE_E06_INSTALL_DIR`.
 */
import { existsSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { emit, mountConductableStack, readJson, unwrapOk, writeJson } from './driver-common.mjs'

const PERSONAL_DEFAULT_ID = 'personal-default'
const TEAM_TEMPLATE_ID = 'team-two-level-conductor'

function unwrapErr(res, label) {
  if (res.ok) throw new Error(`${label} expected error, got ok`)
  return res.error
}

/** Boot 1: zero-setup personal mode + team template preview/apply/idempotency/user-edit/conflict. */
export async function runE06Boot1(ctx, mods, tracePath, statePath) {
  const turnTriggers = new Map()
  const { owner } = await mountConductableStack(ctx, mods, turnTriggers)

  // 1. Default personal mode works with zero setup
  const initialScopes = unwrapOk(await owner.organization.query('scopes', {}), 'initial scopes')
  const hasPersonalScope = initialScopes.items.some(s => s.id === 'personal')
  const initialParticipants = unwrapOk(await owner.organization.query('participants', {}), 'initial participants')
  const hasOwnerParticipant = initialParticipants.items.some(p => p.id === 'owner' && p.kind === 'human')
  const initialTemplates = unwrapOk(await owner.organization.query('listTemplates', {}), 'initial templates')
  const initialInbox = unwrapOk(await owner.messaging.query('inbox', {}), 'initial inbox')
  const initialSessions = unwrapOk(await owner.session.query('list', {}), 'initial sessions')

  // 2. Team template preview then apply
  const preview1 = unwrapOk(
    await owner.organization.query('previewTemplate', { templateId: TEAM_TEMPLATE_ID }),
    'preview team 1',
  )
  const apply1 = unwrapOk(
    await owner.organization.command('applyTemplate', {
      requestId: 'e06-host-apply-1',
      templateId: TEAM_TEMPLATE_ID,
      expectedRevision: preview1.baseOrganizationRevision,
      planDigest: preview1.planDigest,
    }),
    'apply team 1',
  )
  const afterApplyScopes = unwrapOk(await owner.organization.query('scopes', {}), 'scopes after apply')
  const afterApplyParticipants = unwrapOk(await owner.organization.query('participants', {}), 'participants after apply')
  const afterApplyTemplates = unwrapOk(await owner.organization.query('listTemplates', {}), 'templates after apply')

  const workerAId = preview1.resolvedParticipants['worker_a']
  const workerBId = preview1.resolvedParticipants['worker_b']
  const subConductorId = preview1.resolvedParticipants['sub_conductor']
  const topConductorId = preview1.resolvedParticipants['top_conductor']

  // 3. Re-apply is idempotent
  const preview2 = unwrapOk(
    await owner.organization.query('previewTemplate', { templateId: TEAM_TEMPLATE_ID }),
    'preview team 2',
  )
  const apply2 = unwrapOk(
    await owner.organization.command('applyTemplate', {
      requestId: 'e06-host-apply-2-idempotent',
      templateId: TEAM_TEMPLATE_ID,
      expectedRevision: preview2.baseOrganizationRevision,
      planDigest: preview2.planDigest,
    }),
    'apply team 2',
  )
  const afterReapplyParticipants = unwrapOk(await owner.organization.query('participants', {}), 'participants after reapply')
  const afterReapplyScopes = unwrapOk(await owner.organization.query('scopes', {}), 'scopes after reapply')

  // 4. User edits are preserved on re-apply
  const customWorkerName = 'Worker A (Real Host Custom Name)'
  const workerARecord = afterReapplyParticipants.items.find(p => p.id === workerAId)
  unwrapOk(
    await owner.organization.command('commit', {
      requestId: 'e06-host-user-edit',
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
    'commit user edit',
  )
  const preview3 = unwrapOk(
    await owner.organization.query('previewTemplate', { templateId: TEAM_TEMPLATE_ID }),
    'preview team 3',
  )
  const apply3 = unwrapOk(
    await owner.organization.command('applyTemplate', {
      requestId: 'e06-host-apply-3-keep-edits',
      templateId: TEAM_TEMPLATE_ID,
      expectedRevision: preview3.baseOrganizationRevision,
      planDigest: preview3.planDigest,
    }),
    'apply team 3',
  )
  const keptParticipants = unwrapOk(await owner.organization.query('participants', {}), 'participants after keep edits')

  // 5. Explicit conflict on incompatible pre-existing entity
  const incompatibleHumanId = 'e06-host-human-conflict'
  unwrapOk(
    await owner.organization.command('commit', {
      requestId: 'e06-host-create-conflict-human',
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
    'create conflict human',
  )
  const previewConflict = unwrapOk(
    await owner.organization.query('previewTemplate', {
      templateId: TEAM_TEMPLATE_ID,
      participantBindings: { worker_b: incompatibleHumanId },
    }),
    'preview conflict',
  )
  const conflictErr = unwrapErr(
    await owner.organization.command('applyTemplate', {
      requestId: 'e06-host-apply-conflict',
      templateId: TEAM_TEMPLATE_ID,
      expectedRevision: previewConflict.baseOrganizationRevision,
      planDigest: previewConflict.planDigest,
      participantBindings: { worker_b: incompatibleHumanId },
    }),
    'apply conflict',
  )

  writeJson(statePath, {
    workerAId,
    workerBId,
    subConductorId,
    topConductorId,
    customWorkerName,
  })

  emit(tracePath, 'e06/boot1', {
    hasPersonalScope,
    hasOwnerParticipant,
    builtinTemplateIds: initialTemplates.builtin.map(t => t.id),
    initialAppliedCount: initialTemplates.applied.length,
    initialInboxCount: initialInbox.items.length,
    initialSessionCount: initialSessions.items.length,
    preview1Status: preview1.status,
    apply1AppliedCount: apply1.appliedCount,
    apply1AlreadyApplied: apply1.alreadyApplied,
    scopeIdsAfterApply: afterApplyScopes.items.map(s => s.id),
    allTeamParticipantsPresent: [topConductorId, subConductorId, workerAId, workerBId].every(id =>
      afterApplyParticipants.items.some(p => p.id === id),
    ),
    appliedHistoryRecorded: afterApplyTemplates.applied.some(a => a.templateId === TEAM_TEMPLATE_ID),
    preview2Status: preview2.status,
    apply2AlreadyApplied: apply2.alreadyApplied,
    apply2AppliedCount: apply2.appliedCount,
    reapplySameRevision: apply2.organizationRevision === apply1.organizationRevision,
    reapplySameCounts:
      afterReapplyParticipants.items.length === afterApplyParticipants.items.length &&
      afterReapplyScopes.items.length === afterApplyScopes.items.length,
    preview3KeepUserEdit: preview3.diff.some(d => d.action === 'keep-user-edit'),
    apply3AppliedCount: apply3.appliedCount,
    preservedWorkerName: keptParticipants.items.find(p => p.id === workerAId)?.name,
    conflictPreviewStatus: previewConflict.status,
    conflictCodes: previewConflict.conflicts.map(c => c.code),
    conflictApplyErrorCode: conflictErr.code,
    personalDefaultPresent: initialTemplates.builtin.some(t => t.id === PERSONAL_DEFAULT_ID),
  })
  emit(tracePath, 'probe/done', { scenario: 'e06-boot1' })
}

/** Boot 2: restart persistence + packed third-party provider/policy/custom-client tarball lifecycle. */
export async function runE06Boot2(ctx, mods, tracePath, statePath) {
  const saved = readJson(statePath)
  const installDir = process.env.CONDUCTABLE_E06_INSTALL_DIR
  if (!installDir) throw new Error('CONDUCTABLE_E06_INSTALL_DIR is required for e06-boot2')

  const turnTriggers = new Map()
  const { access, owner } = await mountConductableStack(ctx, mods, turnTriggers)

  // 1. Verify restart persistence of applied template history, team state, and user edits
  const restartedTemplates = unwrapOk(await owner.organization.query('listTemplates', {}), 'restarted templates')
  const restartedScopes = unwrapOk(await owner.organization.query('scopes', {}), 'restarted scopes')
  const restartedParticipants = unwrapOk(await owner.organization.query('participants', {}), 'restarted participants')
  const restartedPreview = unwrapOk(
    await owner.organization.query('previewTemplate', { templateId: TEAM_TEMPLATE_ID }),
    'restarted preview',
  )

  // 2. Resolve and import packed third-party tarballs strictly by bare package name inside installDir
  const realInstallDir = realpathSync(installDir)
  const installLoader = await import(pathToFileURL(join(installDir, 'loader.mjs')).href)
  const resolveAndImportInstalled = async pkgName => {
    const resolvedUrl = installLoader.resolvePkg(pkgName)
    const resolvedPath = realpathSync(fileURLToPath(resolvedUrl))
    if (!resolvedPath.startsWith(`${realInstallDir}/`) && !resolvedPath.startsWith(`${realInstallDir}\\`)) {
      throw new Error(`Package ${pkgName} resolved outside isolated install dir: ${resolvedPath}`)
    }
    return installLoader.importPkg(pkgName)
  }

  // 2a. Third-party provider tarball: load -> exercise -> reload -> uninstall
  const providerMod = await resolveAndImportInstalled('@conductable/example-provider')
  const exampleProviderId = 'example:e06-host'
  let providerFork = ctx.plugin(
    { name: providerMod.name, inject: [...providerMod.inject], apply: providerMod.apply },
    { id: exampleProviderId },
  )
  await providerFork.await()

  const capsLoaded = unwrapOk(
    await owner.session.query('capabilities', { providerInstanceId: exampleProviderId }),
    'provider caps loaded',
  )
  const created1 = unwrapOk(
    await owner.session.command('create', {
      requestId: 'e06-host-prov-create-1',
      providerInstanceId: exampleProviderId,
      title: 'E06 Host Third-Party Provider Session',
    }),
    'provider create 1',
  )
  unwrapOk(
    await owner.session.command('send', {
      requestId: 'e06-host-prov-send-1',
      sessionId: created1.sessionId,
      content: 'hello real host third-party provider',
    }),
    'provider send 1',
  )
  const history1 = unwrapOk(
    await owner.session.query('history', { sessionId: created1.sessionId }),
    'provider history 1',
  )

  await providerFork.dispose()
  const capsAfterUnload = unwrapErr(
    await owner.session.query('capabilities', { providerInstanceId: exampleProviderId }),
    'provider caps after unload',
  )

  providerFork = ctx.plugin(
    { name: providerMod.name, inject: [...providerMod.inject], apply: providerMod.apply },
    { id: exampleProviderId },
  )
  await providerFork.await()
  const created2 = unwrapOk(
    await owner.session.command('create', {
      requestId: 'e06-host-prov-create-2',
      providerInstanceId: exampleProviderId,
      title: 'E06 Host Reloaded Provider Session',
    }),
    'provider create 2',
  )
  const reloadedSession2 = unwrapOk(
    await owner.session.query('get', { sessionId: created2.sessionId }),
    'provider get 2',
  )

  await providerFork.dispose()
  const installedProviderDir = join(installDir, 'node_modules/@conductable/example-provider')
  rmSync(installedProviderDir, { recursive: true, force: true })
  const capsAfterUninstall = unwrapErr(
    await owner.session.query('capabilities', { providerInstanceId: exampleProviderId }),
    'provider caps after uninstall',
  )
  unwrapOk(await owner.session.query('list', {}), 'core session list after provider uninstall')

  // 2b. Third-party policy tarball: load -> enforce deny -> reload -> uninstall
  const workerAgentName = 'e06-host-worker-a'
  const workerEndpointRef = `dsh:${workerAgentName}`
  unwrapOk(
    await owner.organization.command('bindEndpoint', {
      requestId: 'e06-host-bind-worker-a',
      participantId: saved.workerAId,
      endpointRef: workerEndpointRef,
      primary: true,
    }),
    'bind worker_a',
  )
  const workerClient = unwrapOk(
    await access.authenticate({
      kind: 'hostCall',
      ingressId: mods.agentTools.AGENT_TOOLS_DSH_INGRESS_ID,
      context: { agent: workerAgentName },
    }),
    'auth worker_a',
  )

  unwrapOk(
    await workerClient.messaging.command('send', {
      requestId: 'e06-host-pol-before',
      to: saved.subConductorId,
      scopeId: 'delivery',
      kind: 'direct',
      content: [{ kind: 'text', text: 'before policy load' }],
      delivery: 'inbox',
    }),
    'send before policy load',
  )

  const policyMod = await resolveAndImportInstalled('@conductable/example-policy')
  let policyFork = ctx.plugin(
    { name: policyMod.name, inject: [...policyMod.inject], apply: policyMod.apply },
    { id: 'e06-host-policy', deniedScopes: ['delivery'] },
  )
  await policyFork.await()

  const deniedLoaded = unwrapErr(
    await workerClient.messaging.command('send', {
      requestId: 'e06-host-pol-loaded',
      to: saved.subConductorId,
      scopeId: 'delivery',
      kind: 'direct',
      content: [{ kind: 'text', text: 'blocked by policy' }],
      delivery: 'inbox',
    }),
    'send while policy loaded',
  )

  await policyFork.dispose()
  unwrapOk(
    await workerClient.messaging.command('send', {
      requestId: 'e06-host-pol-unloaded',
      to: saved.subConductorId,
      scopeId: 'delivery',
      kind: 'direct',
      content: [{ kind: 'text', text: 'allowed while unloaded' }],
      delivery: 'inbox',
    }),
    'send while policy unloaded',
  )

  policyFork = ctx.plugin(
    { name: policyMod.name, inject: [...policyMod.inject], apply: policyMod.apply },
    { id: 'e06-host-policy', deniedScopes: ['delivery'] },
  )
  await policyFork.await()
  const deniedReloaded = unwrapErr(
    await workerClient.messaging.command('send', {
      requestId: 'e06-host-pol-reloaded',
      to: saved.subConductorId,
      scopeId: 'delivery',
      kind: 'direct',
      content: [{ kind: 'text', text: 'blocked after reload' }],
      delivery: 'inbox',
    }),
    'send after policy reload',
  )

  await policyFork.dispose()
  const installedPolicyDir = join(installDir, 'node_modules/@conductable/example-policy')
  rmSync(installedPolicyDir, { recursive: true, force: true })
  unwrapOk(
    await workerClient.messaging.command('send', {
      requestId: 'e06-host-pol-uninstalled',
      to: saved.subConductorId,
      scopeId: 'delivery',
      kind: 'direct',
      content: [{ kind: 'text', text: 'allowed after uninstall' }],
      delivery: 'inbox',
    }),
    'send after policy uninstall',
  )

  // 2c. Third-party custom-client tarball: load -> handshake/query/command -> reload -> uninstall
  const clientMod = await resolveAndImportInstalled('@conductable/example-custom-client')
  const capturedCommands = []
  const remoteTransport = {
    async handshake(authToken) {
      if (authToken !== 'e06-host-remote-handle') throw new Error('unexpected authToken')
      return {
        ok: true,
        value: {
          apiVersion: '1.0.0',
          supportedRange: '^1.0.0',
          principalId: 'owner',
          mode: 'organization',
        },
      }
    },
    async query(path, authToken) {
      if (authToken !== 'e06-host-remote-handle') throw new Error('unexpected authToken')
      if (path === '/organization/templates') {
        return owner.organization.query('listTemplates', {})
      }
      throw new Error(`unexpected remote query path: ${path}`)
    },
    async command(path, authToken, payload) {
      if (authToken !== 'e06-host-remote-handle') throw new Error('unexpected authToken')
      capturedCommands.push({ path, payload: { ...payload } })
      return { ok: true, value: { path, accepted: true, action: payload.action } }
    },
  }

  let customClient = new clientMod.ExampleCustomClient({
    transport: remoteTransport,
    authToken: 'e06-host-remote-handle',
  })
  const handshake1 = unwrapOk(await customClient.connect(), 'custom client connect 1')
  const remoteTemplates = unwrapOk(
    await customClient.queryState('/organization/templates'),
    'custom client query templates',
  )
  const expectedPayload = Object.freeze({
    action: 'approve',
    reason: 'E06 real host verified',
    requestId: 'e06-host-client-cmd-1',
  })
  const cmdOk = unwrapOk(
    await customClient.submitCommand('/decisions/respond', { ...expectedPayload }),
    'custom client command',
  )
  const spoofErr = unwrapErr(
    await customClient.submitCommand('/decisions/respond', {
      action: 'approve',
      actorId: 'spoofed-actor',
    }),
    'custom client spoof guard',
  )

  customClient.disconnect()
  const client1DisconnectedNull = customClient.connection === null
  const client1DisconnectedErr = unwrapErr(
    await customClient.queryState('/organization/templates'),
    'custom client 1 query after disconnect',
  )

  customClient = new clientMod.ExampleCustomClient({
    transport: remoteTransport,
    authToken: 'e06-host-remote-handle',
  })
  unwrapOk(await customClient.connect(), 'custom client connect 2')
  unwrapOk(await customClient.queryState('/organization/templates'), 'custom client query 2')
  customClient.disconnect()
  const client2DisconnectedNull = customClient.connection === null
  const client2DisconnectedErr = unwrapErr(
    await customClient.queryState('/organization/templates'),
    'custom client 2 query after disconnect',
  )
  const installedClientDir = join(installDir, 'node_modules/@conductable/example-custom-client')
  rmSync(installedClientDir, { recursive: true, force: true })

  emit(tracePath, 'e06/boot2', {
    restartedAppliedRecorded: restartedTemplates.applied.some(a => a.templateId === TEAM_TEMPLATE_ID),
    restartedScopeIds: restartedScopes.items.map(s => s.id),
    restartedWorkerName: restartedParticipants.items.find(p => p.id === saved.workerAId)?.name,
    restartedAllTeamPresent: [saved.topConductorId, saved.subConductorId, saved.workerAId, saved.workerBId].every(id =>
      restartedParticipants.items.some(p => p.id === id),
    ),
    restartedKeepUserEdit: restartedPreview.diff.some(d => d.action === 'keep-user-edit'),
    restartedConflictsCount: restartedPreview.conflicts.length,
    providerCreateSupported: capsLoaded.capabilities['session.create']?.supported === true,
    providerHistoryCount: history1.items.length,
    providerUnloadCode: capsAfterUnload.code,
    providerSession1Id: created1.sessionId,
    providerSession2Id: created2.sessionId,
    providerReloadDistinctSessionId: Boolean(created1.sessionId) && Boolean(created2.sessionId) && created1.sessionId !== created2.sessionId,
    providerReloadReadbackTitle: reloadedSession2.title,
    providerUninstallCode: capsAfterUninstall.code,
    providerDirRemoved: !existsSync(installedProviderDir),
    policyLoadedDenyCode: deniedLoaded.code,
    policyReloadedDenyCode: deniedReloaded.code,
    policyDirRemoved: !existsSync(installedPolicyDir),
    clientHandshakeVersion: handshake1.apiVersion,
    clientHasTeamTemplate: remoteTemplates.builtin.some(t => t.id === TEAM_TEMPLATE_ID),
    clientCommandAccepted: cmdOk.accepted === true,
    clientCapturedCommands: capturedCommands,
    clientSpoofCode: spoofErr.code,
    client1DisconnectedNull,
    client1DisconnectedErrCode: client1DisconnectedErr.code,
    client2DisconnectedNull,
    client2DisconnectedErrCode: client2DisconnectedErr.code,
    clientDirRemoved: !existsSync(installedClientDir),
  })
  emit(tracePath, 'probe/done', { scenario: 'e06-boot2' })
}
