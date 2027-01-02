/**
 * Live `mode=real` E03 scenario probe & deterministic credential-isolation controls
 * (`tests/probes/scenarios/`, R02 / R04 / E03).
 *
 * Includes deterministic controls verifying:
 * - Missing D309 test homes fail closed with `NOT_VERIFIED`, `credentialsPresent: false`,
 *   `releaseGateEligible: false`, and zero provider launches.
 * - `cloneCodexAuthToDisposableHome` creates a `0700` dir with `0600` regular `auth.json`,
 *   rejects `~/.codex` and symlinked `auth.json`, leaves the source home untouched, and deletes
 *   the disposable clone on `dispose()`.
 * - Ready-preflight offline control with a writing Codex stub + stub DSH/Claude CLIs reaches the
 *   DSH provider boundary (proving `ensureDefaultPersonalOrg()` + hierarchy/grants/revocation
 *   execute cleanly), leaves `CONDUCTABLE_TEST_CODEX_HOME` completely untouched, and unconditionally
 *   removes the credential-bearing DSH host even under `KEEP_DSH_TMP=1`.
 * - Missing or swapped live session bindings fail `verifyLiveSessionBinding`.
 * - Live E03 test calls `ctx.skip(...)` on `NOT_VERIFIED` so missing credentials never report a
 *   passing live run.
 */
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { asRequestId, nowIsoTimestamp } from '../../../packages/api-v1/src/common/index.js'
import type { BindingId, BindingRecordV1, EndpointRef, ParticipantId } from '../../../packages/api-v1/src/organization/index.js'
import {
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
} from '../../../packages/api-v1/src/session/index.js'
import { AGENT_TOOLS_DSH_INGRESS_ID } from '../../../packages/agent-tools/src/index.js'
import {
  CoordinationRepository,
  createCoordinationRuntime,
  openCoordinationDb,
} from '../../../packages/coordination/src/index.js'
import {
  DEFAULT_PERSONAL_SCOPE_ID,
  OrganizationRepository,
  createOrganizationRuntime,
  openOrganizationDb,
} from '../../../packages/organization/src/index.js'
import { InMemoryOwnerSecretStore, createAccessService } from '../../../packages/session/src/index.js'
import { HarnessIsolationError } from '../support/isolation.js'
import { unwrapOk, verifyLiveSessionBinding } from './e01-e02-live-helpers.js'
import {
  cloneCodexAuthToDisposableHome,
  executeE03BoundTaskAndReport,
  runLiveE03,
} from './e03-live-runner.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')

function makeTempDir(prefix: string): string {
  const base = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${prefix}-`))
}

describe('Wave-2 live-tier E03 scenario probe (three-provider org hierarchy, mode=real)', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('controls: fails closed NOT_VERIFIED, clones Codex 0700/0600 before preflight, cleans DSH under KEEP_DSH_TMP=1, and rejects swapped bindings', async () => {
    const scratch = makeTempDir('e03-live-controls')
    const evidenceRoot = join(scratch, 'evidence')
    tempDirs.push(scratch)

    // 1. Empty env fails closed NOT_VERIFIED with zero provider launches.
    const skipped = await runLiveE03({ env: {}, evidenceRoot })
    expect(skipped.status).toBe('NOT_VERIFIED')
    expect(skipped.releaseGateEligible).toBe(false)
    expect(skipped.manifest.mode).toBe('real')
    expect(skipped.manifest.credentialsPresent).toBe(false)
    expect(skipped.attempts).toEqual([])
    expect(existsSync(skipped.written.manifestPath)).toBe(true)

    // 2. Codex disposable clone: rejects ~/.codex and symlinked auth.json; clones 0700/0600 regular auth.json and cleans up.
    expect(() => cloneCodexAuthToDisposableHome(join(homedir(), '.codex'), {})).toThrow(HarnessIsolationError)

    const fakeCodexSource = join(scratch, 'source-codex-home')
    mkdirSync(fakeCodexSource, { recursive: true })
    const authPayload = JSON.stringify({ tokens: { access_token: 'dummy-control-token' } })
    writeFileSync(join(fakeCodexSource, 'auth.json'), authPayload, 'utf8')
    const sourceBefore = readdirSync(fakeCodexSource).toSorted()

    const symlinkCodex = join(scratch, 'symlink-codex-home')
    mkdirSync(symlinkCodex, { recursive: true })
    symlinkSync(join(fakeCodexSource, 'auth.json'), join(symlinkCodex, 'auth.json'))
    expect(() =>
      cloneCodexAuthToDisposableHome(symlinkCodex, { CONDUCTABLE_TEST_CODEX_HOME: symlinkCodex }),
    ).toThrow(HarnessIsolationError)

    const cloned = cloneCodexAuthToDisposableHome(fakeCodexSource, {
      CONDUCTABLE_TEST_CODEX_HOME: fakeCodexSource,
    })
    try {
      expect(cloned.codexHome).not.toBe(fakeCodexSource)
      expect(statSync(cloned.codexHome).mode & 0o777).toBe(0o700)
      expect(statSync(join(cloned.codexHome, 'auth.json')).mode & 0o777).toBe(0o600)
      expect(readFileSync(join(cloned.codexHome, 'auth.json'), 'utf8')).toBe(authPayload)
      expect(readdirSync(fakeCodexSource).toSorted()).toEqual(sourceBefore)
    } finally {
      cloned.dispose()
    }
    expect(existsSync(cloned.codexHome)).toBe(false)
    expect(readdirSync(fakeCodexSource).toSorted()).toEqual(sourceBefore)

    // 3. Ready-preflight offline control with writing Codex stub + KEEP_DSH_TMP=1:
    //    - Verifies orgRepo.ensureDefaultPersonalOrg() + hierarchy/grants/revocation succeed and
    //      reach the DSH provider boot boundary (dsh-boot).
    //    - Verifies writing Codex stub (--version & login status) NEVER writes to source CONDUCTABLE_TEST_CODEX_HOME.
    //    - Verifies DSH startup failure under KEEP_DSH_TMP=1 leaves ZERO e03-dsh-live-* dirs with .credentials.yaml on disk.
    const stubBin = join(scratch, 'stub-bin')
    const fakeDshSource = join(scratch, 'source-dsh-home')
    const fakeClaudeSource = join(scratch, 'source-claude-home')
    mkdirSync(stubBin, { recursive: true })
    mkdirSync(fakeDshSource, { recursive: true })
    mkdirSync(fakeClaudeSource, { recursive: true })

    writeFileSync(
      join(fakeDshSource, '.credentials.yaml'),
      'records:\n  deepseek-account/test:\n    payload:\n      token: dummy-dsh-token\n',
      'utf8',
    )
    writeFileSync(
      join(fakeClaudeSource, '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'dummy-claude-token' } }),
      'utf8',
    )
    const dshStub = join(stubBin, 'dsh')
    const dshPluginAddMarker = join(scratch, 'dsh-plugin-add.marker')
    writeFileSync(
      dshStub,
      [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then echo "0.4.1-alpha.1"; exit 0; fi',
        `echo "$@" >> ${JSON.stringify(dshPluginAddMarker)}`,
        'exit 1',
        '',
      ].join('\n'),
      'utf8',
    )
    chmodSync(dshStub, 0o755)

    const codexStub = join(stubBin, 'codex')
    writeFileSync(
      codexStub,
      [
        '#!/bin/sh',
        'if [ -n "$CODEX_HOME" ]; then echo "wrote-$1" >> "$CODEX_HOME/stub-write.marker"; fi',
        'if [ "$1" = "login" ]; then echo "Logged in"; exit 0; fi',
        'echo "codex 0.1.0"',
        '',
      ].join('\n'),
      'utf8',
    )
    chmodSync(codexStub, 0o755)

    const claudeStub = join(stubBin, 'claude')
    writeFileSync(claudeStub, '#!/bin/sh\necho "2.1.0 (Claude Code)"\n', 'utf8')
    chmodSync(claudeStub, 0o755)

    const tmpRoot = join(REPO_ROOT, 'artifacts', 'tmp')
    const dshTmpBefore = new Set(readdirSync(tmpRoot).filter((d) => d.startsWith('e03-dsh-live-')))
    const prevKeep = process.env['KEEP_DSH_TMP']
    process.env['KEEP_DSH_TMP'] = '1'
    try {
      await expect(
        runLiveE03({
          env: {
            PATH: `${stubBin}:/usr/bin:/bin`,
            DSH_CLI: dshStub,
            CONDUCTABLE_TEST_DSH_HOME: fakeDshSource,
            CONDUCTABLE_TEST_CODEX_HOME: fakeCodexSource,
            CONDUCTABLE_TEST_CLAUDE_HOME: fakeClaudeSource,
          },
          evidenceRoot,
        }),
      ).rejects.toThrow()
      // Reached DSH provider boundary (meaning org seed, cycle, reporting, grants, and revocation all passed).
      expect(existsSync(dshPluginAddMarker)).toBe(true)
      // Writing Codex stub never touched the source CONDUCTABLE_TEST_CODEX_HOME.
      expect(readdirSync(fakeCodexSource).toSorted()).toEqual(sourceBefore)
      expect(existsSync(join(fakeCodexSource, 'stub-write.marker'))).toBe(false)
      // Under KEEP_DSH_TMP=1, no new e03-dsh-live-* credential-bearing directory survived startup failure.
      const dshTmpAfter = readdirSync(tmpRoot).filter((d) => d.startsWith('e03-dsh-live-') && !dshTmpBefore.has(d))
      expect(dshTmpAfter).toEqual([])
    } finally {
      if (prevKeep === undefined) delete process.env['KEEP_DSH_TMP']
      else process.env['KEEP_DSH_TMP'] = prevKeep
    }

    // 4. Throwing-preflight control: outer try/finally MUST clean up the Codex disposable clone
    //    even if preflightThreeHomes throws before the runner's inner try block.
    const codexCloneRoot = join(REPO_ROOT, 'artifacts', 'tmp', 'disposable-codex-home')
    const codexBeforeThrow = existsSync(codexCloneRoot) ? new Set(readdirSync(codexCloneRoot)) : new Set<string>()
    await expect(
      runLiveE03({
        env: {
          PATH: `${stubBin}:/usr/bin:/bin`,
          DSH_CLI: dshStub,
          CONDUCTABLE_TEST_DSH_HOME: fakeDshSource,
          CONDUCTABLE_TEST_CODEX_HOME: fakeCodexSource,
          CONDUCTABLE_TEST_CLAUDE_HOME: fakeClaudeSource,
        },
        evidenceRoot,
        preflightThreeHomes: () => {
          throw new Error('simulated preflight explosion')
        },
      }),
    ).rejects.toThrow(/simulated preflight explosion/)
    const codexAfterThrow = existsSync(codexCloneRoot)
      ? readdirSync(codexCloneRoot).filter((d) => !codexBeforeThrow.has(d))
      : []
    expect(codexAfterThrow).toEqual([])

    // 5. Full offline control through bound session verification, task-scoped grants,
    //    token-authenticated ingress, claimAssignment, submitReport (author=p_sublead),
    //    independent delivery to p_human_audit, and explicit task completion.
    const dshRef = makeSessionRef(asProviderInstanceId('dsh:e03-live'), asNativeSessionId('dsh-sess-real'))
    const claudeRef = makeSessionRef(asProviderInstanceId('claude:e03-live'), asNativeSessionId('claude-sess-real'))
    const codexRef = makeSessionRef(asProviderInstanceId('codex:e03-live'), asNativeSessionId('codex-sess-real'))
    const subleadBinding: BindingRecordV1 = {
      id: 'bind-sublead' as BindingId,
      participantId: 'p_sublead' as ParticipantId,
      endpointRef: `${claudeRef.providerInstanceId}:${claudeRef.nativeId}` as EndpointRef,
      epoch: 1,
      status: 'active',
      primary: true,
      createdAt: nowIsoTimestamp(),
    }
    expect(verifyLiveSessionBinding([subleadBinding], claudeRef).ok).toBe(true)
    expect(verifyLiveSessionBinding([], claudeRef).ok).toBe(false)
    expect(verifyLiveSessionBinding([subleadBinding], codexRef).ok).toBe(false)

    const access = createAccessService({ ownerSecretStore: new InMemoryOwnerSecretStore() })
    const orgDb = openOrganizationDb(join(scratch, 'ctrl-org.sqlite'))
    const orgRepo = new OrganizationRepository(orgDb)
    orgRepo.ensureDefaultPersonalOrg()
    const orgRuntime = createOrganizationRuntime({ repository: orgRepo })
    const coordDb = openCoordinationDb(join(scratch, 'ctrl-coord.sqlite'))
    const coordRepo = new CoordinationRepository(coordDb)
    const deliveredReports: Array<{ taskId: string; recipients: readonly ParticipantId[] }> = []
    const coordRuntime = createCoordinationRuntime({
      repository: coordRepo,
      deliverTaskReport: async (input) => {
        deliveredReports.push({ taskId: input.taskId, recipients: input.recipients })
      },
    })
    const tokens = new Map<string, EndpointRef>()
    const registerIngressToken = (endpointRef: EndpointRef): string => {
      const token = randomBytes(16).toString('hex')
      tokens.set(token, endpointRef)
      return token
    }
    const disposeAuth = access.register('authority', orgRuntime.authority)
    const disposeOrg = access.register('view', orgRuntime.viewProvider)
    const disposeCoord = access.register('view', coordRuntime.viewProvider)
    const disposeIng = access.register('ingress', {
      id: AGENT_TOOLS_DSH_INGRESS_ID,
      accepts: ['hostCall'],
      verify: async (credential) => {
        if (credential.kind !== 'hostCall') return undefined
        const ctxRec =
          credential.context && typeof credential.context === 'object'
            ? (credential.context as Record<string, unknown>)
            : null
        const token = typeof ctxRec?.['token'] === 'string' ? ctxRec['token'] : ''
        const mapped = token ? tokens.get(token) : undefined
        return mapped ? { endpointRef: mapped } : undefined
      },
    })
    try {
      const owner = unwrapOk(
        await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
        'ctrl owner auth',
      )
      unwrapOk(
        await owner.organization.command('commit', {
          requestId: asRequestId('ctrl-seed'),
          changes: [
            { kind: 'createScope', id: 'scope_alpha', name: 'Alpha Team', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
            { kind: 'createParticipant', id: 'p_root', participantKind: 'agent', name: 'Root' },
            { kind: 'createParticipant', id: 'p_lead', participantKind: 'agent', name: 'Lead' },
            { kind: 'createParticipant', id: 'p_sublead', participantKind: 'agent', name: 'Sublead' },
            { kind: 'createParticipant', id: 'p_human_audit', participantKind: 'human', name: 'Auditor' },
            { kind: 'setManager', memberId: 'p_lead', managerId: 'p_root', scopeId: 'scope_alpha' },
            { kind: 'setManager', memberId: 'p_sublead', managerId: 'p_lead', scopeId: 'scope_alpha' },
            { kind: 'grantCapability', principalId: 'p_human_audit', capability: 'read', scopeId: 'scope_alpha' },
            { kind: 'addReportRoute', from: 'p_sublead', to: 'p_human_audit', scopeId: 'scope_alpha' },
          ],
        }),
        'ctrl seed',
      )
      const flow = await executeE03BoundTaskAndReport({
        owner,
        access,
        coordRuntime,
        deliveredReports,
        registerIngressToken,
        dshRef,
        codexRef,
        claudeRef,
        nonce: 'CTRL1',
      })
      expect(flow.reportAuthorId).toBe('p_sublead')
      expect(flow.taskState).toBe('completed')
      expect(flow.deliveredReportsCount).toBe(1)
      expect(deliveredReports[0]?.recipients).toEqual(['p_human_audit'])
    } finally {
      disposeIng()
      disposeCoord()
      disposeOrg()
      disposeAuth()
      coordDb.close()
      orgDb.close()
    }
  })

  it('E03 (mode=real, three-provider): verifies 4-level acyclic hierarchy, cross-group membership, independent reporting, grant lifecycle, live bound providers, and task/report completion', async (ctx) => {
    const res = await runLiveE03({ env: process.env })
    expect(existsSync(res.written.manifestPath)).toBe(true)
    if (res.status === 'NOT_VERIFIED') {
      expect(res.releaseGateEligible).toBe(false)
      expect(res.manifest.credentialsPresent).toBe(false)
      ctx.skip(res.manifest.notes ?? 'D309 test homes not provisioned')
    }
    expect(res.status).toBe('PASS')
    expect(res.releaseGateEligible).toBe(true)
    expect(res.manifest.mode).toBe('real')
    expect(res.manifest.credentialsPresent).toBe(true)
    expect(res.manifest.models?.length).toBe(3)
    const sub = (res.manifest.actual as Record<string, unknown>)['subCriteria'] as Record<string, string>
    expect(sub['fourLevelAcyclicHierarchy']).toBe('PASS')
    expect(sub['cycleRejected']).toBe('PASS')
    expect(sub['crossGroupMembership']).toBe('PASS')
    expect(sub['independentReportRoute']).toBe('PASS')
    expect(sub['unroutableDeadLetter']).toBe('PASS')
    expect(sub['boundedGrantExpiryAndRevocation']).toBe('PASS')
    expect(sub['unauthorizedMutationRefused']).toBe('PASS')
    expect(sub['realProvidersExecuted']).toBe('PASS')
    expect(sub['sessionBindingsVerified']).toBe('PASS')
    expect(sub['taskAndIndependentReportCompleted']).toBe('PASS')
  }, 300_000)
})
