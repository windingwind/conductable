/**
 * Contract tests for Wave-2 third-party extension examples (`examples/provider`, `examples/policy`,
 * `examples/custom-client`; R06, R07, EXT-01, EXT-02, COMP-03, ADR-0009).
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterAll, describe, expect, it } from 'vitest'
import {
  ACCESS_SERVICE_KEY,
  createRemoteUiIngressVerifier,
  type AccessServiceV1,
} from '../../packages/api-v1/src/access/index.js'
import {
  asEscalationPolicyId,
  COORDINATION_SERVICE_KEY,
  type CoordinationRegistryV1,
} from '../../packages/api-v1/src/coordination/index.js'
import { writeEvidence } from '../../scripts/lib/evidence.mjs'
import { parseAndValidateManifest } from '../../tools/evidence-index/index.mjs'
import { extractModuleReferences } from '../../scripts/architecture/import-scanner.js'
import {
  buildAliasMap,
  checkFileModuleRefs,
  findForbiddenConductableDeps,
  type PackageJsonLike,
} from '../../scripts/architecture/manifest-deps.js'
import {
  asIsoTimestamp,
  asRequestId,
  conductableError,
  fail,
  ok,
  satisfiesApiRange,
  type ConductableErrorV1,
  type Cursor,
  type Disposer,
} from '../../packages/api-v1/src/common/index.js'
import {
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
  type ProviderRegistrationV1,
  type RuntimeEventV1,
  type SessionRegistryV1,
} from '../../packages/api-v1/src/session/index.js'
import {
  TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
  type AuthorityPolicyV1,
  type EndpointRef,
  type OrganizationRegistryV1,
  type ParticipantId,
  type ScopeId,
} from '../../packages/api-v1/src/organization/index.js'
import * as coordPlugin from '../../packages/coordination/src/index.js'
import * as orgPlugin from '../../packages/organization/src/index.js'
import * as sessionPlugin from '../../packages/session/src/index.js'
import type { AccessServiceHandle } from '../../packages/session/src/index.js'
import {
  apply as applyExampleProvider,
  buildExampleProviderRegistration,
  EXAMPLE_PROVIDER_API_RANGE,
  ExampleRuntimeProvider,
} from '../../examples/provider/src/index.js'
import {
  apply as applyExamplePolicy,
  assertPolicyApiCompatibility,
  EXAMPLE_POLICY_API_RANGE,
} from '../../examples/policy/src/index.js'
import {
  ExampleCustomClient,
  type RemoteCommandPayloadV1,
  type RemoteSurfaceTransportV1,
} from '../../examples/custom-client/src/index.js'
import {
  createUiRemoteSurface,
  UI_REMOTE_API_VERSION,
  type UiProjectionSnapshotV1,
} from '../../packages/ui/src/index.js'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const EXAMPLES_CONTRACT_CMD = 'corepack pnpm test:contract'

function detectGitDirty(): boolean {
  try {
    const out = execFileSync('git', ['status', '--porcelain'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return out.trim().length > 0
  } catch {
    return true
  }
}

function readPkgVersion(relPath: string): string {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, relPath), 'utf8')) as { version?: string }
  return pkg.version ?? 'unknown'
}

function walkSourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules') continue
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) out.push(...walkSourceFiles(full))
    else if (/\.(?:[cm]?[jt]s|tsx|jsx)$/.test(name) && !name.endsWith('.d.ts')) out.push(full)
  }
  return out
}

function checkZeroCoreImports(
  rootDir = REPO_ROOT,
  exampleRels: readonly string[] = ['examples/provider', 'examples/policy', 'examples/custom-client'],
): boolean {
  const apiPkg = JSON.parse(readFileSync(join(rootDir, 'packages/api-v1/package.json'), 'utf8')) as PackageJsonLike
  const apiExports = Object.keys(apiPkg.exports ?? {})
    .filter((k) => k !== './package.json' && !k.endsWith('.yml'))
    .map((k) => (k === '.' ? '@conductable/api-v1' : `@conductable/api-v1/${k.slice(2)}`))

  const workspaceNameByDir = new Map<string, string>()
  for (const group of ['packages', 'examples'] as const) {
    const groupDir = join(rootDir, group)
    if (!existsSync(groupDir)) continue
    for (const entry of readdirSync(groupDir)) {
      const pkgDir = join(groupDir, entry)
      const pkgJsonPath = join(pkgDir, 'package.json')
      if (!existsSync(pkgJsonPath)) continue
      const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as PackageJsonLike
      workspaceNameByDir.set(pkgDir, pkgJson.name)
    }
  }

  for (const rel of exampleRels) {
    const pkgDir = join(rootDir, rel)
    const pkgJson = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as PackageJsonLike
    if (findForbiddenConductableDeps(pkgJson, '@conductable/api-v1', pkgDir, workspaceNameByDir).length > 0) {
      return false
    }
    const aliasMap = buildAliasMap(pkgJson, pkgDir, workspaceNameByDir)
    for (const file of walkSourceFiles(join(pkgDir, 'src'))) {
      const refs = extractModuleReferences(readFileSync(file, 'utf8'), file)
      const violations = checkFileModuleRefs(file, refs, {
        rootDir,
        pkgDir,
        pkgRel: rel,
        apiExports,
        aliasMap,
      })
      if (violations.length > 0) return false
    }
  }
  return true
}

const ext01State = {
  externalProviderVerified: false,
  externalPolicyVerified: false,
  zeroCoreImports: false,
}

const ext02State = {
  customClientVerified: false,
  uiProjectionVerified: false,
  unauthorizedRejected: false,
}

function emitExtManifest(testId: 'EXT-01' | 'EXT-02', actual: Record<string, unknown>, passed: boolean, notes: string) {
  const versions = {
    node: process.versions.node,
    cordis: readPkgVersion('node_modules/@deepseek-ai/cordis/package.json'),
    apiV1: readPkgVersion('packages/api-v1/package.json'),
  }
  const payload = {
    requirement: 'R07',
    test: testId,
    status: passed ? ('PASS' as const) : ('FAIL' as const),
    mode: 'deterministic' as const,
    versions,
    command: EXAMPLES_CONTRACT_CMD,
    expected:
      testId === 'EXT-01'
        ? { externalProviderVerified: true, externalPolicyVerified: true, zeroCoreImports: true }
        : { customClientVerified: true, uiProjectionVerified: true, unauthorizedRejected: true },
    actual,
    notes,
  }
  const { dir } = writeEvidence(payload)
  // Attach gitDirty attestation cleanly so Wave-2 generator accepts the manifest even before M2 forward-sync
  const manifestPath = join(dir, 'manifest.json')
  const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
  if (typeof parsed['gitDirty'] !== 'boolean') {
    parsed['gitDirty'] = detectGitDirty()
    writeFileSync(manifestPath, JSON.stringify(parsed, null, 2) + '\n')
  }
  const runId = dir.split(/[\\/]/).pop() ?? 'unknown'
  const check = parseAndValidateManifest(readFileSync(manifestPath, 'utf8'), {
    testId,
    runId,
    relPath: `artifacts/evidence/${testId}/${runId}/manifest.json`,
  })
  if (check.violations.length > 0) {
    throw new Error(`${testId} manifest validation failed: ${check.violations.join('; ')}`)
  }
}

/** Minimal contract-compliant `SessionRegistryV1` harness enforcing `apiRange` and duplicate checks. */
function createContractSessionRegistry(apiVersion = '1.0.0'): {
  registry: SessionRegistryV1
  active: Map<string, ProviderRegistrationV1>
} {
  const active = new Map<string, ProviderRegistrationV1>()
  const registry: SessionRegistryV1 = {
    apiVersion,
    register(kind: 'provider' | 'toolAttachmentResolver', spec: unknown): Disposer {
      if (kind !== 'provider') return () => {}
      const reg = spec as ProviderRegistrationV1
      if (!satisfiesApiRange(apiVersion, reg.apiRange)) {
        throw conductableError('UNSUPPORTED', `provider ${reg.id} requires ${reg.apiRange}, registry serves ${apiVersion}`)
      }
      if (active.has(reg.id)) {
        throw conductableError('CONFLICT', `duplicate provider registration: ${reg.id}`)
      }
      active.set(reg.id, reg)
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        active.delete(reg.id)
      }
    },
  }
  return { registry, active }
}

/** Minimal contract-compliant `OrganizationRegistryV1` harness recording active `AuthorityPolicyV1` plugins. */
function createContractOrganizationRegistry(): {
  registry: OrganizationRegistryV1
  active: Map<string, AuthorityPolicyV1>
} {
  const active = new Map<string, AuthorityPolicyV1>()
  const registry: OrganizationRegistryV1 = {
    register(_kind: 'policy', policy: AuthorityPolicyV1): Disposer {
      if (active.has(policy.id)) {
        throw conductableError('CONFLICT', `duplicate policy registration: ${policy.id}`)
      }
      active.set(policy.id, policy)
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        active.delete(policy.id)
      }
    },
  }
  return { registry, active }
}

interface DecisionRecord {
  readonly decisionId: string
  readonly status: 'approved' | 'denied'
  readonly decidedBy: string
  readonly reason?: string
}

/** Stateful remote surface fixture deriving actor strictly from auth token and recording call counts. */
function createStatefulRemoteFixture(initialApiVersion = '1.0.0', tokenToPrincipal: Record<string, string> = { 'tok-alice': 'human:alice' }) {
  let serverApiVersion = initialApiVersion
  const decisions = new Map<string, DecisionRecord>()
  let queryCalls = 0
  let commandCalls = 0

  const transport: RemoteSurfaceTransportV1 = {
    async handshake(token) {
      const principalId = token ? tokenToPrincipal[token] : undefined
      if (!principalId) {
        return fail(conductableError('FORBIDDEN', 'invalid token', { remoteCode: 'UNAUTHENTICATED' }))
      }
      return ok({
        apiVersion: serverApiVersion,
        supportedRange: '^1.0.0',
        principalId,
        mode: 'organization',
      })
    },
    async query<T>(path: string, token: string | null) {
      queryCalls += 1
      const principalId = token ? tokenToPrincipal[token] : undefined
      if (!principalId) {
        return fail(conductableError('FORBIDDEN', 'invalid token', { remoteCode: 'UNAUTHENTICATED' }))
      }
      if (path === '/decisions') {
        return ok({ items: [...decisions.values()] } as T)
      }
      return fail(conductableError('NOT_FOUND', `unknown query path: ${path}`))
    },
    async command<T>(path: string, token: string | null, payload: RemoteCommandPayloadV1) {
      commandCalls += 1
      const principalId = token ? tokenToPrincipal[token] : undefined
      if (!principalId) {
        return fail(conductableError('FORBIDDEN', 'invalid token', { remoteCode: 'UNAUTHENTICATED' }))
      }
      const match = /^\/decisions\/([^/]+)\/resolve$/.exec(path)
      if (!match || !match[1]) {
        return fail(conductableError('NOT_FOUND', `unknown command path: ${path}`))
      }
      if (payload.action !== 'approve' && payload.action !== 'deny') {
        return fail(conductableError('INVALID', `unsupported or missing decision action: ${String(payload.action)}`))
      }
      const record: DecisionRecord = {
        decisionId: match[1],
        status: payload.action === 'deny' ? 'denied' : 'approved',
        decidedBy: principalId,
        ...(payload.reason ? { reason: payload.reason } : {}),
      }
      decisions.set(record.decisionId, record)
      return ok(record as T)
    },
  }

  return {
    transport,
    setServerApiVersion(v: string) {
      serverApiVersion = v
    },
    getCounts() {
      return { queryCalls, commandCalls, decisionCount: decisions.size }
    },
  }
}

describe('EXT-01 / COMP-03: @conductable/example-provider', () => {
  it('registers via SessionRegistryV1, completes session lifecycle + digest/generation approval binding, and unloads cleanly', async () => {
    const { registry, active } = createContractSessionRegistry('1.0.0')
    const disposeHandlers: Array<() => void> = []
    const fakeCtx = {
      conductableSessionV1: registry,
      effect(factory: () => () => void) {
        disposeHandlers.push(factory())
      },
    }

    applyExampleProvider(fakeCtx as never)
    expect(active.size).toBe(1)

    const reg = [...active.values()][0]!
    expect(reg.apiRange).toBe(EXAMPLE_PROVIDER_API_RANGE)
    const provider = reg.implementation as ExampleRuntimeProvider

    const events: RuntimeEventV1[] = []
    const unsub = provider.subscribe((ev) => events.push(ev))

    // Create -> send -> history -> detach -> resume -> approval round trip
    const created = await provider.create({
      requestId: asRequestId('ext01-create-1'),
      title: 'ext-provider-session',
    })
    expect(created.status).toBe('accepted')
    const ref = created.data!.sessionRef
    expect(created.data!.nativeState).toBe('reserved')

    const sent = await provider.execute(ref, {
      kind: 'send',
      requestId: asRequestId('ext01-send-1'),
      content: 'hello example provider',
    })
    expect(sent.status).toBe('accepted')

    const hist = await provider.history(ref)
    expect(hist.items).toHaveLength(2)
    expect(hist.items[1]?.content).toContain('hello example provider')

    // Detach -> send fails while cold -> resume succeeds
    await provider.execute(ref, { kind: 'detach', requestId: asRequestId('ext01-detach-1') })
    await expect(
      provider.execute(ref, { kind: 'send', requestId: asRequestId('ext01-send-cold'), content: 'nope' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    await provider.execute(ref, { kind: 'resume', requestId: asRequestId('ext01-resume-1') })

    // Pending approval enforces exact actionDigest AND exact generation
    const pending = provider.openPendingRequest(ref, 'run demo tool', 'digest-abc')
    await expect(
      provider.execute(ref, {
        kind: 'resolveRequest',
        requestId: asRequestId('ext01-appr-bad-digest'),
        nativeRequestId: pending.nativeRequestId,
        actionDigest: 'wrong-digest',
        generation: pending.generation,
        decision: { action: 'approve' },
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })

    await expect(
      provider.execute(ref, {
        kind: 'resolveRequest',
        requestId: asRequestId('ext01-appr-bad-gen'),
        nativeRequestId: pending.nativeRequestId,
        actionDigest: pending.actionDigest,
        generation: pending.generation + 1,
        decision: { action: 'approve' },
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })

    const approved = await provider.execute(ref, {
      kind: 'resolveRequest',
      requestId: asRequestId('ext01-appr-ok'),
      nativeRequestId: pending.nativeRequestId,
      actionDigest: pending.actionDigest,
      generation: pending.generation,
      decision: { action: 'approve', decisionId: 'dec-1' },
    })
    expect(approved.status).toBe('accepted')
    expect(events.some((e) => e.kind === 'request.closed' && e.status === 'resolved')).toBe(true)

    unsub()
    // Retain provider reference across disposal and verify pending requests are invalidated and execution is rejected (Major 2)
    const preDisposeReq = provider.openPendingRequest(ref, 'stale after unload', 'digest-unload')
    for (const fn of disposeHandlers) fn()
    expect(active.size).toBe(0)
    await expect(
      provider.execute(ref, {
        kind: 'resolveRequest',
        requestId: asRequestId('ext01-appr-after-dispose'),
        nativeRequestId: preDisposeReq.nativeRequestId,
        actionDigest: preDisposeReq.actionDigest,
        generation: preDisposeReq.generation,
        decision: { action: 'approve' },
      }),
    ).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    ext01State.externalProviderVerified = true
  })

  it('uses canonical makeSessionRef, rejects cross-provider/mismatched refs, keeps restored IDs distinct, and paginates discover/history (Majors 1, 4)', async () => {
    const providerA = new ExampleRuntimeProvider({ id: 'example:default' })
    const providerB = new ExampleRuntimeProvider({ id: 'example:second' })

    const restoredNativeId = asNativeSessionId('example-native-1')
    await providerA.restoreOwnership([
      { nativeId: restoredNativeId, ownership: 'managed', nativeState: 'created' },
    ])

    const createdA = await providerA.create({
      requestId: asRequestId('ext01-create-after-restore'),
      initialPrompt: 'second',
    })
    expect(createdA.status).toBe('accepted')
    const newRefA = createdA.data!.sessionRef
    expect(newRefA.nativeId).not.toBe(restoredNativeId)
    expect(newRefA.id).toBe(makeSessionRef(newRefA.providerInstanceId, newRefA.nativeId).id)

    const restoredRefA = makeSessionRef(newRefA.providerInstanceId, restoredNativeId)
    const restoredSnap = await providerA.snapshot(restoredRefA)
    expect(restoredSnap.ref).toEqual(restoredRefA)
    expect((await providerA.history(restoredRefA)).items).toHaveLength(0)

    // Cross-provider ref must be rejected even when nativeId matches
    const createdB = await providerB.create({
      requestId: asRequestId('ext01-create-b'),
      initialPrompt: 'on provider B',
    })
    await expect(providerA.snapshot(createdB.data!.sessionRef)).rejects.toMatchObject({ code: 'NOT_FOUND' })

    // Cursor pagination on discover (2 sessions, limit 1 -> walks cleanly with no repeats)
    const d1 = await providerA.discover({ limit: 1 })
    expect(d1.items).toHaveLength(1)
    expect(d1.nextCursor).toBe('1')
    const d2 = await providerA.discover({ limit: 1, cursor: d1.nextCursor! })
    expect(d2.items).toHaveLength(1)
    expect(d2.nextCursor).toBeUndefined()
    expect(d2.items[0]!.ref.nativeId).not.toBe(d1.items[0]!.ref.nativeId)

    // Explicit limit: 0 violates PageQueryV1 positive-integer contract on both discover and history (Major 2)
    await expect(providerA.discover({ limit: 0 })).rejects.toMatchObject({ code: 'INVALID' })
    await expect(providerA.history(newRefA, { limit: 0, cursor: '0' as Cursor })).rejects.toMatchObject({ code: 'INVALID' })

    // Cursor pagination on history (2 entries, limit 1 -> walks cleanly with no repeats)
    const h1 = await providerA.history(newRefA, { limit: 1 })
    expect(h1.items).toHaveLength(1)
    expect(h1.nextCursor).toBe('1')
    const h2 = await providerA.history(newRefA, { limit: 1, cursor: h1.nextCursor! })
    expect(h2.items).toHaveLength(1)
    expect(h2.nextCursor).toBeUndefined()
    expect(h2.items[0]!.id).not.toBe(h1.items[0]!.id)
  })

  it('rejects incompatible apiRange with UNSUPPORTED (COMP-03 / E07)', () => {
    const { registry } = createContractSessionRegistry('1.0.0')
    const provider = new ExampleRuntimeProvider({ id: 'example:v2-only' })
    const badSpec = buildExampleProviderRegistration(provider, { apiRange: '^2.0.0' })
    expect(() => registry.register('provider', badSpec)).toThrowError(/requires \^2\.0\.0/)
    try {
      registry.register('provider', badSpec)
    } catch (e) {
      expect((e as ConductableErrorV1).code).toBe('UNSUPPORTED')
    }
  })
})

describe('EXT-01 / COMP-03: @conductable/example-policy', () => {
  it('registers AuthorityPolicyV1 via OrganizationRegistryV1, denies restricted actions, defers on pass, and unloads cleanly (Major 1)', () => {
    const { registry, active } = createContractOrganizationRegistry()
    const disposeHandlers: Array<() => void> = []
    const fakeCtx = {
      conductableOrganizationV1: registry,
      effect(factory: () => () => void) {
        disposeHandlers.push(factory())
      },
    }

    applyExamplePolicy(fakeCtx as never, {
      deniedScopes: ['scope:restricted'],
      escalateDuringUtcHours: [22, 6],
    })
    expect(active.size).toBe(1)
    const policy = [...active.values()][0]!

    // Denies restricted scope
    const denied = policy.evaluate({
      actorId: 'human:alice' as ParticipantId,
      action: 'message.send',
      scopeId: 'scope:restricted' as ScopeId,
      isManagerOfTarget: true,
      at: asIsoTimestamp('2027-01-01T12:00:00Z'),
    })
    expect(denied?.effect).toBe('deny')

    // Denies during quiet hours (pending human escalation)
    const quiet = policy.evaluate({
      actorId: 'human:alice' as ParticipantId,
      action: 'decision.approve',
      scopeId: 'scope:open' as ScopeId,
      isManagerOfTarget: true,
      at: asIsoTimestamp('2027-01-01T23:00:00Z'),
    })
    expect(quiet?.effect).toBe('deny')
    expect(quiet?.reason).toMatch(/quiet hours/)

    // Defers (returns undefined, never 'allow') so organization default-deny / grants decide
    const deferred = policy.evaluate({
      actorId: 'human:alice' as ParticipantId,
      action: 'message.send',
      scopeId: 'scope:open' as ScopeId,
      isManagerOfTarget: false,
      at: asIsoTimestamp('2027-01-01T12:00:00Z'),
    })
    expect(deferred).toBeUndefined()

    // Incompatible API range passed to apply() fails with UNSUPPORTED and zero registrations (Major 3)
    const { registry: badReg, active: badActive } = createContractOrganizationRegistry()
    const badCtx = {
      conductableOrganizationV1: Object.assign(badReg, { apiVersion: '1.0.0' }),
      effect() {},
    }
    expect(() => applyExamplePolicy(badCtx as never, { apiRange: '^2.0.0' })).toThrowError(/requires API range/)
    try {
      applyExamplePolicy(badCtx as never, { apiRange: '^2.0.0' })
    } catch (e) {
      expect((e as ConductableErrorV1).code).toBe('UNSUPPORTED')
    }
    expect(badActive.size).toBe(0)
    expect(() => assertPolicyApiCompatibility('2.0.0', EXAMPLE_POLICY_API_RANGE)).toThrowError(/requires API range/)

    // Unload disposes registration cleanly
    for (const fn of disposeHandlers) fn()
    expect(active.size).toBe(0)
    ext01State.externalPolicyVerified = true
    ext01State.zeroCoreImports = checkZeroCoreImports()
    expect(ext01State.zeroCoreImports).toBe(true)
  })

  it('EXT-01 scanner traverses nested src/lib/ directories and rejects relative core imports', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'ext01-nested-lib-'))
    try {
      mkdirSync(join(tmpRoot, 'packages/api-v1'), { recursive: true })
      mkdirSync(join(tmpRoot, 'packages/session/lib'), { recursive: true })
      mkdirSync(join(tmpRoot, 'examples/provider/src/lib'), { recursive: true })
      writeFileSync(
        join(tmpRoot, 'packages/api-v1/package.json'),
        JSON.stringify({ name: '@conductable/api-v1', exports: { '.': './lib/index.js' } }),
      )
      writeFileSync(
        join(tmpRoot, 'packages/session/package.json'),
        JSON.stringify({ name: '@conductable/session' }),
      )
      writeFileSync(
        join(tmpRoot, 'examples/provider/package.json'),
        JSON.stringify({ name: '@conductable/example-provider', dependencies: { '@conductable/api-v1': 'workspace:^' } }),
      )
      writeFileSync(
        join(tmpRoot, 'examples/provider/src/index.ts'),
        `export type { SessionPluginConfig } from './lib/config.js'\n`,
      )
      writeFileSync(
        join(tmpRoot, 'examples/provider/src/lib/config.ts'),
        `export type { SessionPluginConfig } from '../../../../packages/session/lib/index.js'\n`,
      )
      expect(checkZeroCoreImports(tmpRoot, ['examples/provider'])).toBe(false)
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})

describe('EXT-02 / COMP-03: @conductable/example-custom-client', () => {
  it('binds actor from token, reflects command state changes, and rejects spoofed caller identity fields before transport (Major 2)', async () => {
    const fixture = createStatefulRemoteFixture('1.0.0', { 'tok-alice': 'human:alice' })
    const client = new ExampleCustomClient({
      transport: fixture.transport,
      authToken: 'tok-alice',
    })

    // Refuses queries before connect()
    const before = await client.queryState('/decisions')
    expect(before.ok).toBe(false)
    expect(fixture.getCounts().queryCalls).toBe(0)

    const connected = await client.connect()
    expect(connected.ok).toBe(true)
    if (connected.ok) expect(connected.value.principalId).toBe('human:alice')

    // Rejects unexpected/spoofed caller-identity fields (actorId, sender) before transport with zero state mutation (Major 1)
    for (const extraPayload of [
      { action: 'approve', actorId: 'human:bob' },
      { action: 'approve', sender: 'human:bob' },
    ]) {
      const spoofed = await client.submitCommand(
        '/decisions/dec-1/resolve',
        extraPayload as unknown as RemoteCommandPayloadV1,
      )
      expect(spoofed.ok).toBe(false)
      if (!spoofed.ok) expect(spoofed.error.code).toBe('INVALID')
    }
    expect(fixture.getCounts().commandCalls).toBe(0)
    expect(fixture.getCounts().decisionCount).toBe(0)

    // Valid identity-free command mutates state attributed to authenticated principal (human:alice)
    const cmd = await client.submitCommand<DecisionRecord>('/decisions/dec-1/resolve', {
      action: 'approve',
      reason: 'verified',
    })
    expect(cmd.ok).toBe(true)
    if (cmd.ok) {
      expect(cmd.value.status).toBe('approved')
      expect(cmd.value.decidedBy).toBe('human:alice')
    }

    const queried = await client.queryState<{ items: DecisionRecord[] }>('/decisions')
    expect(queried.ok).toBe(true)
    if (queried.ok) {
      expect(queried.value.items).toHaveLength(1)
      expect(queried.value.items[0]?.status).toBe('approved')
      expect(queried.value.items[0]?.decidedBy).toBe('human:alice')
    }
  })

  it('clears negotiated state on failed reconnect and refuses missing/invalid tokens and INCOMPATIBLE_API_VERSION (Major 3 & Minor)', async () => {
    const fixture = createStatefulRemoteFixture('1.0.0', { 'tok-alice': 'human:alice' })

    // 1. Missing token fails closed locally
    const missingTok = new ExampleCustomClient({ transport: fixture.transport, authToken: null })
    const missingRes = await missingTok.connect()
    expect(missingRes.ok).toBe(false)
    if (!missingRes.ok) expect(missingRes.error.code).toBe('FORBIDDEN')

    // 2. Non-empty invalid token reaches remote transport and is refused
    const invalidTok = new ExampleCustomClient({ transport: fixture.transport, authToken: 'tok-invalid' })
    const invalidRes = await invalidTok.connect()
    expect(invalidRes.ok).toBe(false)
    if (!invalidRes.ok) expect(invalidRes.error.code).toBe('FORBIDDEN')

    // 3. Connect at 1.0.0 -> server upgrades to 2.0.0 -> reconnect fails with INCOMPATIBLE_API_VERSION ->
    // stale connection is cleared so subsequent query/command fail with zero transport calls until fresh 1.0.0 connect
    const client = new ExampleCustomClient({ transport: fixture.transport, authToken: 'tok-alice', apiRange: '^1.0.0' })
    expect((await client.connect()).ok).toBe(true)

    fixture.setServerApiVersion('2.0.0')
    const reconnFail = await client.connect()
    expect(reconnFail.ok).toBe(false)
    if (!reconnFail.ok) expect(reconnFail.error.code).toBe('INCOMPATIBLE_API_VERSION')
    expect(client.connection).toBeNull()

    const countsBefore = fixture.getCounts()
    const blockedQuery = await client.queryState('/decisions')
    const blockedCmd = await client.submitCommand('/decisions/dec-2/resolve', { action: 'approve' })
    expect(blockedQuery.ok).toBe(false)
    expect(blockedCmd.ok).toBe(false)
    expect(fixture.getCounts()).toEqual(countsBefore)

    // Fresh compatible handshake restores access
    fixture.setServerApiVersion('1.0.0')
    expect((await client.connect()).ok).toBe(true)
    expect((await client.queryState('/decisions')).ok).toBe(true)
  })

  it('connects ExampleCustomClient to @conductable/ui authorized remote surface, executes command, reads UI projection, and rejects invalid/revoked tokens', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'ext02-ui-surface-'))
    const ctx = new Context()
    const sessFork = ctx.plugin(sessionPlugin, {
      dbPath: join(tmpDir, 'session.sqlite'),
    })
    const orgFork = ctx.plugin(orgPlugin, { dbPath: join(tmpDir, 'org.sqlite') })
    const coordFork = ctx.plugin(coordPlugin, {
      dbPath: join(tmpDir, 'coord.sqlite'),
      decisionDbPath: join(tmpDir, 'decisions.sqlite'),
      verifyNativeRequest: async () => ok(undefined),
    })
    try {
      await sessFork.await()
      await orgFork.await()
      await coordFork.await()

      const access = ctx.get(ACCESS_SERVICE_KEY as never) as unknown as AccessServiceHandle & AccessServiceV1
      const ownerAuth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
      expect(ownerAuth.ok).toBe(true)
      if (!ownerAuth.ok) throw new Error('owner auth failed')
      const owner = ownerAuth.value

      const preview = await owner.organization.query('previewTemplate', {
        templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
      })
      expect(preview.ok).toBe(true)
      if (!preview.ok) throw new Error('preview failed')
      const applied = await owner.organization.command('applyTemplate', {
        requestId: asRequestId('ext02-apply-team'),
        templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
        expectedRevision: preview.value.baseOrganizationRevision,
        planDigest: preview.value.planDigest,
      })
      expect(applied.ok).toBe(true)

      const seed = await owner.organization.command('commit', {
        requestId: asRequestId('ext02-seed-alice'),
        changes: [
          { kind: 'createParticipant', id: 'human:alice', participantKind: 'human', name: 'Alice' },
          { kind: 'grantCapability', principalId: 'human:alice', capability: 'organization.read', scopeId: 'team' },
          { kind: 'grantCapability', principalId: 'human:alice', capability: 'organization.read', scopeId: 'personal' },
          { kind: 'grantCapability', principalId: 'human:alice', capability: 'session.list', scopeId: 'team' },
          { kind: 'grantCapability', principalId: 'human:alice', capability: 'session.list', scopeId: 'personal' },
          { kind: 'grantCapability', principalId: 'human:alice', capability: 'coordination.decision.read', scopeId: 'team' },
          { kind: 'grantCapability', principalId: 'human:alice', capability: 'coordination.decision.respond', scopeId: 'team' },
        ],
      })
      expect(seed.ok).toBe(true)

      const aliceEndpoint = 'ui:ext02-alice' as EndpointRef
      const bind = await owner.organization.command('bindEndpoint', {
        requestId: asRequestId('ext02-bind-alice'),
        participantId: 'human:alice' as ParticipantId,
        endpointRef: aliceEndpoint,
        primary: true,
      })
      expect(bind.ok).toBe(true)

      const coordReg = ctx.get(COORDINATION_SERVICE_KEY as never) as unknown as CoordinationRegistryV1
      coordReg.register('escalationPolicy', {
        id: asEscalationPolicyId('ext02-sec-policy'),
        evaluate: () => ({
          route: [{ stageIndex: 0, approverId: 'human:alice' as ParticipantId, kind: 'human', domain: 'security' }],
          reason: 'route security decisions to human:alice',
        }),
      })

      const decRes = await owner.coordination!.command('requestDecision', {
        requestId: asRequestId('ext02-open-dec'),
        target: makeSessionRef(asProviderInstanceId('dsh:local'), asNativeSessionId('sess-ext02-1')),
        nativeRequestId: 'nr-ext02-1',
        actionDigest: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        sessionGeneration: 1,
        scopeId: 'team' as ScopeId,
        domain: 'security',
        expiresAt: asIsoTimestamp(new Date(Date.now() + 300_000).toISOString()),
      })
      expect(decRes.ok).toBe(true)
      if (!decRes.ok) throw new Error('requestDecision failed')
      const decisionId = decRes.value.decision.id

      const disposeIngress = access.register(
        'ingress',
        createRemoteUiIngressVerifier({
          verifyToken(token) {
            return token === 'tok-alice' ? { endpointRef: aliceEndpoint } : undefined
          },
        }),
      )
      const surface = createUiRemoteSurface({ access })

      try {
        // 1. Authenticated handshake + read-only UI projection + authenticated decision command
        const client = new ExampleCustomClient({ transport: surface, authToken: 'tok-alice' })
        expect((await client.connect()).ok).toBe(true)
        const proj = await client.queryState<UiProjectionSnapshotV1>('/ui/projection')
        expect(proj.ok).toBe(true)
        if (proj.ok) {
          expect(proj.value.apiVersion).toBe(UI_REMOTE_API_VERSION)
          expect(proj.value.mode).toBe('organization')
          expect(proj.value.organization.activeTemplateId).toBe(TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID)
          expect(proj.value.organization.userOverridesPreserved).toBe(true)
        }

        const cmd = await client.submitCommand<{ status: string; decidedBy?: string }>(
          `/decisions/${decisionId}/resolve`,
          {
            action: 'approve',
            reason: 'verified via real UI surface',
          },
        )
        expect(cmd.ok).toBe(true)
        if (cmd.ok) {
          expect(cmd.value.status).toBe('approved')
          expect(cmd.value.decidedBy).toBe('human:alice')
        }

        // 2. Invalid token rejected on real UI surface
        const invalidClient = new ExampleCustomClient({ transport: surface, authToken: 'tok-invalid' })
        const invalidConn = await invalidClient.connect()
        expect(invalidConn.ok).toBe(false)
        if (!invalidConn.ok) expect(invalidConn.error.code).toBe('FORBIDDEN')

        // 3. Post-revocation query AND command rejected on real UI surface with zero side effects
        surface.revokeToken('tok-alice')
        const revokedQuery = await client.queryState('/ui/projection')
        expect(revokedQuery.ok).toBe(false)
        if (!revokedQuery.ok) expect(revokedQuery.error.code).toBe('FORBIDDEN')

        const revokedCmd = await client.submitCommand(`/decisions/${decisionId}/resolve`, { action: 'deny' })
        expect(revokedCmd.ok).toBe(false)
        if (!revokedCmd.ok) expect(revokedCmd.error.code).toBe('FORBIDDEN')

        const persisted = await owner.coordination!.query('getDecision', { decisionId })
        expect(persisted.ok).toBe(true)
        if (persisted.ok) expect(persisted.value.status).toBe('approved')
      } finally {
        surface.dispose()
        disposeIngress()
      }

      ext02State.customClientVerified = true
      ext02State.uiProjectionVerified = true
      ext02State.unauthorizedRejected = true
    } finally {
      await coordFork.dispose()
      await orgFork.dispose()
      await sessFork.dispose()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

afterAll(() => {
  if (process.env['CONDUCTABLE_SKIP_EXT_EVIDENCE'] === '1') return
  const ext01Ok =
    ext01State.externalProviderVerified &&
    ext01State.externalPolicyVerified &&
    ext01State.zeroCoreImports
  emitExtManifest(
    'EXT-01',
    {
      ...ext01State,
      subCriteria: {
        externalProvider: ext01State.externalProviderVerified ? 'PASS' : 'FAIL',
        externalPolicy: ext01State.externalPolicyVerified ? 'PASS' : 'FAIL',
        zeroCoreImports: ext01State.zeroCoreImports ? 'PASS' : 'FAIL',
      },
    },
    ext01Ok,
    ext01Ok
      ? 'Deterministic EXT-01 contract suite verified @conductable/example-provider and @conductable/example-policy over @conductable/api-v1 with architecture-scanned zero core imports.'
      : 'Deterministic EXT-01 contract suite failed; see actual sub-criteria.',
  )
  const ext02Ok =
    ext02State.customClientVerified &&
    ext02State.uiProjectionVerified &&
    ext02State.unauthorizedRejected
  emitExtManifest(
    'EXT-02',
    {
      ...ext02State,
      scopedEventsVerified: false,
      subCriteria: {
        customClient: ext02State.customClientVerified ? 'PASS' : 'FAIL',
        uiProjection: ext02State.uiProjectionVerified ? 'PASS' : 'FAIL',
        unauthorizedRejected: ext02State.unauthorizedRejected ? 'PASS' : 'FAIL',
      },
    },
    ext02Ok,
    ext02Ok
      ? 'Deterministic EXT-02 contract suite verified @conductable/example-custom-client over @conductable/ui authorized remote surface (handshake, read-only UI projection, command, invalid-token and post-revocation rejection; scoped event stream not yet exercised).'
      : 'Deterministic EXT-02 contract suite failed; see actual sub-criteria.',
  )
})
