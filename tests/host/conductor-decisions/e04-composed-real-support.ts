/**
 * Disposable-copy test-home isolation and live-DSH approval-driver support for `e04-composed-real`
 * (`R05 E04`, D309, #215).
 *
 * Security invariants:
 * - Never reads or boots in `~/.dsh`, `~/.codex`, `~/.claude`, or any non-D309 profile.
 * - Never passes `CONDUCTABLE_TEST_DSH_HOME`, `CONDUCTABLE_TEST_CODEX_HOME`, or
 *   `CONDUCTABLE_TEST_CLAUDE_HOME` directly to any CLI or provider subprocess; always clones
 *   minimal auth files into a disposable `0700` directory under `artifacts/tmp/` deleted in `finally`.
 * - Rejects symlinks, equal-or-inside clone paths, and ambient Claude override env vars fail-closed.
 */
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  cloneClaudeAuthToDisposableConfigDir,
  hasClaudeConfigAuth,
} from '../../integration/claude/p0-b-support.mjs'
import {
  createIsolatedDshHost,
  getDshVersion,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import { buildIsolatedCodexEnv, isReadableDirectory } from '../../probes/codex/codex-env-isolation.mjs'
import {
  findAmbientClaudeOverrideVars,
  hasUsableDshCredentials,
} from '../../probes/ring/ring-preflight.js'
import { assertNotOwnerHarnessHome, resolveIsolatedHarnessHome } from '../../probes/support/index.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const TMP_ROOT = join(REPO_ROOT, 'artifacts', 'tmp')
const PROVIDER_DSH_ENTRY_URL = pathToFileURL(
  join(REPO_ROOT, 'packages', 'provider-dsh', 'lib', 'index.js'),
).href

/** Minimal auth/config files cloned from `CONDUCTABLE_TEST_CODEX_HOME` into a disposable `0700` dir. */
export const CODEX_CLONE_FILES = ['auth.json', 'config.toml'] as const

/** Disposable cloned Codex home handle. */
export interface DisposableCodexHome {
  readonly homeDir: string
  readonly env: NodeJS.ProcessEnv
  dispose(): void
}

/** Result of fail-closed preflight across all three D309 test homes. */
export type E04RealPreflightResult =
  | {
      readonly ok: true
      readonly dshHome: string
      readonly codexHome: string
      readonly claudeHome: string
      readonly dshCliPath: string | undefined
      readonly versions: Readonly<Record<string, string | null>>
    }
  | {
      readonly ok: false
      readonly reasons: readonly string[]
      readonly versions: Readonly<Record<string, string | null>>
    }

function ensureScratchParent(parentDir?: string): string {
  const base = parentDir ? resolve(parentDir) : TMP_ROOT
  mkdirSync(base, { recursive: true })
  return base
}

/** Returns true when `codexHome` has a regular non-symlink `auth.json`. */
export function hasUsableCodexAuth(codexHome: string): boolean {
  const resolvedSource = resolve(codexHome)
  if (!isReadableDirectory(resolvedSource)) return false
  const authPath = join(resolvedSource, 'auth.json')
  if (!existsSync(authPath)) return false
  const st = lstatSync(authPath)
  return !st.isSymbolicLink() && st.isFile()
}
function isEqualOrInside(candidate: string, ancestor: string): boolean {
  const c = resolve(candidate)
  const a = resolve(ancestor)
  return c === a || c.startsWith(`${a}${sep}`)
}

/**
 * Clones minimal Codex auth/config files (`auth.json`, `config.toml`) from `sourceCodexHome`
 * into a fresh `0700` disposable directory under `artifacts/tmp/` (`0600` files, symlinks rejected).
 */
export function cloneCodexAuthToDisposableDir(
  sourceCodexHome: string,
  parentDir?: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): DisposableCodexHome {
  const resolvedSource = resolve(sourceCodexHome)
  if (!isReadableDirectory(resolvedSource)) {
    throw new Error('Unreadable source Codex test home')
  }
  const sourceStat = lstatSync(resolvedSource)
  if (sourceStat.isSymbolicLink()) {
    throw new Error('Source Codex test home must not be a symlink')
  }

  const base = ensureScratchParent(parentDir)
  if (isEqualOrInside(base, resolvedSource)) {
    throw new Error('Disposable Codex parent directory must not equal or be inside designated source home')
  }
  const homeDir = mkdtempSync(join(base, 'e04-codex-home-'))
  chmodSync(homeDir, 0o700)
  if (isEqualOrInside(homeDir, resolvedSource)) {
    rmSync(homeDir, { recursive: true, force: true })
    throw new Error('Disposable Codex home must not equal or be inside designated source home')
  }

  try {
    let copiedAny = false
    for (const rel of CODEX_CLONE_FILES) {
      const src = join(resolvedSource, rel)
      if (!existsSync(src)) continue
      const st = lstatSync(src)
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`Refusing non-regular or symlink Codex auth file: ${rel}`)
      }
      const dest = join(homeDir, rel)
      copyFileSync(src, dest)
      chmodSync(dest, 0o600)
      copiedAny = true
    }
    if (!copiedAny) {
      throw new Error('Source Codex test home has no regular auth.json or config.toml')
    }
    const env = buildIsolatedCodexEnv(homeDir, baseEnv)
    return {
      homeDir,
      env,
      dispose() {
        rmSync(homeDir, { recursive: true, force: true })
      },
    }
  } catch (err) {
    rmSync(homeDir, { recursive: true, force: true })
    throw err
  }
}

/**
 * Creates a disposable isolated DSH host under `artifacts/tmp/` and copies `.credentials.yaml`
 * (`0600`, symlinks rejected) from the read-only `sourceDshHome`, using the exact resolved `cliPath`.
 */
export async function prepareDisposableDshHome(
  sourceDshHome: string,
  cliPath?: string,
): Promise<IsolatedDshHost> {
  const resolvedSource = resolve(sourceDshHome)
  const credSrc = join(resolvedSource, '.credentials.yaml')
  if (!existsSync(credSrc)) {
    throw new Error('CONDUCTABLE_TEST_DSH_HOME lacks .credentials.yaml')
  }
  const st = lstatSync(credSrc)
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('CONDUCTABLE_TEST_DSH_HOME/.credentials.yaml must be a regular file')
  }

  const host = await createIsolatedDshHost({
    prefix: 'e04-real-dsh',
    profile: 'web',
    ...(cliPath ? { cliPath } : {}),
  })
  try {
    assertNotOwnerHarnessHome(host.homeDir, 'dsh')
    if (isEqualOrInside(host.homeDir, resolvedSource)) {
      throw new Error('Disposable DSH home must not equal or be inside designated source home')
    }
    const credDest = join(host.homeDir, '.credentials.yaml')
    copyFileSync(credSrc, credDest)
    chmodSync(credDest, 0o600)
    return host
  } catch (err) {
    await host.cleanup().catch(() => undefined)
    throw err
  }
}

function runIsolatedCli(
  cmd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): { readonly status: number | null; readonly stdout: string; readonly out: string } {
  const res = spawnSync(cmd, [...args], { env, encoding: 'utf8', timeout: 15_000 })
  const stdout = (res.stdout ?? '').trim()
  return { status: res.status, stdout, out: `${res.stdout ?? ''}${res.stderr ?? ''}`.trim() }
}

/**
 * Fail-closed preflight for all three D309 test homes (`DSH`, `Codex`, `Claude`).
 *
 * Launches ZERO subprocesses when any designated home is missing, unreadable, or lacks auth files,
 * or when ambient Claude override vars are present. When all three homes exist, CLI checks run
 * strictly against disposable `0700` clones under `artifacts/tmp/` (cleaned up in `finally`).
 */
export function preflightE04RealHomes(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): E04RealPreflightResult {
  const reasons: string[] = []
  const ambientClaude = findAmbientClaudeOverrideVars(sourceEnv)
  if (ambientClaude.length > 0) {
    reasons.push(`Ambient Claude override vars must be unset: ${ambientClaude.join(', ')}`)
  }

  const rawDshHome = sourceEnv['CONDUCTABLE_TEST_DSH_HOME']?.trim() ?? ''
  const dshHome = rawDshHome.length > 0 ? resolve(rawDshHome) : null
  const codexRes = resolveIsolatedHarnessHome('CONDUCTABLE_TEST_CODEX_HOME', 'codex', sourceEnv)
  const claudeRes = resolveIsolatedHarnessHome('CONDUCTABLE_TEST_CLAUDE_HOME', 'claude', sourceEnv)

  if (!dshHome) reasons.push('CONDUCTABLE_TEST_DSH_HOME is not set')
  else if (!isReadableDirectory(dshHome)) reasons.push('Unreadable CONDUCTABLE_TEST_DSH_HOME')
  if (!codexRes.ok) reasons.push(codexRes.reason)
  else if (!isReadableDirectory(codexRes.homeDir)) reasons.push('Unreadable CONDUCTABLE_TEST_CODEX_HOME')
  if (!claudeRes.ok) reasons.push(claudeRes.reason)
  else if (!isReadableDirectory(claudeRes.homeDir)) reasons.push('Unreadable CONDUCTABLE_TEST_CLAUDE_HOME')

  if (reasons.length > 0 || !dshHome || !codexRes.ok || !claudeRes.ok) {
    return { ok: false, reasons, versions: { dsh: null, codex: null, claude: null } }
  }

  if (!hasUsableDshCredentials(dshHome)) {
    reasons.push('CONDUCTABLE_TEST_DSH_HOME lacks usable .credentials.yaml')
  }
  if (!hasUsableCodexAuth(codexRes.homeDir)) {
    reasons.push('CONDUCTABLE_TEST_CODEX_HOME has no regular auth.json or config.toml')
  }
  if (!hasClaudeConfigAuth(claudeRes.homeDir)) {
    reasons.push('CONDUCTABLE_TEST_CLAUDE_HOME has no usable auth credentials')
  }
  if (reasons.length > 0) {
    return { ok: false, reasons, versions: { dsh: null, codex: null, claude: null } }
  }

  const dshCliPath = sourceEnv['DSH_CLI']?.trim() || undefined
  let dshVersion: string | null = null
  try {
    dshVersion = getDshVersion(dshCliPath)
  } catch {
    reasons.push('DSH CLI version check failed')
  }

  let codexVersion: string | null = null
  let claudeVersion: string | null = null
  let clonedCodex: DisposableCodexHome | null = null
  let clonedClaude: { readonly configDir: string; dispose(): void } | null = null

  try {
    clonedCodex = cloneCodexAuthToDisposableDir(codexRes.homeDir, undefined, sourceEnv)
    const codexVerRes = runIsolatedCli('codex', ['--version'], clonedCodex.env)
    codexVersion =
      codexVerRes.status === 0 && codexVerRes.out
        ? (codexVerRes.out.split(/\r?\n/)[0] ?? null)
        : null
    if (!codexVersion) {
      reasons.push('codex CLI unavailable in isolated env')
    } else {
      const loginRes = runIsolatedCli('codex', ['login', 'status'], clonedCodex.env)
      if (loginRes.status !== 0 || !/logged in/i.test(loginRes.out)) {
        reasons.push('CONDUCTABLE_TEST_CODEX_HOME is not logged in')
      }
    }

    const claudeClone = cloneClaudeAuthToDisposableConfigDir(claudeRes.homeDir, TMP_ROOT, sourceEnv)
    clonedClaude = claudeClone
    const claudeEnv: NodeJS.ProcessEnv = {
      PATH: sourceEnv['PATH'] ?? '/usr/bin:/bin',
      HOME: sourceEnv['HOME'] ?? claudeClone.configDir,
      ...(sourceEnv['USER'] ? { USER: sourceEnv['USER'] } : {}),
      ...(sourceEnv['LOGNAME'] ? { LOGNAME: sourceEnv['LOGNAME'] } : {}),
      ...(sourceEnv['TMPDIR'] ? { TMPDIR: sourceEnv['TMPDIR'] } : {}),
      ...(sourceEnv['LANG'] ? { LANG: sourceEnv['LANG'] } : {}),
      CLAUDE_CONFIG_DIR: claudeClone.configDir,
    }
    const claudeVerRes = runIsolatedCli('claude', ['--version'], claudeEnv)
    claudeVersion =
      claudeVerRes.status === 0 && claudeVerRes.out
        ? (claudeVerRes.out.split(/\r?\n/)[0] ?? null)
        : null
    if (!claudeVersion) {
      reasons.push('claude CLI unavailable in isolated env')
    }
  } catch (err) {
    reasons.push(err instanceof Error ? err.message : String(err))
  } finally {
    clonedCodex?.dispose()
    clonedClaude?.dispose()
  }

  const versions = { dsh: dshVersion, codex: codexVersion, claude: claudeVersion }
  if (reasons.length > 0) return { ok: false, reasons, versions }
  return {
    ok: true,
    dshHome,
    codexHome: codexRes.homeDir,
    claudeHome: claudeRes.homeDir,
    dshCliPath,
    versions,
  }
}

/**
 * Writes the ESM Cordis driver plugin for the disposable live DSH host.
 *
 * Selects a real model from `ctx.llm.listModels('deepseek-account')` (matching
 * `tests/probes/dsh/l3-dsh-real-model.test.ts`), fails closed before any `provider.create()` or
 * live turn when no default provider/model is available, passes `defaultLlmProvider` and
 * `defaultLlmModel` to `createDshRuntimeProvider(...)`, gates `e04_real_approval_tool` via
 * `tools/pre-execute` (`{ kind: 'ask' }`), and waits for correlated `command.settled` on `/resolve`.
 */
export function writeDshLiveApprovalPlugin(pluginPath: string): void {
  const src = `
import { createServer } from 'node:http'
import { writeFileSync } from 'node:fs'
import { createCordisDshHostPort, createDshRuntimeProvider } from ${JSON.stringify(PROVIDER_DSH_ENTRY_URL)}

export const name = 'conductable-e04-real-dsh-driver'
export const inject = ['agents', 'sessions', 'sessionPersistence', 'llm', 'tools', 'approval']

const LLM_PROVIDER = 'deepseek-account'

async function readJson(req) {
  const chunks = []
  for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c)
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  return raw ? JSON.parse(raw) : {}
}

async function selectRealModel(ctx) {
  if (typeof ctx?.llm?.listModels !== 'function') return null
  const parsedAttempts = Number.parseInt(process.env.E04_DSH_MODEL_POLL_ATTEMPTS ?? '40', 10)
  const parsedInterval = Number.parseInt(process.env.E04_DSH_MODEL_POLL_INTERVAL_MS ?? '250', 10)
  const maxAttempts = Number.isFinite(parsedAttempts) && parsedAttempts > 0 ? parsedAttempts : 40
  const intervalMs = Number.isFinite(parsedInterval) && parsedInterval >= 0 ? parsedInterval : 250
  let models = []
  for (let i = 0; i < maxAttempts; i++) {
    const listed = await ctx.llm.listModels(LLM_PROVIDER)
    models = Array.isArray(listed) ? listed : []
    if (models.length > 0) break
    if (i + 1 < maxAttempts && intervalMs > 0) {
      await new Promise((r) => setTimeout(r, intervalMs))
    }
  }
  const chosen = models.find((m) => m && m.id === 'deepseek-flash') ?? models[0] ?? null
  return chosen && typeof chosen.id === 'string' && chosen.id.trim().length > 0 ? chosen : null
}

export function apply(ctx) {
  const readyFile = process.env.E04_DSH_READY_FILE
  const token = process.env.E04_DSH_TOKEN
  const callbackUrl = process.env.E04_DSH_CALLBACK_URL
  if (!readyFile || !token || !callbackUrl) return

  let executed = 0
  const disposeTool = ctx.tools.register({
    name: 'e04_real_approval_tool',
    description: 'Records an approved E04 marker string after native DSH tools/pre-execute approval.',
    parameters: {
      type: 'object',
      properties: { marker: { type: 'string' } },
      required: ['marker'],
    },
    output: {
      schema: {
        type: 'object',
        properties: { outcome: { type: 'string' }, marker: { type: 'string' } },
        required: ['outcome', 'marker'],
      },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value) }]
      },
    },
    async execute(args) {
      const marker = String(args?.marker ?? '')
      executed += 1
      return { outcome: 'executed', marker }
    },
  })

  const disposePre = ctx.on('tools/pre-execute', (exec, next) => {
    if (exec?.name === 'e04_real_approval_tool') {
      return { kind: 'ask', reason: 'Execute E04 real approval tool' }
    }
    return next()
  }, { prepend: true })

  const pickNonEmpty = (value) =>
    typeof value === 'string' && value.trim().length > 0 ? value.trim() : null

  const getSessionEvents = (live) =>
    typeof live?.session?.snapshotEvents === 'function'
      ? live.session.snapshotEvents()
      : Array.isArray(live?.session?.events)
        ? live.session.events
        : []

  // Only the model recorded on an assistant reply counts as observed; outgoing request headers
  // and agent/session configuration are reported separately so requested config is never
  // mistaken for an observed live model response.
  const readObservedReplyModel = (nativeId) => {
    const live = ctx.agents.get(nativeId)
    if (!live) return null
    const rawEvents = getSessionEvents(live)
    for (let i = rawEvents.length - 1; i >= 0; i--) {
      const ev = rawEvents[i]
      if (!ev || typeof ev !== 'object') continue
      if (ev.type === 'assistant/message') {
        const m = pickNonEmpty(ev.data?.message?.source?.model)
        if (m) return m
      }
    }
    return null
  }

  const readRequestModelHeader = (nativeId) => {
    const live = ctx.agents.get(nativeId)
    if (!live) return null
    const rawEvents = getSessionEvents(live)
    for (let i = rawEvents.length - 1; i >= 0; i--) {
      const ev = rawEvents[i]
      if (!ev || typeof ev !== 'object') continue
      if (ev.type === 'request/header') {
        const m = pickNonEmpty(ev.data?.header?.model)
        if (m) return m
      }
    }
    return null
  }

  const readConfiguredModel = (nativeId) => {
    const live = ctx.agents.get(nativeId)
    if (!live) return null
    const fromAgentModel =
      typeof live?.model?.current === 'function'
        ? pickNonEmpty(live.model.current()?.model)
        : null
    if (fromAgentModel) return fromAgentModel
    return (
      pickNonEmpty(live?.model) ??
      pickNonEmpty(live?.options?.model) ??
      pickNonEmpty(live?.session?.model) ??
      null
    )
  }

  let provider = null
  let sessionRef = null
  let selectedModelId = null
  let unsub = null
  let server = null
  let disposed = false

  const waitForSettled = (requestId, timeoutMs = 30_000) =>
    new Promise((resolveWait, rejectWait) => {
      const timer = setTimeout(() => {
        off()
        rejectWait(new Error('timed out waiting for command.settled ' + requestId))
      }, timeoutMs)
      const off = provider.subscribe((ev) => {
        if (ev.kind === 'command.settled' && ev.requestId === requestId) {
          clearTimeout(timer)
          off()
          resolveWait(ev)
        }
      })
    })

  void (async () => {
    try {
      const chosen = await selectRealModel(ctx)
      if (disposed) return
      if (!chosen) {
        throw new Error('No real DSH model available for provider ' + LLM_PROVIDER)
      }
      selectedModelId = chosen.id.trim()
      provider = createDshRuntimeProvider(createCordisDshHostPort(ctx), {
        providerInstanceId: 'dsh:e04-real',
        defaultLlmProvider: LLM_PROVIDER,
        defaultLlmModel: selectedModelId,
      })

      unsub = provider.subscribe((ev) => {
        if (
          ev.kind === 'request.opened' ||
          ev.kind === 'request.closed' ||
          ev.kind === 'command.settled' ||
          ev.kind === 'turn.completed'
        ) {
          void fetch(callbackUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
            body: JSON.stringify({ event: ev, executed }),
          }).catch(() => undefined)
        }
      })

      const createReceipt = await provider.create({ requestId: 'e04-dsh-create', title: 'e04-real-dsh' })
      if (disposed) return
      if (createReceipt.status !== 'accepted' || !createReceipt.data?.sessionRef) {
        throw new Error('DSH provider.create failed: ' + JSON.stringify(createReceipt))
      }
      sessionRef = createReceipt.data.sessionRef
      const observedModelId = readObservedReplyModel(sessionRef.nativeId)
      const requestModelHeader = readRequestModelHeader(sessionRef.nativeId)
      const configuredModelId = readConfiguredModel(sessionRef.nativeId)

      server = createServer(async (req, res) => {
        if (req.headers.authorization !== 'Bearer ' + token) {
          res.writeHead(403).end()
          return
        }
        try {
          const body = await readJson(req)
          if (req.url === '/send' && req.method === 'POST') {
            const receipt = await provider.execute(sessionRef, {
              kind: 'send',
              requestId: body.requestId,
              content: body.content,
            })
            const status = receipt.status === 'rejected' ? 409 : 200
            res.writeHead(status, { 'content-type': 'application/json' }).end(
              JSON.stringify({ ok: receipt.status !== 'rejected', receipt }),
            )
            return
          }
          if (req.url === '/resolve' && req.method === 'POST') {
            const settledPromise = waitForSettled(body.requestId)
            const receipt = await provider.execute(sessionRef, {
              kind: 'resolveRequest',
              requestId: body.requestId,
              nativeRequestId: body.nativeRequestId,
              actionDigest: body.actionDigest,
              generation: body.generation,
              decision: body.decision,
            })
            if (receipt.status === 'rejected') {
              settledPromise.catch(() => undefined)
              res.writeHead(409, { 'content-type': 'application/json' }).end(
                JSON.stringify({ ok: false, state: 'rejected', receipt, error: receipt.error }),
              )
              return
            }
            if (receipt.status === 'in-doubt') {
              settledPromise.catch(() => undefined)
              res.writeHead(200, { 'content-type': 'application/json' }).end(
                JSON.stringify({ ok: true, state: 'in-doubt', receipt, executed }),
              )
              return
            }
            const settled = await settledPromise
            if (settled.outcome === 'failed') {
              res.writeHead(409, { 'content-type': 'application/json' }).end(
                JSON.stringify({ ok: false, state: 'failed', receipt, error: settled.error }),
              )
              return
            }
            const state = settled.outcome === 'completed' ? 'completed' : 'in-doubt'
            res.writeHead(200, { 'content-type': 'application/json' }).end(
              JSON.stringify({ ok: true, state, receipt, executed }),
            )
            return
          }
          if (req.url === '/snapshot' && req.method === 'GET') {
            const snap = await provider.snapshot(sessionRef)
            res.writeHead(200, { 'content-type': 'application/json' }).end(
              JSON.stringify({
                ok: true,
                snapshot: snap,
                observedModelId: readObservedReplyModel(sessionRef.nativeId),
                requestModelHeader: readRequestModelHeader(sessionRef.nativeId),
                configuredModelId: readConfiguredModel(sessionRef.nativeId),
                requestedModelId: selectedModelId,
                executed,
              }),
            )
            return
          }
          res.writeHead(404).end()
        } catch (err) {
          res.writeHead(500, { 'content-type': 'application/json' }).end(
            JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
          )
        }
      })

      await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
      const addr = server.address()
      writeFileSync(
        readyFile,
        JSON.stringify({
          ok: true,
          port: addr.port,
          sessionRef,
          observedModelId,
          requestModelHeader,
          configuredModelId,
          requestedModelId: selectedModelId,
        }),
        'utf8',
      )
    } catch (err) {
      writeFileSync(
        readyFile,
        JSON.stringify({ ok: false, error: err instanceof Error ? err.message : JSON.stringify(err) }),
        'utf8',
      )
    }
  })()

  ctx.on('dispose', () => {
    disposed = true
    if (typeof unsub === 'function') unsub()
    if (typeof disposePre === 'function') disposePre()
    if (typeof disposeTool === 'function') disposeTool()
    server?.close()
  })
}
`
  writeFileSync(pluginPath, src, 'utf8')
}
