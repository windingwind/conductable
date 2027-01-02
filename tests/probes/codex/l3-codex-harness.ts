/**
 * Local L3 Codex probe helpers backed by the shared `tests/probes/support` isolation and
 * evidence writer (directive §9).
 *
 * Enforces isolated `CONDUCTABLE_TEST_CODEX_HOME` (never `~/.codex`), checks the pinned
 * `codex-cli 0.180.0` binary and login status, writes uniform redacted evidence bundles via
 * `writeProbeEvidence` to `artifacts/evidence/PROV-02/<timestamp>-<caseId>/`, and spawns
 * isolated Codex App Server processes.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { nowIsoTimestamp } from '../../../packages/api-v1/src/common/index.js'
import {
  asProviderInstanceId,
  type RuntimeEventV1,
} from '../../../packages/api-v1/src/session/index.js'
import {
  encodeWireRequestId,
  mapServerRequestToPending,
} from '../../../packages/provider-codex/src/domain/pending-requests.js'
import type { ServerRequest } from '../../../packages/provider-codex/src/infra/protocol/ServerRequest.js'
import {
  CodexRuntimeProvider,
  spawnCodexAppServer,
  type CodexTransport,
  type TraceFrame,
} from '../../../packages/provider-codex/src/index.js'
import { projectTraceFrame, type RedactionContext } from '../../integration/codex/trace-redactor.js'
import {
  HarnessIsolationError,
  resolveIsolatedHarnessHome,
  writeProbeEvidence,
  type ModelIdentity,
  type WrittenProbeEvidence,
} from '../support/index.js'
import {
  buildIsolatedCodexEnv as buildAllowlistedCodexEnv,
  isReadableDirectory,
} from './codex-env-isolation.mjs'

/**
 * Conventional location of the dedicated test Codex home, shown in NOT_VERIFIED reasons (never
 * `~/.codex`). Probes never fall back to it: `CONDUCTABLE_TEST_CODEX_HOME` must be set explicitly.
 */
export const DEFAULT_TEST_CODEX_HOME = '<workspace>/test-homes/codex'

/** Exact pinned Codex CLI version required for L3 verification. */
export const PINNED_CODEX_VERSION = 'codex-cli 0.180.0'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')

/** Typed error thrown by L3 Codex probes on timeouts or missing invariants. */
export class L3ProbeError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'L3ProbeError'
    this.code = code
  }
}

/** Version metadata captured for every L3 evidence manifest. */
export interface L3VersionInfo {
  readonly node: string
  readonly codex: string | null
  readonly conductableCommit: string
}

/** Result of checking whether the isolated L3 Codex test home is authenticated and ready. */
export type L3PreflightResult =
  | {
      readonly ready: true
      readonly testCodexHome: string
      readonly versions: L3VersionInfo
    }
  | {
      readonly ready: false
      readonly status: 'NOT_VERIFIED'
      readonly testCodexHome: string | null
      readonly reason: string
      readonly versions: L3VersionInfo
    }

/** Input payload for writing an L3 evidence manifest and optional redacted trace. */
export interface L3EvidenceInput {
  readonly caseId: string
  readonly status: 'PASS' | 'FAIL' | 'NOT_VERIFIED'
  /** Affirmative credential status from preflight (`preflight.ready`), never derived from `status`. */
  readonly credentialsPresent: boolean
  readonly command: string
  readonly versions: L3VersionInfo
  readonly testCodexHome: string | null
  readonly expected: Record<string, unknown>
  readonly actual: Record<string, unknown>
  readonly notes: string
  readonly models?: readonly ModelIdentity[]
  readonly rawTraces?: readonly TraceFrame[]
  readonly redactionCtx?: RedactionContext
  readonly rootDir?: string
}

function readGitCommit(): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim()
  } catch {
    return 'unknown'
  }
}

function readCodexVersion(env: NodeJS.ProcessEnv): string | null {
  try {
    return execFileSync('codex', ['--version'], { encoding: 'utf8', env }).trim()
  } catch {
    return null
  }
}

/** Builds a minimal allowlisted child environment pinned to `testCodexHome` without ambient `OPENAI_*`/`CODEX_*` overrides. */
export function buildIsolatedCodexEnv(
  testCodexHome: string,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return buildAllowlistedCodexEnv(testCodexHome, sourceEnv)
}

/** Formats a sanitized invocation command for evidence manifests without leaking host paths. */
export function formatProbeCommand(probeFile: string, testCodexHome: string | null): string {
  return testCodexHome
    ? `CONDUCTABLE_TEST_CODEX_HOME=<TEST_CODEX_HOME> pnpm test:probes ${probeFile}`
    : `pnpm test:probes ${probeFile}`
}

/** Resolves an explicit `CONDUCTABLE_TEST_CODEX_HOME` via shared `tests/probes/support` isolation guards. */
export function resolveDedicatedCodexHome(rawEnv: string | null | undefined): string | null {
  if (rawEnv === null || rawEnv === undefined) return null
  try {
    const res = resolveIsolatedHarnessHome('CONDUCTABLE_TEST_CODEX_HOME', 'codex', {
      CONDUCTABLE_TEST_CODEX_HOME: rawEnv,
    })
    return res.ok ? res.homeDir : null
  } catch (err) {
    if (err instanceof HarnessIsolationError) return null
    throw err
  }
}

/** Verifies dedicated `CONDUCTABLE_TEST_CODEX_HOME`, pinned Codex CLI version, and login state. */
export function checkL3CodexPreflight(
  rawEnv?: string | null,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): L3PreflightResult {
  const effectiveRaw = rawEnv === undefined ? sourceEnv['CONDUCTABLE_TEST_CODEX_HOME'] : rawEnv
  const conductableCommit = readGitCommit()
  const baseVersions: L3VersionInfo = {
    node: process.version,
    codex: null,
    conductableCommit,
  }

  const testCodexHome = resolveDedicatedCodexHome(effectiveRaw)
  if (!testCodexHome) {
    return {
      ready: false,
      status: 'NOT_VERIFIED',
      testCodexHome: null,
      reason: `CONDUCTABLE_TEST_CODEX_HOME is unset or points to ~/.codex (expected ${DEFAULT_TEST_CODEX_HOME})`,
      versions: baseVersions,
    }
  }

  if (!isReadableDirectory(testCodexHome)) {
    return {
      ready: false,
      status: 'NOT_VERIFIED',
      testCodexHome,
      reason: `Dedicated test CODEX_HOME is missing, not a directory, or unreadable: ${testCodexHome}`,
      versions: baseVersions,
    }
  }

  const isolatedEnv = buildIsolatedCodexEnv(testCodexHome, sourceEnv)
  const versions: L3VersionInfo = {
    node: process.version,
    codex: readCodexVersion(isolatedEnv),
    conductableCommit,
  }

  if (versions.codex !== PINNED_CODEX_VERSION) {
    return {
      ready: false,
      status: 'NOT_VERIFIED',
      testCodexHome,
      reason: `Pinned ${PINNED_CODEX_VERSION} required; observed ${versions.codex ?? 'missing'}`,
      versions,
    }
  }

  const login = spawnSync('codex', ['login', 'status'], {
    env: isolatedEnv,
    encoding: 'utf8',
  })
  const loginOutput = `${login.stdout ?? ''}${login.stderr ?? ''}`.trim()
  if (login.status !== 0 || !/logged in/i.test(loginOutput)) {
    return {
      ready: false,
      status: 'NOT_VERIFIED',
      testCodexHome,
      reason: `Dedicated test CODEX_HOME is not logged in (${testCodexHome}); run CODEX_HOME=${testCodexHome} codex login`,
      versions,
    }
  }

  return { ready: true, testCodexHome, versions }
}

/** Result of inspecting a native MCP approval request for argument presence and mapper digest sensitivity. */
export type NativeApprovalBindingCheck =
  | {
      readonly ok: true
      readonly mapperDigestSensitiveToTo: boolean
      readonly mapperDigestSensitiveToBody: boolean
    }
  | {
      readonly ok: false
      readonly reason: string
    }

/**
 * Verifies that the captured native `mcpServer/elicitation/request` frame carries the intended
 * `to` and `body` tool arguments, and runs the original plus single-field variants through
 * `mapServerRequestToPending` under one fixed incarnation to prove the provider mapper retains
 * and hashes both arguments.
 */
export async function verifyNativeApprovalPayloadAndDigest(
  rawTraces: readonly TraceFrame[],
  nativeRequestId: string,
  expectedTo: string,
  expectedBodyFragment: string,
): Promise<NativeApprovalBindingCheck> {
  const match = rawTraces.find((entry) => {
    if (entry.dir !== 'in' || !entry.frame || typeof entry.frame !== 'object') return false
    const frame = entry.frame as Record<string, unknown>
    if (frame['method'] !== 'mcpServer/elicitation/request') return false
    const id = frame['id']
    if (typeof id !== 'number' && typeof id !== 'string') return false
    return encodeWireRequestId(id) === nativeRequestId
  })
  if (!match) return { ok: false, reason: `Native elicitation frame not found for ${nativeRequestId}` }

  const frame = match.frame as Record<string, unknown>
  const params = frame['params'] as Record<string, unknown> | undefined
  const meta = params?.['_meta'] as Record<string, unknown> | undefined
  const toolParams = meta?.['tool_params'] as Record<string, unknown> | undefined
  if (!params || !meta || !toolParams) {
    return { ok: false, reason: 'Native approval payload lacks _meta.tool_params arguments' }
  }
  if (toolParams['to'] !== expectedTo) {
    return { ok: false, reason: `Native approval payload to=${String(toolParams['to'])} does not match ${expectedTo}` }
  }
  if (typeof toolParams['body'] !== 'string' || !toolParams['body'].includes(expectedBodyFragment)) {
    return { ok: false, reason: `Native approval payload body does not contain ${expectedBodyFragment}` }
  }

  const providerId = asProviderInstanceId('codex:l3-binding-check')
  const fixedIncarnation = 'fixed-binding-sensitivity-incarnation'
  const ts = nowIsoTimestamp()
  const baseReq = frame as unknown as ServerRequest
  const mutatedToReq = {
    ...frame,
    params: {
      ...params,
      _meta: { ...meta, tool_params: { ...toolParams, to: `${expectedTo}-other` } },
    },
  } as unknown as ServerRequest
  const mutatedBodyReq = {
    ...frame,
    params: {
      ...params,
      _meta: { ...meta, tool_params: { ...toolParams, body: `${toolParams['body']}-other` } },
    },
  } as unknown as ServerRequest

  const baseDigest = (await mapServerRequestToPending(providerId, 1, baseReq, ts, fixedIncarnation)).pending.actionDigest
  const mutatedToDigest = (await mapServerRequestToPending(providerId, 1, mutatedToReq, ts, fixedIncarnation)).pending.actionDigest
  const mutatedBodyDigest = (await mapServerRequestToPending(providerId, 1, mutatedBodyReq, ts, fixedIncarnation)).pending.actionDigest

  return {
    ok: true,
    mapperDigestSensitiveToTo: mutatedToDigest !== baseDigest,
    mapperDigestSensitiveToBody: mutatedBodyDigest !== baseDigest,
  }
}

/** Extracts unique real model IDs reported in Codex `thread/start` or `thread/resume` responses. */
export function extractReportedCodexModels(rawTraces: readonly TraceFrame[]): readonly ModelIdentity[] {
  const seen = new Set<string>()
  const models: ModelIdentity[] = []
  for (const entry of rawTraces) {
    if (entry.dir !== 'in' || !entry.frame || typeof entry.frame !== 'object') continue
    const result = (entry.frame as Record<string, unknown>)['result']
    if (!result || typeof result !== 'object') continue
    const model = (result as Record<string, unknown>)['model']
    if (typeof model !== 'string') continue
    const trimmed = model.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    models.push({ provider: 'codex', modelId: trimmed, kind: 'real' })
  }
  return models
}

/** Writes `manifest.json` and optional redacted `trace.jsonl` via shared `writeProbeEvidence`. */
export function writeL3Evidence(input: L3EvidenceInput): WrittenProbeEvidence {
  const redactionCtx: RedactionContext = input.redactionCtx ?? { secrets: [] }
  const projectedTrace: Record<string, unknown>[] = []
  if (input.rawTraces && input.rawTraces.length > 0) {
    projectedTrace.push({
      meta: {
        caseId: input.caseId,
        codexVersion: input.versions.codex,
        status: input.status,
      },
    })
    for (const frame of input.rawTraces) {
      const projected = projectTraceFrame(frame, redactionCtx)
      if (projected !== null) projectedTrace.push(projected)
    }
  }

  // Never synthesize credentialsPresent or modelId from status: require affirmative preflight + reported model.
  const credentialsPresent = input.credentialsPresent && input.testCodexHome !== null
  const models = input.models ?? extractReportedCodexModels(input.rawTraces ?? [])
  return writeProbeEvidence({
    requirement: 'R01',
    testId: 'PROV-02',
    caseSlug: input.caseId,
    status: input.status,
    mode: 'real',
    credentialsPresent,
    models,
    command: input.command,
    versions: {
      node: input.versions.node,
      codex: input.versions.codex,
    },
    gitCommit: input.versions.conductableCommit,
    environment: {
      caseId: input.caseId,
      testCodexHome: input.testCodexHome,
    },
    expected: input.expected,
    actual: input.actual,
    notes: input.notes,
    ...(projectedTrace.length > 0 ? { trace: projectedTrace } : {}),
    redaction: { secrets: redactionCtx.secrets },
    ...(input.rootDir !== undefined ? { rootDir: input.rootDir } : {}),
  })
}

/** Awaits the first `RuntimeEventV1` of `kind` satisfying `predicate` within `timeoutMs`. */
export function waitForEvent<K extends RuntimeEventV1['kind']>(
  provider: CodexRuntimeProvider,
  kind: K,
  predicate: (ev: Extract<RuntimeEventV1, { kind: K }>) => boolean = () => true,
  timeoutMs = 90_000,
): Promise<Extract<RuntimeEventV1, { kind: K }>> {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      dispose()
      rejectPromise(new L3ProbeError('EVENT_TIMEOUT', `Timed out waiting for event kind=${kind}`))
    }, timeoutMs)
    const dispose = provider.subscribe((ev) => {
      if (ev.kind !== kind) return
      const typed = ev as Extract<RuntimeEventV1, { kind: K }>
      if (!predicate(typed)) return
      clearTimeout(timer)
      dispose()
      resolvePromise(typed)
    })
  })
}

/** Creates a `CodexRuntimeProvider` pinned to `testCodexHome` with trace capture and transport access. */
export function createIsolatedCodexProvider(options: {
  readonly instanceId: string
  readonly codexVersion: string
  readonly testCodexHome: string
  readonly workDir: string
  readonly logDir: string
  readonly extraArgs?: readonly string[]
}): {
  readonly provider: CodexRuntimeProvider
  readonly rawTraces: TraceFrame[]
  readonly events: RuntimeEventV1[]
  getActiveTransport(): CodexTransport | null
} {
  mkdirSync(options.logDir, { recursive: true })
  const rawTraces: TraceFrame[] = []
  const events: RuntimeEventV1[] = []
  let activeTransport: CodexTransport | null = null

  const provider = new CodexRuntimeProvider({
    providerInstanceId: asProviderInstanceId(options.instanceId),
    runtimeVersion: options.codexVersion,
    defaultCwd: options.workDir,
    createTransport: () => {
      const transport = spawnCodexAppServer({
        cwd: options.workDir,
        args: ['--log-dir', options.logDir, ...(options.extraArgs ?? [])],
        env: buildIsolatedCodexEnv(options.testCodexHome),
      })
      activeTransport = transport
      return transport
    },
    onTrace: (frame) => rawTraces.push(frame),
  })
  provider.subscribe((ev) => events.push(ev))

  return {
    provider,
    rawTraces,
    events,
    getActiveTransport: () => activeTransport,
  }
}
