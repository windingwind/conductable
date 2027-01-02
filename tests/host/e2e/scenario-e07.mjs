/**
 * Real-DSH-host E07 scenario (`e07-boot1`, `e07-boot2`, `e07-boot3`):
 * - Boot 1: seeds `team-two-level-conductor` + user edit, activates the packed unmodified
 *   `@conductable/e07-frozen-rc-consumer` plugin (L4 #183), attaches a minimal test-v2 facade
 *   alongside v1 over the real DSH Cordis context, verifies v1+v2 coexistence (shared session
 *   store + v2 restrictive policy on `worker_a`), and verifies incompatible API-range refusal
 *   with zero partial registration and live v1/v2 providers surviving.
 * - Boot 2 (after real DSH process restart): verifies persisted template history + user edit
 *   survived restart, re-activates the packed unmodified RC consumer plugin with a fresh nonce,
 *   and applies a post-upgrade edit.
 * - Boot 3 (after SQLite rollback): verifies pre-upgrade template history and user edit are
 *   restored cleanly.
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { emit, mountConductableStack, readJson, unwrapOk, writeJson } from './driver-common.mjs'

const TEAM_TEMPLATE_ID = 'team-two-level-conductor'
const API_V2_VERSION = '2.0.0'

function parseSemver(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version).trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined
}

function cmpSemver(a, b) {
  if (a[0] !== b[0]) return a[0] - b[0]
  if (a[1] !== b[1]) return a[1] - b[1]
  return a[2] - b[2]
}

function satisfiesV2Range(version, range) {
  const parsed = parseSemver(version)
  if (!parsed || typeof range !== 'string' || !range.trim()) return false
  return range.trim().split(/\s+/).every(tok => {
    if (tok.startsWith('^')) {
      const base = parseSemver(tok.slice(1))
      if (!base) return false
      const upper = base[0] > 0 ? [base[0] + 1, 0, 0] : base[1] > 0 ? [0, base[1] + 1, 0] : [0, 0, base[2] + 1]
      return cmpSemver(parsed, base) >= 0 && cmpSemver(parsed, upper) < 0
    }
    const m = /^(>=|<=|>|<|=)?(\d+\.\d+\.\d+)$/.exec(tok)
    if (!m) return false
    const target = parseSemver(m[2])
    if (!target) return false
    const cmp = cmpSemver(parsed, target)
    if (m[1] === '>=') return cmp >= 0
    if (m[1] === '<=') return cmp <= 0
    if (m[1] === '>') return cmp > 0
    if (m[1] === '<') return cmp < 0
    return cmp === 0
  })
}

async function attachTestV2Facade(ctx) {
  const sessionV1 = ctx.get('conductableSessionV1')
  const organizationV1 = ctx.get('conductableOrganizationV1')
  const sessionV2 = {
    apiMajor: 2,
    apiVersion: API_V2_VERSION,
    register(kind, spec) {
      if (kind !== 'provider') {
        const err = { code: 'UNSUPPORTED', message: `Unsupported v2 session registration kind: ${kind}`, retryable: false }
        throw err
      }
      if (!satisfiesV2Range(API_V2_VERSION, spec.apiRange)) {
        const err = {
          code: 'UNSUPPORTED',
          message: `V2 provider '${spec.id}' apiRange '${spec.apiRange}' is incompatible with session API ${API_V2_VERSION}`,
          retryable: false,
        }
        throw err
      }
      return sessionV1.register('provider', { ...spec, apiRange: '^1.0.0' })
    },
    openClient(client) {
      return {
        apiMajor: 2,
        listSessions: () => client.session.query('list', {}),
        getSession: sessionId => client.session.query('get', { sessionId }),
        createSession: input => client.session.command('create', input),
      }
    },
  }
  const organizationV2 = {
    apiMajor: 2,
    apiVersion: API_V2_VERSION,
    register(kind, policy) {
      if (kind !== 'policy') {
        const err = { code: 'UNSUPPORTED', message: `Unsupported v2 organization registration kind: ${kind}`, retryable: false }
        throw err
      }
      if (!satisfiesV2Range(API_V2_VERSION, policy.apiRange)) {
        const err = {
          code: 'UNSUPPORTED',
          message: `V2 policy '${policy.id}' apiRange '${policy.apiRange}' is incompatible with organization API ${API_V2_VERSION}`,
          retryable: false,
        }
        throw err
      }
      return organizationV1.register('policy', {
        id: policy.id,
        name: policy.name,
        evaluate: policy.evaluate,
      })
    },
    openClient(client) {
      return {
        apiMajor: 2,
        listParticipants: () => client.organization.query('participants', {}),
        explainAuthority: input => client.organization.query('explainAuthority', input),
      }
    },
  }
  const fork = ctx.plugin({
    name: 'conductable-e07-v2-facade',
    apply(c) {
      c.provide('conductableSessionV2', sessionV2)
      c.provide('conductableOrganizationV2', organizationV2)
    },
  })
  await fork.await()
  return {
    dispose: () => fork.dispose(),
  }
}

function captureUnsupportedCodeAndMessage(fn) {
  try {
    fn()
    return { threw: false, code: null, message: '' }
  } catch (err) {
    return {
      threw: true,
      code: err && typeof err === 'object' ? err.code ?? null : null,
      message: err && typeof err === 'object' ? String(err.message ?? '') : String(err),
    }
  }
}

async function activateFrozenRcPlugin(ctx, profileDir) {
  const rcModPath = join(profileDir, 'node_modules', '@conductable', 'e07-frozen-rc-consumer', 'lib', 'index.js')
  const rcMod = await import(pathToFileURL(rcModPath).href)
  const fork = ctx.plugin({ name: rcMod.name, apply: rcMod.apply })
  await fork.await()
  await fork.dispose()
}

/** Boot 1: seed template + user edit, activate packed RC consumer, verify v1+v2 coexistence & range refusals. */
export async function runE07Boot1(ctx, mods, tracePath, statePath) {
  const profileDir = process.env.CONDUCTABLE_E07_RC_PROFILE_DIR
  const exampleProviderUrl = process.env.CONDUCTABLE_MOD_EXAMPLE_PROVIDER
  if (!profileDir || !exampleProviderUrl) {
    throw new Error('CONDUCTABLE_E07_RC_PROFILE_DIR and CONDUCTABLE_MOD_EXAMPLE_PROVIDER are required')
  }

  const turnTriggers = new Map()
  const { access, sessionReg, owner } = await mountConductableStack(ctx, mods, turnTriggers)

  // Activate the packed unmodified @conductable/e07-frozen-rc-consumer plugin inside the real DSH host.
  await activateFrozenRcPlugin(ctx, profileDir)

  // Seed team template + pre-upgrade user edit + bind worker_a.
  const preview = unwrapOk(
    await owner.organization.query('previewTemplate', { templateId: TEAM_TEMPLATE_ID }),
    'preview team',
  )
  const applied = unwrapOk(
    await owner.organization.command('applyTemplate', {
      requestId: 'e07-host-apply-team',
      templateId: TEAM_TEMPLATE_ID,
      expectedRevision: preview.baseOrganizationRevision,
      planDigest: preview.planDigest,
    }),
    'apply team',
  )
  const workerAId = preview.resolvedParticipants['worker_a']
  const participants = unwrapOk(await owner.organization.query('participants', {}), 'participants')
  const workerARec = participants.items.find(p => p.id === workerAId)
  const preUpgradeName = 'Worker A (Pre-Upgrade Real Host)'
  unwrapOk(
    await owner.organization.command('commit', {
      requestId: 'e07-host-pre-upgrade-edit',
      expectedRevision: applied.organizationRevision,
      changes: [{ kind: 'updateParticipant', id: workerAId, name: preUpgradeName, expectedRevision: workerARec.rev }],
    }),
    'pre-upgrade user edit',
  )
  unwrapOk(
    await owner.organization.command('bindEndpoint', {
      requestId: 'e07-host-bind-worker-a',
      participantId: workerAId,
      endpointRef: 'dsh:e07-host-worker-a',
      primary: true,
    }),
    'bind worker_a',
  )
  const workerClient = unwrapOk(
    await access.authenticate({
      kind: 'hostCall',
      ingressId: mods.agentTools.AGENT_TOOLS_DSH_INGRESS_ID,
      context: { agent: 'e07-host-worker-a' },
    }),
    'auth worker_a',
  )

  // Attach and publish test-v2 facade under the two L6 service keys on the real DSH Cordis context,
  // then resolve both services from `ctx` and verify service + client majors === 2.
  const exampleProvMod = await import(exampleProviderUrl)
  const v2Handle = await attachTestV2Facade(ctx)
  const sessionV2 = ctx.get('conductableSessionV2')
  const organizationV2 = ctx.get('conductableOrganizationV2')
  const v1ProvId = 'example:e07-host-v1'
  const v2ProvId = 'example:e07-host-v2'
  const v1Prov = new exampleProvMod.ExampleRuntimeProvider({ id: v1ProvId })
  const v2Prov = new exampleProvMod.ExampleRuntimeProvider({ id: v2ProvId })

  const disposeV1Prov = sessionReg.register(
    'provider',
    exampleProvMod.buildExampleProviderRegistration(v1Prov, { id: v1ProvId, apiRange: '^1.0.0' }),
  )
  const disposeV2Prov = sessionV2.register(
    'provider',
    exampleProvMod.buildExampleProviderRegistration(v2Prov, { id: v2ProvId, apiRange: '^2.0.0' }),
  )
  const disposeV2Policy = organizationV2.register('policy', {
    id: 'e07-host-v2-policy',
    name: 'E07 Host V2 Policy',
    apiRange: '^2.0.0',
    evaluate(input) {
      if (input.scopeId === 'delivery') return { effect: 'deny', reason: 'denied by v2 host policy' }
      return undefined
    },
  })

  const sessionV2Client = sessionV2.openClient(owner)
  const workerOrgV2 = organizationV2.openClient(workerClient)

  // Coexistence: create sessions on v1 and v2 and read back across facades.
  const v1Created = unwrapOk(
    await owner.session.command('create', {
      requestId: 'e07-host-v1-create',
      providerInstanceId: v1ProvId,
      title: 'E07 Host V1 Session',
    }),
    'v1 create',
  )
  const v2Created = unwrapOk(
    await sessionV2Client.createSession({
      requestId: 'e07-host-v2-create',
      providerInstanceId: v2ProvId,
      title: 'E07 Host V2 Session',
    }),
    'v2 create',
  )
  const v1List = unwrapOk(await owner.session.query('list', {}), 'v1 list')
  const v2List = unwrapOk(await sessionV2Client.listSessions(), 'v2 list')
  const v1ViaV2 = unwrapOk(await sessionV2Client.getSession(v1Created.sessionId), 'v1 via v2')
  const v2ViaV1 = unwrapOk(await owner.session.query('get', { sessionId: v2Created.sessionId }), 'v2 via v1')

  const deniedByV2 = unwrapOk(
    await workerOrgV2.explainAuthority({ action: 'messaging.send', scopeId: 'delivery' }),
    'explain denied by v2',
  )

  // Incompatible API-range refusals + zero partial registration verification.
  const badOldProv = new exampleProvMod.ExampleRuntimeProvider({ id: 'example:e07-host-bad-old' })
  const badNewProv = new exampleProvMod.ExampleRuntimeProvider({ id: 'example:e07-host-bad-new' })
  const refuseV2Old = captureUnsupportedCodeAndMessage(() =>
    sessionV2.register(
      'provider',
      exampleProvMod.buildExampleProviderRegistration(badOldProv, { id: 'example:e07-host-bad-old', apiRange: '^1.0.0' }),
    ),
  )
  const refuseV2New = captureUnsupportedCodeAndMessage(() =>
    sessionV2.register(
      'provider',
      exampleProvMod.buildExampleProviderRegistration(badNewProv, { id: 'example:e07-host-bad-new', apiRange: '^3.0.0' }),
    ),
  )
  const refuseV1New = captureUnsupportedCodeAndMessage(() =>
    sessionReg.register(
      'provider',
      exampleProvMod.buildExampleProviderRegistration(badNewProv, { id: 'example:e07-host-bad-v1', apiRange: '^2.0.0' }),
    ),
  )
  const refusePolicyOld = captureUnsupportedCodeAndMessage(() =>
    organizationV2.register('policy', {
      id: 'e07-host-bad-pol-old',
      name: 'Bad Old',
      apiRange: '^1.0.0',
      evaluate: () => undefined,
    }),
  )
  const refusePolicyNew = captureUnsupportedCodeAndMessage(() =>
    organizationV2.register('policy', {
      id: 'e07-host-bad-pol-new',
      name: 'Bad New',
      apiRange: '^3.0.0',
      evaluate: () => undefined,
    }),
  )

  // Prove zero partial registration: re-register every refused ID with a compatible range and dispose.
  sessionV2.register(
    'provider',
    exampleProvMod.buildExampleProviderRegistration(badOldProv, { id: 'example:e07-host-bad-old', apiRange: '^2.0.0' }),
  )()
  sessionV2.register(
    'provider',
    exampleProvMod.buildExampleProviderRegistration(badNewProv, { id: 'example:e07-host-bad-new', apiRange: '^2.0.0' }),
  )()
  sessionReg.register(
    'provider',
    exampleProvMod.buildExampleProviderRegistration(badNewProv, { id: 'example:e07-host-bad-v1', apiRange: '^1.0.0' }),
  )()
  organizationV2.register('policy', {
    id: 'e07-host-bad-pol-old',
    name: 'Clean Old',
    apiRange: '^2.0.0',
    evaluate: () => undefined,
  })()
  organizationV2.register('policy', {
    id: 'e07-host-bad-pol-new',
    name: 'Clean New',
    apiRange: '^2.0.0',
    evaluate: () => undefined,
  })()
  badOldProv.dispose()
  badNewProv.dispose()

  // Live v1 & v2 providers still work cleanly after refusals.
  const postRefusalV1 = unwrapOk(
    await owner.session.command('create', {
      requestId: 'e07-host-post-refusal-v1',
      providerInstanceId: v1ProvId,
      title: 'Post-Refusal Host V1',
    }),
    'post refusal v1',
  )
  const postRefusalV2 = unwrapOk(
    await sessionV2Client.createSession({
      requestId: 'e07-host-post-refusal-v2',
      providerInstanceId: v2ProvId,
      title: 'Post-Refusal Host V2',
    }),
    'post refusal v2',
  )
  const postRefusalV1Read = unwrapOk(await owner.session.query('get', { sessionId: postRefusalV1.sessionId }), 'read post v1')
  const postRefusalV2Read = unwrapOk(await sessionV2Client.getSession(postRefusalV2.sessionId), 'read post v2')

  disposeV2Policy()
  const allowedAfterPolicyDispose = unwrapOk(
    await workerOrgV2.explainAuthority({ action: 'messaging.send', scopeId: 'delivery' }),
    'explain allowed after dispose',
  )
  disposeV2Prov()
  disposeV1Prov()
  v2Prov.dispose()
  v1Prov.dispose()
  await v2Handle.dispose()

  writeJson(statePath, { workerAId, preUpgradeName })
  emit(tracePath, 'e07/boot1', {
    sessionV2ServiceMajor: sessionV2.apiMajor,
    orgV2ServiceMajor: organizationV2.apiMajor,
    sessionV2ClientMajor: sessionV2Client.apiMajor,
    orgV2ClientMajor: workerOrgV2.apiMajor,
    v1SessionId: v1Created.sessionId,
    v2SessionId: v2Created.sessionId,
    distinctSessionIds: v1Created.sessionId !== v2Created.sessionId,
    v1ListHasBoth:
      v1List.items.some(s => s.ref.id === v1Created.sessionId) &&
      v1List.items.some(s => s.ref.id === v2Created.sessionId),
    v2ListHasBoth:
      v2List.items.some(s => s.ref.id === v1Created.sessionId) &&
      v2List.items.some(s => s.ref.id === v2Created.sessionId),
    v1ViaV2Title: v1ViaV2.title,
    v2ViaV1Title: v2ViaV1.title,
    deniedByV2Allowed: deniedByV2.allowed,
    allowedAfterPolicyDispose: allowedAfterPolicyDispose.allowed,
    refusals: { refuseV2Old, refuseV2New, refuseV1New, refusePolicyOld, refusePolicyNew },
    postRefusalV1Title: postRefusalV1Read.title,
    postRefusalV2Title: postRefusalV2Read.title,
  })
  emit(tracePath, 'probe/done', { scenario: 'e07-boot1' })
}

/** Boot 2: verify persisted state after restart, re-activate packed RC consumer, apply post-upgrade edit. */
export async function runE07Boot2(ctx, mods, tracePath, statePath) {
  const saved = readJson(statePath)
  const profileDir = process.env.CONDUCTABLE_E07_RC_PROFILE_DIR
  if (!profileDir) throw new Error('CONDUCTABLE_E07_RC_PROFILE_DIR is required')

  const turnTriggers = new Map()
  const { owner } = await mountConductableStack(ctx, mods, turnTriggers)
  await activateFrozenRcPlugin(ctx, profileDir)

  const templates = unwrapOk(await owner.organization.query('listTemplates', {}), 'boot2 templates')
  const participants = unwrapOk(await owner.organization.query('participants', {}), 'boot2 participants')
  const workerRec = participants.items.find(p => p.id === saved.workerAId)

  const postUpgradeName = 'Worker A (Post-Upgrade Real Host)'
  unwrapOk(
    await owner.organization.command('commit', {
      requestId: 'e07-host-post-upgrade-edit',
      changes: [{ kind: 'updateParticipant', id: saved.workerAId, name: postUpgradeName, expectedRevision: workerRec.rev }],
    }),
    'post-upgrade edit',
  )
  const afterEdit = unwrapOk(await owner.organization.query('participants', {}), 'boot2 after edit')

  emit(tracePath, 'e07/boot2', {
    templatePersisted: templates.applied.some(a => a.templateId === TEAM_TEMPLATE_ID),
    workerNameOnBoot2: workerRec?.name,
    workerNameAfterPostUpgradeEdit: afterEdit.items.find(p => p.id === saved.workerAId)?.name,
  })
  emit(tracePath, 'probe/done', { scenario: 'e07-boot2' })
}

/** Boot 3: verify rollback restored pre-upgrade template history, worker name, and baseline API RC activation. */
export async function runE07Boot3(ctx, mods, tracePath, statePath) {
  const saved = readJson(statePath)
  const profileDir = process.env.CONDUCTABLE_E07_RC_PROFILE_DIR
  if (!profileDir) throw new Error('CONDUCTABLE_E07_RC_PROFILE_DIR is required')

  const turnTriggers = new Map()
  const { owner } = await mountConductableStack(ctx, mods, turnTriggers)
  await activateFrozenRcPlugin(ctx, profileDir)

  const templates = unwrapOk(await owner.organization.query('listTemplates', {}), 'boot3 templates')
  const participants = unwrapOk(await owner.organization.query('participants', {}), 'boot3 participants')

  emit(tracePath, 'e07/boot3', {
    templatePersistedAfterRollback: templates.applied.some(a => a.templateId === TEAM_TEMPLATE_ID),
    workerNameAfterRollback: participants.items.find(p => p.id === saved.workerAId)?.name,
  })
  emit(tracePath, 'probe/done', { scenario: 'e07-boot3' })
}
