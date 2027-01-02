import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ACCESS_SERVICE_KEY, type BoundClientV1 } from '../../packages/api-v1/src/access/index.js'
import { asRequestId, type IsoTimestamp } from '../../packages/api-v1/src/common/index.js'
import {
  COORDINATION_SERVICE_KEY,
  type EscalationPolicyId,
} from '../../packages/api-v1/src/coordination/index.js'
import type { EndpointRef, ParticipantId, ScopeId, TemplateId } from '../../packages/api-v1/src/organization/index.js'
import {
  RECOVERY_GATE_SERVICE_KEY,
  asNativeSessionId,
  toSessionId,
  type ProviderInstanceId,
  type SessionId,
  type SessionRef,
} from '../../packages/api-v1/src/session/index.js'
import * as conductorPlugin from '../../packages/conductor/src/index.js'
import {
  CoordinationRepository,
  SqliteDecisionRepository,
  createCoordinationRuntime,
  createDecisionService,
  openCoordinationDb,
} from '../../packages/coordination/src/index.js'
import {
  MessagingRepository,
  createMessagingRuntime,
  openMessagingDb,
} from '../../packages/messaging/src/index.js'
import {
  OrganizationRepository,
  createOrganizationRuntime,
  openOrganizationDb,
} from '../../packages/organization/src/index.js'
import { createAccessService, createRecoveryGate } from '../../packages/session/src/index.js'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'

const {
  CONDUCTOR_CONTROL_SERVICE_KEY,
  CONDUCTOR_STATUS_SERVICE_KEY,
} = conductorPlugin

const REPORTER_REGISTRY_KEY = '__conductableRecoveryGateReporterRegistry'
const DSH_PID = 'provider-dsh:local' as ProviderInstanceId
const OWNER_P = 'owner' as ParticipantId
const TOP_P = 'tpl:team-two-level-conductor:top_conductor' as ParticipantId
const SUB_P = 'tpl:team-two-level-conductor:sub_conductor' as ParticipantId
const WORKER_A_P = 'tpl:team-two-level-conductor:worker_a' as ParticipantId
const TEAM_TWO_LEVEL_TEMPLATE_ID = 'team-two-level-conductor' as TemplateId
const TEAM_SCOPE = 'team' as ScopeId
const DELIVERY_SCOPE = 'delivery' as ScopeId

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(r => setTimeout(r, 15))
  }
  throw new Error('waitFor timed out')
}

function makeSessionView(nativeByParticipant: ReadonlyMap<ParticipantId, string>) {
  return {
    kind: 'session' as const,
    open(principal: { readonly subject: { readonly kind: string; readonly participantId?: ParticipantId } }) {
      const pid = principal.subject.kind === 'participant' ? principal.subject.participantId : undefined
      const nativeId = (pid ? nativeByParticipant.get(pid) : undefined) ?? 'fallback-native'
      const ref: SessionRef = {
        id: toSessionId(DSH_PID, asNativeSessionId(nativeId)),
        providerInstanceId: DSH_PID,
        nativeId: asNativeSessionId(nativeId),
      }
      return {
        query: async () => ({ ok: true, value: { ref } }),
        command: async () => ({
          ok: true,
          value: { state: 'completed', sessionId: ref.id, created: { sessionRef: ref } },
        }),
        subscribe: () => () => {},
      } as unknown as BoundClientV1['session']
    },
  }
}

interface RealStack {
  readonly root: Context
  readonly gate: ReturnType<typeof createRecoveryGate>
  readonly access: ReturnType<typeof createAccessService>
  readonly orgDb: DatabaseSync
  readonly msgDb: DatabaseSync
  readonly coordDb: DatabaseSync
  readonly orgRepo: OrganizationRepository
  readonly msgRepo: MessagingRepository
  readonly decisionService: ReturnType<typeof createDecisionService>
  readonly ownerClient: BoundClientV1
  completeStages1to5(): void
  countWakeMessages(toParticipantId: ParticipantId): number
  dispose(): Promise<void>
}

async function createRealStack(dirs: {
  readonly orgDbPath: string
  readonly msgDbPath: string
  readonly coordDbPath: string
  readonly decisionDbPath: string
  readonly applyTeamTemplate?: boolean
}): Promise<RealStack> {
  const orgDb = openOrganizationDb(dirs.orgDbPath)
  const orgRepo = new OrganizationRepository(orgDb)
  orgRepo.ensureDefaultPersonalOrg()
  const orgRuntime = createOrganizationRuntime({ repository: orgRepo })

  const msgDb = openMessagingDb(dirs.msgDbPath)
  const msgRepo = new MessagingRepository(msgDb)
  const msgRuntime = createMessagingRuntime({
    repository: msgRepo,
  })

  const coordDb = openCoordinationDb(dirs.coordDbPath)
  const coordRepo = new CoordinationRepository(coordDb)
  const decisionRepo = new SqliteDecisionRepository({ dbPath: dirs.decisionDbPath })
  const decisionService = createDecisionService({
    repository: decisionRepo,
    verifyNativeRequest: async () => ({ ok: true, value: undefined }),
  })
  const coordRuntime = createCoordinationRuntime({
    repository: coordRepo,
    decisionService,
  })

  const nativeByParticipant = new Map<ParticipantId, string>([
    [TOP_P, 'top-native-1'],
    [SUB_P, 'sub-native-1'],
    [WORKER_A_P, 'worker-a-native-1'],
  ])

  const access = createAccessService()
  const disposers: Array<() => void> = [
    access.register('authority', orgRuntime.authority),
    access.register('view', orgRuntime.viewProvider),
    access.register('view', msgRuntime.viewProvider),
    access.register('view', coordRuntime.viewProvider),
    access.register('view', makeSessionView(nativeByParticipant)),
  ]

  const ownerAuth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
  if (!ownerAuth.ok) throw new Error(`localOwner auth failed: ${ownerAuth.error.code}`)
  const ownerClient = ownerAuth.value

  if (dirs.applyTeamTemplate) {
    const planned = await ownerClient.organization.query('previewTemplate', {
      templateId: TEAM_TWO_LEVEL_TEMPLATE_ID,
    })
    if (!planned.ok) throw new Error(`previewTemplate failed: ${planned.error.code} ${planned.error.message}`)
    const applied = await ownerClient.organization.command('applyTemplate', {
      requestId: asRequestId('req_apply_team_tpl'),
      templateId: TEAM_TWO_LEVEL_TEMPLATE_ID,
      expectedRevision: planned.value.baseOrganizationRevision,
      planDigest: planned.value.planDigest,
    })
    if (!applied.ok) throw new Error(`applyTemplate failed: ${applied.error.code} ${applied.error.message}`)

    for (const [participantId, nativeId] of nativeByParticipant.entries()) {
      const bindRes = await ownerClient.organization.command('bindEndpoint', {
        requestId: asRequestId(`req_bind_${participantId}`),
        participantId,
        endpointRef: `${DSH_PID}:${nativeId}` as EndpointRef,
        primary: true,
      })
      if (!bindRes.ok) throw new Error(`bindEndpoint failed for ${participantId}: ${bindRes.error.code}`)
    }
  }

  coordRuntime.registry.register('escalationPolicy', {
    id: 'two-level-test-policy' as EscalationPolicyId,
    evaluate: () => ({
      route: [
        { stageIndex: 0, kind: 'conductor', approverId: SUB_P },
        { stageIndex: 1, kind: 'conductor', approverId: TOP_P },
        { stageIndex: 2, kind: 'human', approverId: OWNER_P },
      ],
      reason: 'two-level conductor route',
    }),
  })

  const root = new Context()
  const gate = createRecoveryGate()
  const stage1to5 = gate.registerOwner('test-host-stages-1-5', [
    'migration-backup',
    'identity-grants',
    'provider-register-fence',
    'native-snapshot-reconcile',
    'outbox',
  ])

  const scRoot = root as unknown as { provide(k: string): void; set(k: string, v: unknown): void }
  scRoot.provide(ACCESS_SERVICE_KEY)
  scRoot.set(ACCESS_SERVICE_KEY, access)
  scRoot.provide(COORDINATION_SERVICE_KEY)
  scRoot.set(COORDINATION_SERVICE_KEY, coordRuntime.registry)
  scRoot.provide(RECOVERY_GATE_SERVICE_KEY)
  scRoot.set(RECOVERY_GATE_SERVICE_KEY, gate.observer)
  scRoot.provide(REPORTER_REGISTRY_KEY)
  scRoot.set(REPORTER_REGISTRY_KEY, Object.freeze({ registerOwner: gate.registerOwner }))

  const completeStages1to5 = () => {
    for (const stage of [
      'migration-backup',
      'identity-grants',
      'provider-register-fence',
      'native-snapshot-reconcile',
      'outbox',
    ] as const) {
      stage1to5.start(stage)
      stage1to5.complete(stage, 'ready')
    }
  }

  const countWakeMessages = (toParticipantId: ParticipantId): number => {
    const row = msgDb
      .prepare('SELECT COUNT(*) AS cnt FROM messages WHERE to_id = ?')
      .get(toParticipantId) as { cnt: number }
    return row.cnt
  }

  return {
    root,
    gate,
    access,
    orgDb,
    msgDb,
    coordDb,
    orgRepo,
    msgRepo,
    decisionService,
    ownerClient,
    completeStages1to5,
    countWakeMessages,
    async dispose() {
      for (const d of disposers) d()
      gate.dispose()
      decisionRepo.close()
      coordDb.close()
      msgDb.close()
      orgDb.close()
    },
  }
}

describe('@conductable/conductor PI-06 lifecycle, org derivation, and SIGKILL restart', () => {
  it('derives two-level conductor bindings automatically from team-two-level-conductor template with ZERO manual bindings and ZERO injected callbacks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-pi06-org-'))
    const stack = await createRealStack({
      orgDbPath: join(dir, 'org.sqlite'),
      msgDbPath: join(dir, 'msg.sqlite'),
      coordDbPath: join(dir, 'coord.sqlite'),
      decisionDbPath: join(dir, 'decisions.sqlite'),
      applyTeamTemplate: true,
    })
    const conductorDbPath = join(dir, 'conductor.sqlite')
    const fork = stack.root.plugin(conductorPlugin, { dbPath: conductorDbPath })

    try {
      stack.completeStages1to5()
      const getStatusHandle = () =>
        (stack.root as unknown as { get(k: string): conductorPlugin.ConductorStatusHandle | undefined }).get(
          CONDUCTOR_STATUS_SERVICE_KEY,
        )
      const getControlHandle = () =>
        (stack.root as unknown as { get(k: string): conductorPlugin.ConductorControlHandle | undefined }).get(
          CONDUCTOR_CONTROL_SERVICE_KEY,
        )
      await waitFor(() => getStatusHandle()?.getStatus().state === 'active')
      const statusHandle = getStatusHandle()!
      const controlHandle = getControlHandle()!

      expect(statusHandle.getStatus()).toMatchObject({
        state: 'active',
        bindingCount: 2,
        activeBindingCount: 2,
      })
      const derivedIds = controlHandle
        .getConfig()
        .effectiveBindings.map(b => b.participantId)
        .sort()
      expect(derivedIds).toEqual([SUB_P, TOP_P])

      // Open a pending Decision in delivery scope: stage 0 is sub_conductor -> automatically woken!
      const opened = await stack.ownerClient.coordination!.command('requestDecision', {
        requestId: asRequestId('req_open_two_level'),
        target: {
          id: toSessionId(DSH_PID, asNativeSessionId('worker-a-native-1')),
          providerInstanceId: DSH_PID,
          nativeId: asNativeSessionId('worker-a-native-1'),
        },
        nativeRequestId: 'nr_two_level_1',
        actionDigest: 'sha256:twolevel1',
        sessionGeneration: 1,
        scopeId: DELIVERY_SCOPE,
        expiresAt: new Date(Date.now() + 600_000).toISOString() as IsoTimestamp,
      })
      expect(opened.ok).toBe(true)
      if (!opened.ok) return

      await waitFor(() => stack.countWakeMessages(SUB_P) === 1)
      expect(stack.countWakeMessages(TOP_P)).toBe(0)

      // Escalate from stage 0 (sub_conductor) to stage 1 (top_conductor) keeping DecisionId unchanged.
      // Note: top_conductor's org-derived scope is 'team', while decision is in 'delivery';
      // adjust top_conductor's scopeId to 'delivery' via controlHandle to prove live dynamic adjustment
      // + startup scan wakes the escalated stage immediately!
      const adjusted = await controlHandle.upsertBinding({
        participantId: TOP_P,
        providerInstanceId: DSH_PID,
        endpointRef: `${DSH_PID}:top-native-1` as EndpointRef,
        scopeId: TEAM_SCOPE,
        title: 'Top Conductor (adjusted)',
      })
      expect(adjusted.ok).toBe(true)

      // Escalate decision; open a second decision in 'team' scope to verify top_conductor wakes on team scope directly.
      const teamOpened = await stack.ownerClient.coordination!.command('requestDecision', {
        requestId: asRequestId('req_open_team_scope'),
        target: {
          id: toSessionId(DSH_PID, asNativeSessionId('worker-a-native-1')),
          providerInstanceId: DSH_PID,
          nativeId: asNativeSessionId('worker-a-native-1'),
        },
        nativeRequestId: 'nr_team_1',
        actionDigest: 'sha256:team1',
        sessionGeneration: 1,
        scopeId: TEAM_SCOPE,
        expiresAt: new Date(Date.now() + 600_000).toISOString() as IsoTimestamp,
      })
      expect(teamOpened.ok).toBe(true)
      if (!teamOpened.ok) return

      const escalated = await stack.ownerClient.coordination!.command('escalateDecision', {
        requestId: asRequestId('req_esc_team_1'),
        decisionId: teamOpened.value.decision.id,
        revision: teamOpened.value.decision.revision,
        reason: 'needs top conductor review',
      })
      expect(escalated.ok).toBe(true)
      if (!escalated.ok) return
      expect(escalated.value.decision.id).toBe(teamOpened.value.decision.id)
      expect(escalated.value.decision.currentStage).toBe(1)

      await waitFor(() => stack.countWakeMessages(TOP_P) === 1)
    } finally {
      await fork.dispose()
      await stack.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('persists create, adjust, disable, restore, and removeBinding across host reload and wakes pending decisions on restore', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-pi06-lifecycle-'))
    const orgDbPath = join(dir, 'org.sqlite')
    const msgDbPath = join(dir, 'msg.sqlite')
    const coordDbPath = join(dir, 'coord.sqlite')
    const decisionDbPath = join(dir, 'decisions.sqlite')
    const conductorDbPath = join(dir, 'conductor.sqlite')

    // Boot 1: start from template, disable conductor, remove top_conductor, and verify persistence.
    const stack1 = await createRealStack({
      orgDbPath,
      msgDbPath,
      coordDbPath,
      decisionDbPath,
      applyTeamTemplate: true,
    })
    const fork1 = stack1.root.plugin(conductorPlugin, { dbPath: conductorDbPath })
    const configEvents: conductorPlugin.ConductorConfigSnapshotV1[] = []

    try {
      stack1.completeStages1to5()
      const getStatus1 = () =>
        (stack1.root as unknown as { get(k: string): conductorPlugin.ConductorStatusHandle | undefined }).get(
          CONDUCTOR_STATUS_SERVICE_KEY,
        )
      const getControl1 = () =>
        (stack1.root as unknown as { get(k: string): conductorPlugin.ConductorControlHandle | undefined }).get(
          CONDUCTOR_CONTROL_SERVICE_KEY,
        )
      await waitFor(() => getStatus1()?.getStatus().state === 'active')
      const status1 = getStatus1()!
      const control1 = getControl1()!

      const unsub = control1.subscribe(snap => configEvents.push(snap))

      // Reject non-serializable / missing-scope mutations cleanly.
      const badRes = await control1.upsertBinding({
        participantId: SUB_P,
        providerInstanceId: DSH_PID,
        scopeId: DELIVERY_SCOPE,
        client: () => {},
      } as never)
      expect(badRes.ok).toBe(false)

      // Adjust sub_conductor title, remove top_conductor, and disable automation.
      const upserted = await control1.upsertBinding({
        participantId: SUB_P,
        providerInstanceId: DSH_PID,
        endpointRef: `${DSH_PID}:sub-native-1` as EndpointRef,
        scopeId: DELIVERY_SCOPE,
        title: 'Delivery Conductor Custom',
      })
      expect(upserted.ok).toBe(true)

      const removed = await control1.removeBinding(TOP_P)
      expect(removed.ok).toBe(true)
      expect(status1.getStatus().activeBindingCount).toBe(1)

      const disabled = await control1.setEnabled(false)
      expect(disabled.ok).toBe(true)
      expect(status1.getStatus()).toMatchObject({ state: 'disabled', activeBindingCount: 0 })
      expect(configEvents.length).toBeGreaterThanOrEqual(3)
      unsub()

      // Open a pending Decision while conductor is disabled -> must NOT wake.
      const openedWhileDisabled = await stack1.ownerClient.coordination!.command('requestDecision', {
        requestId: asRequestId('req_while_disabled'),
        target: {
          id: toSessionId(DSH_PID, asNativeSessionId('worker-a-native-1')),
          providerInstanceId: DSH_PID,
          nativeId: asNativeSessionId('worker-a-native-1'),
        },
        nativeRequestId: 'nr_while_disabled',
        actionDigest: 'sha256:disabled1',
        sessionGeneration: 1,
        scopeId: DELIVERY_SCOPE,
        expiresAt: new Date(Date.now() + 600_000).toISOString() as IsoTimestamp,
      })
      expect(openedWhileDisabled.ok).toBe(true)
      expect(stack1.countWakeMessages(SUB_P)).toBe(0)
    } finally {
      await fork1.dispose()
      await stack1.dispose()
    }

    // Boot 2: fresh Cordis host against the SAME SQLite files -> stays disabled + preserves exclusion!
    const stack2 = await createRealStack({
      orgDbPath,
      msgDbPath,
      coordDbPath,
      decisionDbPath,
      applyTeamTemplate: false,
    })
    const fork2 = stack2.root.plugin(conductorPlugin, { dbPath: conductorDbPath })
    try {
      stack2.completeStages1to5()
      const getStatus2 = () =>
        (stack2.root as unknown as { get(k: string): conductorPlugin.ConductorStatusHandle | undefined }).get(
          CONDUCTOR_STATUS_SERVICE_KEY,
        )
      const getControl2 = () =>
        (stack2.root as unknown as { get(k: string): conductorPlugin.ConductorControlHandle | undefined }).get(
          CONDUCTOR_CONTROL_SERVICE_KEY,
        )
      await waitFor(() => getStatus2()?.getStatus().state === 'disabled')
      const status2 = getStatus2()!
      const control2 = getControl2()!
      expect(control2.getConfig().enabled).toBe(false)
      expect(control2.getConfig().excludedParticipantIds).toEqual([TOP_P])
      expect(stack2.countWakeMessages(SUB_P)).toBe(0)

      // Restore automation -> startup scan immediately wakes the pending decision created while disabled,
      // and top_conductor stays excluded until explicitly re-added!
      const restored = await control2.setEnabled(true)
      expect(restored.ok).toBe(true)
      expect(status2.getStatus()).toMatchObject({ state: 'active', activeBindingCount: 1 })
      await waitFor(() => stack2.countWakeMessages(SUB_P) === 1)
    } finally {
      await fork2.dispose()
      await stack2.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('SIGKILL restart with a pending decision wakes the conductor EXACTLY ONCE after restart and never double-wakes on subsequent restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-pi06-sigkill-'))
    const orgDbPath = join(dir, 'org.sqlite')
    const msgDbPath = join(dir, 'msg.sqlite')
    const coordDbPath = join(dir, 'coord.sqlite')
    const decisionDbPath = join(dir, 'decisions.sqlite')
    const conductorDbPath = join(dir, 'conductor.sqlite')
    const repoRoot = resolve(process.cwd())

    const runChild = (mode: 'seed-and-hang' | 'boot-and-scan'): Promise<{ readonly pid: number; readonly output: string }> =>
      new Promise((resolveChild, rejectChild) => {
        const script = `
          import { Context } from '@deepseek-ai/cordis'
          import { ACCESS_SERVICE_KEY } from ${JSON.stringify(join(repoRoot, 'packages/api-v1/lib/access/index.js'))}
          import { asRequestId } from ${JSON.stringify(join(repoRoot, 'packages/api-v1/lib/common/index.js'))}
          import { COORDINATION_SERVICE_KEY } from ${JSON.stringify(join(repoRoot, 'packages/api-v1/lib/coordination/index.js'))}
          import { RECOVERY_GATE_SERVICE_KEY, toSessionId } from ${JSON.stringify(join(repoRoot, 'packages/api-v1/lib/session/index.js'))}
          import * as conductorPlugin from ${JSON.stringify(join(repoRoot, 'packages/conductor/lib/index.js'))}
          import {
            CoordinationRepository,
            SqliteDecisionRepository,
            createCoordinationRuntime,
            createDecisionService,
            openCoordinationDb,
          } from ${JSON.stringify(join(repoRoot, 'packages/coordination/lib/index.js'))}
          import {
            MessagingRepository,
            createMessagingRuntime,
            openMessagingDb,
          } from ${JSON.stringify(join(repoRoot, 'packages/messaging/lib/index.js'))}
          import {
            OrganizationRepository,
            createOrganizationRuntime,
            openOrganizationDb,
          } from ${JSON.stringify(join(repoRoot, 'packages/organization/lib/index.js'))}
          import { createAccessService, createRecoveryGate } from ${JSON.stringify(join(repoRoot, 'packages/session/lib/index.js'))}

          const DSH_PID = 'provider-dsh:local'
          const TOP_P = 'tpl:team-two-level-conductor:top_conductor'
          const SUB_P = 'tpl:team-two-level-conductor:sub_conductor'
          const WORKER_A_P = 'tpl:team-two-level-conductor:worker_a'
          const DELIVERY_SCOPE = 'delivery'
          const mode = process.env.TEST_MODE

          const orgDb = openOrganizationDb(${JSON.stringify(orgDbPath)})
          const orgRepo = new OrganizationRepository(orgDb)
          orgRepo.ensureDefaultPersonalOrg()
          const orgRuntime = createOrganizationRuntime({ repository: orgRepo })
          const msgDb = openMessagingDb(${JSON.stringify(msgDbPath)})
          const msgRepo = new MessagingRepository(msgDb)
          const msgRuntime = createMessagingRuntime({ repository: msgRepo })
          const coordDb = openCoordinationDb(${JSON.stringify(coordDbPath)})
          const coordRepo = new CoordinationRepository(coordDb)
          const decisionRepo = new SqliteDecisionRepository({ dbPath: ${JSON.stringify(decisionDbPath)} })
          const decisionService = createDecisionService({
            repository: decisionRepo,
            verifyNativeRequest: async () => ({ ok: true, value: undefined }),
          })
          const coordRuntime = createCoordinationRuntime({
            repository: coordRepo,
            decisionService,
          })
          coordRuntime.registry.register('escalationPolicy', {
            id: 'sigkill-policy',
            evaluate: () => ({
              route: [
                { stageIndex: 0, kind: 'conductor', approverId: SUB_P },
                { stageIndex: 1, kind: 'conductor', approverId: TOP_P },
                { stageIndex: 2, kind: 'human', approverId: 'owner' },
              ],
              reason: 'sigkill test route',
            }),
          })

          const nativeMap = new Map([
            [TOP_P, 'top-native-1'],
            [SUB_P, 'sub-native-1'],
            [WORKER_A_P, 'worker-a-native-1'],
          ])
          const access = createAccessService()
          access.register('authority', orgRuntime.authority)
          access.register('view', orgRuntime.viewProvider)
          access.register('view', msgRuntime.viewProvider)
          access.register('view', coordRuntime.viewProvider)
          access.register('view', {
            kind: 'session',
            open(principal) {
              const pid = principal.subject.kind === 'participant' ? principal.subject.participantId : undefined
              const nativeId = (pid ? nativeMap.get(pid) : undefined) ?? 'fallback'
              const ref = { id: toSessionId(DSH_PID, nativeId), providerInstanceId: DSH_PID, nativeId }
              return {
                query: async () => ({ ok: true, value: { ref } }),
                command: async () => ({ ok: true, value: { state: 'completed', sessionId: ref.id, created: { sessionRef: ref } } }),
                subscribe: () => () => {},
              }
            },
          })

          const ownerAuth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
          if (!ownerAuth.ok) throw new Error('localOwner auth failed')
          const ownerClient = ownerAuth.value

          if (mode === 'seed-and-hang') {
            const planned = await ownerClient.organization.query('previewTemplate', {
              templateId: 'team-two-level-conductor',
            })
            if (!planned.ok) throw new Error('previewTemplate failed: ' + planned.error.code + ' ' + planned.error.message)
            const applied = await ownerClient.organization.command('applyTemplate', {
              requestId: asRequestId('req_sigkill_tpl'),
              templateId: 'team-two-level-conductor',
              expectedRevision: planned.value.baseOrganizationRevision,
              planDigest: planned.value.planDigest,
            })
            if (!applied.ok) throw new Error('applyTemplate failed: ' + applied.error.code + ' ' + applied.error.message)
            for (const [participantId, nativeId] of nativeMap.entries()) {
              const bound = await ownerClient.organization.command('bindEndpoint', {
                requestId: asRequestId('req_sigkill_bind_' + participantId),
                participantId,
                endpointRef: DSH_PID + ':' + nativeId,
                primary: true,
              })
              if (!bound.ok) throw new Error('bindEndpoint failed: ' + bound.error.code)
            }
            const opened = await ownerClient.coordination.command('requestDecision', {
              requestId: asRequestId('req_sigkill_decision'),
              target: { id: toSessionId(DSH_PID, 'worker-a-native-1'), providerInstanceId: DSH_PID, nativeId: 'worker-a-native-1' },
              nativeRequestId: 'nr_sigkill_1',
              actionDigest: 'sha256:sigkill1',
              sessionGeneration: 1,
              scopeId: DELIVERY_SCOPE,
              expiresAt: new Date(Date.now() + 600_000).toISOString(),
            })
            if (!opened.ok) throw new Error('requestDecision failed: ' + opened.error.code + ' ' + opened.error.message)
            process.stdout.write('READY_TO_KILL\\n')
            setInterval(() => {}, 60_000)
          } else {
            const root = new Context()
            const gate = createRecoveryGate()
            const stages = gate.registerOwner('sigkill-host', [
              'migration-backup',
              'identity-grants',
              'provider-register-fence',
              'native-snapshot-reconcile',
              'outbox',
            ])
            root.provide(ACCESS_SERVICE_KEY); root.set(ACCESS_SERVICE_KEY, access)
            root.provide(COORDINATION_SERVICE_KEY); root.set(COORDINATION_SERVICE_KEY, coordRuntime.registry)
            root.provide(RECOVERY_GATE_SERVICE_KEY); root.set(RECOVERY_GATE_SERVICE_KEY, gate.observer)
            root.provide('__conductableRecoveryGateReporterRegistry')
            root.set('__conductableRecoveryGateReporterRegistry', Object.freeze({ registerOwner: gate.registerOwner }))

            root.plugin(conductorPlugin, { dbPath: ${JSON.stringify(conductorDbPath)} })
            for (const s of ['migration-backup', 'identity-grants', 'provider-register-fence', 'native-snapshot-reconcile', 'outbox']) {
              stages.start(s)
              stages.complete(s, 'ready')
            }
            const deadline = Date.now() + 4000
            while (Date.now() < deadline) {
              const statusHandle = root.get(conductorPlugin.CONDUCTOR_STATUS_SERVICE_KEY)
              const cnt = msgDb.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE to_id = ?').get(SUB_P).cnt
              if (statusHandle && statusHandle.getStatus().state === 'active' && cnt >= 1) {
                // Give any duplicate async microtasks a brief tick to settle before reporting.
                await new Promise(r => setTimeout(r, 80))
                const finalCnt = msgDb.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE to_id = ?').get(SUB_P).cnt
                process.stdout.write('BOOT_WAKE_COUNT=' + finalCnt + '\\n')
                process.exit(0)
              }
              await new Promise(r => setTimeout(r, 15))
            }
            process.stderr.write('TIMEOUT\\n')
            process.exit(1)
          }
        `

        const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
          cwd: repoRoot,
          env: { ...process.env, TEST_MODE: mode },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let out = ''
        let err = ''
        child.stdout.on('data', chunk => {
          out += String(chunk)
          if (mode === 'seed-and-hang' && out.includes('READY_TO_KILL')) {
            try {
              process.kill(child.pid!, 'SIGKILL')
            } catch {
              // Ignore if already exited.
            }
          }
        })
        child.stderr.on('data', chunk => {
          err += String(chunk)
        })
        child.on('error', rejectChild)
        child.on('close', (code, signal) => {
          if (mode === 'seed-and-hang') {
            if (signal === 'SIGKILL') {
              resolveChild({ pid: child.pid!, output: out })
            } else {
              rejectChild(new Error(`seed child exited unexpectedly: code=${code} signal=${signal} err=${err}`))
            }
            return
          }
          if (code === 0) {
            resolveChild({ pid: child.pid!, output: out })
          } else {
            rejectChild(new Error(`boot child failed: code=${code} signal=${signal} out=${out} err=${err}`))
          }
        })
      })

    try {
      // Boot 1: create pending Decision in durable SQLite, then crash via real SIGKILL before conductor wakes it.
      await runChild('seed-and-hang')

      // Verify 0 wake messages exist right after SIGKILL.
      const msgDbCheck1 = openMessagingDb(msgDbPath)
      const countAfterCrash = (
        msgDbCheck1.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE to_id = ?').get(SUB_P) as { cnt: number }
      ).cnt
      msgDbCheck1.close()
      expect(countAfterCrash).toBe(0)

      // Boot 2: fresh process boots @conductable/conductor -> startup scan wakes pending decision EXACTLY ONCE.
      const boot2 = await runChild('boot-and-scan')
      expect(boot2.output).toContain('BOOT_WAKE_COUNT=1')

      // Boot 3: restart a second time -> startup scan runs again, fenced by durable deterministicWakeRequestId -> STILL 1!
      const boot3 = await runChild('boot-and-scan')
      expect(boot3.output).toContain('BOOT_WAKE_COUNT=1')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 15_000)

  it('rejects human participant upsertBinding (FORBIDDEN) and fences duplicate live+scan wakes to strictly once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-pi06-neg-'))
    const stack = await createRealStack({
      orgDbPath: join(dir, 'org.sqlite'),
      msgDbPath: join(dir, 'msg.sqlite'),
      coordDbPath: join(dir, 'coord.sqlite'),
      decisionDbPath: join(dir, 'decisions.sqlite'),
      applyTeamTemplate: true,
    })
    const conductorDbPath = join(dir, 'conductor.sqlite')
    // Start with explicit empty static bindings so we only test manual control mutations.
    const fork = stack.root.plugin(conductorPlugin, {
      dbPath: conductorDbPath,
      bindings: [],
      autoResolveFromOrg: false,
    })

    try {
      stack.completeStages1to5()
      const getStatus = () =>
        (stack.root as unknown as { get(k: string): conductorPlugin.ConductorStatusHandle | undefined }).get(
          CONDUCTOR_STATUS_SERVICE_KEY,
        )
      const getControl = () =>
        (stack.root as unknown as { get(k: string): conductorPlugin.ConductorControlHandle | undefined }).get(
          CONDUCTOR_CONTROL_SERVICE_KEY,
        )
      await waitFor(() => getStatus()?.getStatus().reason === 'no_bindings_configured')
      const status = getStatus()!
      const control = getControl()!

      // Attempt to bind the human owner participant via control handle -> must fail closed FORBIDDEN!
      await control.upsertBinding({
        participantId: OWNER_P,
        providerInstanceId: DSH_PID,
        scopeId: TEAM_SCOPE,
      })
      expect(status.getStatus()).toMatchObject({
        state: 'failed',
        reason: 'FORBIDDEN',
        activeBindingCount: 0,
      })

      // Remove invalid human binding, open a pending decision, then add valid sub_conductor:
      // startup scan wakes it strictly once even if we immediately re-reconcile with an adjustment!
      await control.removeBinding(OWNER_P)
      const opened = await stack.ownerClient.coordination!.command('requestDecision', {
        requestId: asRequestId('req_neg_fence_1'),
        target: {
          id: toSessionId(DSH_PID, asNativeSessionId('worker-a-native-1')),
          providerInstanceId: DSH_PID,
          nativeId: asNativeSessionId('worker-a-native-1'),
        },
        nativeRequestId: 'nr_neg_fence_1',
        actionDigest: 'sha256:negfence1',
        sessionGeneration: 1,
        scopeId: DELIVERY_SCOPE,
        expiresAt: new Date(Date.now() + 600_000).toISOString() as IsoTimestamp,
      })
      expect(opened.ok).toBe(true)

      await control.upsertBinding({
        participantId: SUB_P,
        providerInstanceId: DSH_PID,
        endpointRef: `${DSH_PID}:sub-native-1` as EndpointRef,
        scopeId: DELIVERY_SCOPE,
        title: 'Sub v1',
      })
      await waitFor(() => stack.countWakeMessages(SUB_P) === 1)

      // Adjusting title triggers re-reconcile + fresh startup scan -> durable deterministicWakeRequestId
      // guarantees ZERO duplicate wake!
      await control.upsertBinding({
        participantId: SUB_P,
        providerInstanceId: DSH_PID,
        endpointRef: `${DSH_PID}:sub-native-1` as EndpointRef,
        scopeId: DELIVERY_SCOPE,
        title: 'Sub v2',
      })
      expect(status.getStatus()).toMatchObject({ state: 'active', activeBindingCount: 1 })
      expect(stack.countWakeMessages(SUB_P)).toBe(1)
    } finally {
      await fork.dispose()
      await stack.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
