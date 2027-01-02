/**
 * Shared real-composition runnable-example verifier for `COMP-01` (R07 / ADR-0009).
 *
 * Stages the candidate `@conductable/api-v1` tarball together with unmodified packed example
 * tarballs (`@conductable/example-provider`, `@conductable/example-policy`,
 * `@conductable/example-custom-client`) into an isolated temporary `node_modules` directory
 * (zero recompilation, zero workspace path remapping) and exercises one real call path per
 * example inside the real composed Cordis runtime (`@conductable/session`,
 * `@conductable/organization`, `@conductable/messaging`, `@conductable/agent-tools`, and
 * `@conductable/ui` authorized remote surface).
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import {
  ACCESS_SERVICE_KEY,
  createRemoteUiIngressVerifier,
  type AccessServiceV1,
  type IngressId,
} from '../../packages/api-v1/src/access/index.js'
import { asIsoTimestamp, asRequestId, ok, type ResultV1 } from '../../packages/api-v1/src/common/index.js'
import {
  asEscalationPolicyId,
  COORDINATION_SERVICE_KEY,
  type CoordinationRegistryV1,
} from '../../packages/api-v1/src/coordination/index.js'
import type { EndpointRef, ParticipantId, ScopeId } from '../../packages/api-v1/src/organization/index.js'
import {
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
  type SessionId,
} from '../../packages/api-v1/src/session/index.js'
import * as coordPlugin from '../../packages/coordination/src/index.js'
import type { AccessServiceHandle } from '../../packages/session/src/index.js'
import {
  createUiRemoteSurface,
  type UiProjectionSnapshotV1,
} from '../../packages/ui/src/index.js'
import { extractTarballToNodeModules, sha256Hex } from '../../scripts/compat/build-rc-fixture.mjs'
import { REQUIRED_COMP01_EXAMPLE_PACKAGES } from '../../scripts/compat/pack-rc-baseline.mjs'
import { composeCordisPlugins, unwrapOk } from '../e2e/support/compose.js'

export interface PackedExampleTarball {
  readonly packageName: string
  readonly packageVersion: string
  readonly tarballPath: string
  readonly tarballSha256: string
}

export interface VerifyRunnableExamplesOptions {
  readonly apiTarballPath: string
  readonly expectedApiTarballSha256: string
  readonly examples: readonly PackedExampleTarball[]
  readonly workDir: string
}

export interface RunnableExamplesVerificationResult {
  readonly verifiedPackages: readonly string[]
  readonly providerSessionId: string
  readonly policyDeniedAndRestored: true
  readonly customClientVerified: true
}

interface CordisPluginModule {
  readonly name?: string
  readonly inject?: readonly string[]
  readonly apply?: (ctx: Context, config?: Record<string, unknown>) => void
}

interface CustomClientInstance {
  connect(): Promise<ResultV1<{ readonly apiVersion: string; readonly principalId: string }>>
  queryState<T = unknown>(path: string, params?: Readonly<Record<string, unknown>>): Promise<ResultV1<T>>
  submitCommand<T = unknown>(path: string, payload: Record<string, unknown>): Promise<ResultV1<T>>
  disconnect(): void
}

interface CustomClientModule {
  readonly ExampleCustomClient?: new (config: {
    readonly transport: unknown
    readonly authToken: string | null
    readonly apiRange?: string
  }) => CustomClientInstance
}

function resolvePackageEntry(pkgDir: string): string {
  const pkgJson = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
    main?: string
    exports?: Record<string, unknown>
  }
  const dotExport = pkgJson.exports?.['.']
  const rel =
    typeof dotExport === 'string'
      ? dotExport
      : typeof dotExport === 'object' && dotExport !== null && typeof (dotExport as Record<string, unknown>)['default'] === 'string'
        ? String((dotExport as Record<string, unknown>)['default'])
        : (pkgJson.main ?? './lib/index.js')
  return join(pkgDir, rel)
}

function assertRunnableProviderModule(mod: CordisPluginModule, pkgName: string): asserts mod is Required<CordisPluginModule> {
  if (typeof mod.apply !== 'function' || typeof mod.name !== 'string' || !Array.isArray(mod.inject)) {
    throw new Error(`Frozen example ${pkgName} is not a runnable Cordis provider plugin (missing apply/name/inject exports)`)
  }
}

function assertRunnablePolicyModule(mod: CordisPluginModule, pkgName: string): asserts mod is Required<CordisPluginModule> {
  if (typeof mod.apply !== 'function' || typeof mod.name !== 'string' || !Array.isArray(mod.inject)) {
    throw new Error(`Frozen example ${pkgName} is not a runnable Cordis policy plugin (missing apply/name/inject exports)`)
  }
}

function assertRunnableClientModule(mod: CustomClientModule, pkgName: string): asserts mod is Required<CustomClientModule> {
  if (typeof mod.ExampleCustomClient !== 'function') {
    throw new Error(`Frozen example ${pkgName} is not a runnable custom client (missing ExampleCustomClient export)`)
  }
}

/**
 * Verifies SHA-256 digests, stages unmodified example tarballs alongside the candidate
 * `@conductable/api-v1` tarball, and runs all three examples in the real composed Cordis runtime.
 */
export async function verifyRunnableExamplesInRealComposition(
  opts: VerifyRunnableExamplesOptions,
): Promise<RunnableExamplesVerificationResult> {
  if (!existsSync(opts.apiTarballPath)) {
    throw new Error(`Candidate @conductable/api-v1 tarball missing: ${opts.apiTarballPath}`)
  }
  const actualApiSha = sha256Hex(readFileSync(opts.apiTarballPath))
  if (actualApiSha !== opts.expectedApiTarballSha256) {
    throw new Error(
      `Candidate @conductable/api-v1 tarball SHA-256 mismatch: expected ${opts.expectedApiTarballSha256}, got ${actualApiSha}`,
    )
  }

  const byName = new Map<string, PackedExampleTarball>()
  for (const ex of opts.examples) {
    if (!existsSync(ex.tarballPath)) {
      throw new Error(`Example tarball missing for ${ex.packageName}: ${ex.tarballPath}`)
    }
    const actualSha = sha256Hex(readFileSync(ex.tarballPath))
    if (actualSha !== ex.tarballSha256) {
      throw new Error(
        `Example tarball SHA-256 mismatch for ${ex.packageName}: expected ${ex.tarballSha256}, got ${actualSha}`,
      )
    }
    byName.set(ex.packageName, ex)
  }

  const missing = REQUIRED_COMP01_EXAMPLE_PACKAGES.filter((pkg) => !byName.has(pkg))
  if (missing.length > 0) {
    throw new Error(`Missing required runnable example tarballs: ${missing.join(', ')}`)
  }

  const stageDir = resolve(opts.workDir, 'staged-runnable-examples')
  rmSync(stageDir, { recursive: true, force: true })
  mkdirSync(stageDir, { recursive: true })
  writeFileSync(
    join(stageDir, 'package.json'),
    `${JSON.stringify({ name: 'comp01-runnable-stage', private: true, type: 'module' }, null, 2)}\n`,
    'utf8',
  )

  extractTarballToNodeModules(opts.apiTarballPath, stageDir, '@conductable/api-v1')
  const extractedDirs = new Map<string, string>()
  for (const pkgName of REQUIRED_COMP01_EXAMPLE_PACKAGES) {
    const ex = byName.get(pkgName)!
    const extracted = extractTarballToNodeModules(ex.tarballPath, stageDir, ex.packageName)
    const pkgJson = JSON.parse(readFileSync(join(extracted, 'package.json'), 'utf8')) as {
      name?: string
      version?: string
    }
    if (pkgJson.name !== ex.packageName || pkgJson.version !== ex.packageVersion) {
      throw new Error(
        `Example package metadata mismatch for ${ex.packageName}: expected ${ex.packageName}@${ex.packageVersion}, got ${String(pkgJson.name)}@${String(pkgJson.version)}`,
      )
    }
    extractedDirs.set(pkgName, extracted)
  }

  const cacheBust = `?comp01=${Date.now()}-${Math.random().toString(36).slice(2)}`
  const providerMod = (await import(
    `${pathToFileURL(resolvePackageEntry(extractedDirs.get('@conductable/example-provider')!)).href}${cacheBust}`
  )) as CordisPluginModule
  const policyMod = (await import(
    `${pathToFileURL(resolvePackageEntry(extractedDirs.get('@conductable/example-policy')!)).href}${cacheBust}`
  )) as CordisPluginModule
  const clientMod = (await import(
    `${pathToFileURL(resolvePackageEntry(extractedDirs.get('@conductable/example-custom-client')!)).href}${cacheBust}`
  )) as CustomClientModule

  assertRunnableProviderModule(providerMod, '@conductable/example-provider')
  assertRunnablePolicyModule(policyMod, '@conductable/example-policy')
  assertRunnableClientModule(clientMod, '@conductable/example-custom-client')

  const composed = await composeCordisPlugins({
    order: ['session', 'organization', 'messaging', 'agent-tools'],
    dataDir: join(opts.workDir, 'composed-data'),
  })

  try {
    const ctxRecord = composed.ctx as unknown as Record<string, unknown>
    const access = ctxRecord[ACCESS_SERVICE_KEY] as (AccessServiceV1 & AccessServiceHandle) | undefined
    if (!access) throw new Error('Composed Cordis runtime did not provide conductableAccessV1')
    const owner = unwrapOk(await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }))

    // 1. Load unmodified @conductable/example-provider into the real Cordis composition and run a real call path.
    const providerId = asProviderInstanceId('example:comp01')
    const providerFork = composed.ctx.plugin(
      { name: providerMod.name, inject: providerMod.inject, apply: providerMod.apply },
      { id: providerId, displayName: 'COMP-01 Frozen Example Provider' },
    )
    await providerFork.await()
    let createdSessionId: SessionId
    try {
      const created = unwrapOk(
        await owner.session.command('create', {
          providerInstanceId: providerId,
          requestId: asRequestId('comp01-create-1'),
          title: 'COMP-01 real composition session',
          initialPrompt: 'hello from comp01',
        }),
      )
      if (!created.sessionId) {
        throw new Error('Example provider create command did not return a canonical sessionId')
      }
      createdSessionId = created.sessionId

      const sent = unwrapOk(
        await owner.session.command('send', {
          sessionId: createdSessionId,
          requestId: asRequestId('comp01-send-1'),
          content: 'follow-up turn',
        }),
      )
      if (sent.state !== 'completed' && sent.state !== 'dispatched') {
        throw new Error(`Unexpected example provider send state: ${sent.state}`)
      }

      const history = unwrapOk(await owner.session.query('history', { sessionId: createdSessionId }))
      const hasFollowUpUser = history.items.some(
        (entry) => entry.role === 'user' && entry.content.includes('follow-up turn'),
      )
      const hasFollowUpAssistant = history.items.some(
        (entry) => entry.role === 'assistant' && entry.content.includes('example-ack: follow-up turn'),
      )
      if (history.items.length < 4 || !hasFollowUpUser || !hasFollowUpAssistant) {
        throw new Error(
          `Expected example provider history to record follow-up send turn (>=4 items), got ${history.items.length} items`,
        )
      }

      const snap = unwrapOk(await owner.session.query('get', { sessionId: createdSessionId }))
      if (snap.ref.providerInstanceId !== providerId || snap.lifecycle !== 'live') {
        throw new Error(`Unexpected example provider snapshot: ${snap.ref.providerInstanceId}/${snap.lifecycle}`)
      }
    } finally {
      await providerFork.dispose()
    }

    // 2. Load unmodified @conductable/example-policy into the real Cordis composition and verify deny + defer + unload.
    const workerId = 'part:comp01-worker' as ParticipantId
    const restrictedScopeId = 'scope:comp01-restricted' as ScopeId
    const openScopeId = 'scope:comp01-open' as ScopeId
    const workerEndpoint = 'channel:comp01-test:worker' as EndpointRef
    const ingressId = 'comp01-test-ingress' as IngressId

    unwrapOk(
      await owner.organization.command('commit', {
        requestId: asRequestId('comp01-org-seed'),
        changes: [
          { kind: 'createParticipant', id: workerId, participantKind: 'agent', name: 'COMP-01 Worker' },
          { kind: 'createScope', id: restrictedScopeId, name: 'Restricted Scope' },
          { kind: 'createScope', id: openScopeId, name: 'Open Scope' },
          { kind: 'addMember', memberId: workerId, scopeId: restrictedScopeId },
          { kind: 'addMember', memberId: workerId, scopeId: openScopeId },
          { kind: 'grantCapability', principalId: workerId, capability: 'session.send', scopeId: restrictedScopeId, effect: 'allow' },
          { kind: 'grantCapability', principalId: workerId, capability: 'session.send', scopeId: openScopeId, effect: 'allow' },
        ],
      }),
    )
    unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: asRequestId('comp01-org-bind'),
        participantId: workerId,
        endpointRef: workerEndpoint,
      }),
    )

    const disposeIngress = access.register('ingress', {
      id: ingressId,
      accepts: ['channelIdentity'],
      async verify(cred) {
        if (cred.kind === 'channelIdentity' && cred.assertion === 'comp01-worker-assertion') {
          return { endpointRef: workerEndpoint }
        }
        return undefined
      },
    })

    try {
      const worker = unwrapOk(
        await access.authenticate({
          kind: 'channelIdentity',
          ingressId,
          assertion: 'comp01-worker-assertion',
        }),
      )

      const beforePolicy = unwrapOk(
        await worker.organization.query('explainAuthority', {
          action: 'session.send',
          scopeId: restrictedScopeId,
        }),
      )
      if (!beforePolicy.allowed) {
        throw new Error(`Expected worker to be allowed before example policy loads, got: ${beforePolicy.reason}`)
      }

      const policyFork = composed.ctx.plugin(
        { name: policyMod.name, inject: policyMod.inject, apply: policyMod.apply },
        { id: 'comp01-deny-policy', deniedScopes: [restrictedScopeId] },
      )
      await policyFork.await()
      try {
        const deniedDecision = unwrapOk(
          await worker.organization.query('explainAuthority', {
            action: 'session.send',
            scopeId: restrictedScopeId,
          }),
        )
        if (deniedDecision.allowed || deniedDecision.matchedPolicyId !== 'comp01-deny-policy') {
          throw new Error(
            `Expected example policy to deny restricted scope, got allowed=${String(deniedDecision.allowed)} matchedPolicyId=${String(deniedDecision.matchedPolicyId)}`,
          )
        }

        const openDecision = unwrapOk(
          await worker.organization.query('explainAuthority', {
            action: 'session.send',
            scopeId: openScopeId,
          }),
        )
        if (!openDecision.allowed) {
          throw new Error(`Expected example policy to defer on open scope, got: ${openDecision.reason}`)
        }
      } finally {
        await policyFork.dispose()
      }

      const afterUnload = unwrapOk(
        await worker.organization.query('explainAuthority', {
          action: 'session.send',
          scopeId: restrictedScopeId,
        }),
      )
      if (!afterUnload.allowed) {
        throw new Error(`Expected restricted scope to be allowed again after policy unload, got: ${afterUnload.reason}`)
      }
    } finally {
      disposeIngress()
    }

    // 3. Run unmodified @conductable/example-custom-client against @conductable/ui remote surface backed by real composed AccessServiceV1 + Coordination.
    const coordFork = composed.ctx.plugin(coordPlugin, {
      dbPath: join(opts.workDir, 'composed-data', 'coord.sqlite'),
      decisionDbPath: join(opts.workDir, 'composed-data', 'decisions.sqlite'),
      verifyNativeRequest: async () => ok(undefined),
    })
    await coordFork.await()

    const uiOwnerId = 'human:comp01-owner' as ParticipantId
    const uiEndpoint = 'ui:comp01-owner' as EndpointRef
    unwrapOk(
      await owner.organization.command('commit', {
        requestId: asRequestId('comp01-ui-seed'),
        changes: [
          { kind: 'createParticipant', id: uiOwnerId, participantKind: 'human', name: 'COMP-01 Owner' },
          { kind: 'addMember', memberId: uiOwnerId, scopeId: openScopeId },
          { kind: 'grantCapability', principalId: uiOwnerId, capability: 'organization.read', scopeId: openScopeId },
          { kind: 'grantCapability', principalId: uiOwnerId, capability: 'organization.read', scopeId: 'personal' as ScopeId },
          { kind: 'grantCapability', principalId: uiOwnerId, capability: 'session.list', scopeId: openScopeId },
          { kind: 'grantCapability', principalId: uiOwnerId, capability: 'session.list', scopeId: 'personal' as ScopeId },
          { kind: 'grantCapability', principalId: uiOwnerId, capability: 'coordination.decision.read', scopeId: openScopeId },
          { kind: 'grantCapability', principalId: uiOwnerId, capability: 'coordination.decision.respond', scopeId: openScopeId },
        ],
      }),
    )
    unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: asRequestId('comp01-ui-bind'),
        participantId: uiOwnerId,
        endpointRef: uiEndpoint,
        primary: true,
      }),
    )

    const coordReg = ctxRecord[COORDINATION_SERVICE_KEY] as CoordinationRegistryV1 | undefined
    if (!coordReg) throw new Error('Composed Cordis runtime did not provide conductableCoordinationV1')
    coordReg.register('escalationPolicy', {
      id: asEscalationPolicyId('comp01-release-policy'),
      evaluate: () => ({
        route: [{ stageIndex: 0, approverId: uiOwnerId, kind: 'human', domain: 'release' }],
        reason: 'route comp01 release decision to human:comp01-owner',
      }),
    })

    const ownerWithCoord = unwrapOk(
      await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
    )
    const openedDec = unwrapOk(
      await ownerWithCoord.coordination!.command('requestDecision', {
        requestId: asRequestId('comp01-dec-open'),
        target: makeSessionRef(providerId, asNativeSessionId('comp01-dec-sess')),
        nativeRequestId: 'nr-comp01-1',
        actionDigest: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        sessionGeneration: 1,
        scopeId: openScopeId,
        domain: 'release',
        expiresAt: asIsoTimestamp(new Date(Date.now() + 300_000).toISOString()),
      }),
    )
    const decisionId = openedDec.decision.id
    const participantsPage = unwrapOk(await owner.organization.query('participants', {}))

    const disposeUiIngress = access.register(
      'ingress',
      createRemoteUiIngressVerifier({
        verifyToken(token) {
          return token === 'comp01-owner-token' ? { endpointRef: uiEndpoint } : undefined
        },
      }),
    )
    const surface = createUiRemoteSurface({ access })

    try {
      const client = new clientMod.ExampleCustomClient({
        transport: surface,
        authToken: 'comp01-owner-token',
      })
      const conn = await client.connect()
      if (!conn.ok) {
        throw new Error(`ExampleCustomClient connect failed: ${conn.error.code} ${conn.error.message}`)
      }
      const proj = await client.queryState<UiProjectionSnapshotV1>('/ui/projection')
      if (!proj.ok || proj.value.organization.participantCount !== participantsPage.items.length) {
        throw new Error('ExampleCustomClient failed to query real composed organization projection')
      }
      const cmd = await client.submitCommand<{ status: string; decidedBy?: string }>(
        `/decisions/${decisionId}/resolve`,
        {
          action: 'approve',
          reason: 'comp01 real-composition verification',
        },
      )
      if (!cmd.ok || cmd.value.status !== 'approved' || cmd.value.decidedBy !== 'human:comp01-owner') {
        throw new Error('ExampleCustomClient failed to execute authenticated decision command')
      }
      const spoofed = await client.submitCommand(`/decisions/${decisionId}/resolve`, {
        action: 'deny',
        actorId: 'human:spoofed',
      })
      if (spoofed.ok || spoofed.error.code !== 'INVALID') {
        throw new Error('ExampleCustomClient failed to reject spoofed caller-identity field')
      }
      surface.revokeToken('comp01-owner-token')
      const revoked = await client.queryState('/ui/projection')
      if (revoked.ok || revoked.error.code !== 'FORBIDDEN') {
        throw new Error('ExampleCustomClient did not observe FORBIDDEN after token revocation')
      }
      client.disconnect()
    } finally {
      surface.dispose()
      disposeUiIngress()
      await coordFork.dispose()
    }

    return {
      verifiedPackages: [...REQUIRED_COMP01_EXAMPLE_PACKAGES],
      providerSessionId: createdSessionId,
      policyDeniedAndRestored: true,
      customClientVerified: true,
    }
  } finally {
    await composed.dispose()
  }
}
