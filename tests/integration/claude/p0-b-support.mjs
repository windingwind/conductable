/**
 * Shared runtime helpers for P0-B Claude Code real probes.
 *
 * Isolates SDK loading, environment setup, strict allowlist trace projection, credential
 * redaction, and staged trace writing (ignored artifacts/tmp by default; promoted on request).
 */
import { createRequire } from 'node:module'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonicalActionDigest } from './p0-b-policy.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
/** Absolute repository root for resolving workspace packages and trace output paths. */
export const REPO_ROOT = resolve(HERE, '../../..')
/** Tracked fixture directory for promoted, verified, redacted P0-B JSONL traces. */
export const PROMOTED_TRACE_DIR = join(REPO_ROOT, 'fixtures/traces/claude/0.3.358')
/** Disposable temp workspace root under artifacts/tmp/ (never ~/.dsh). */
export const TMP_ROOT = join(REPO_ROOT, 'artifacts/tmp/p0-b-claude')
/** Default gitignored trace output directory for ad-hoc probe runs. */
export const STAGED_TRACE_DIR = join(TMP_ROOT, 'traces')

const HOME = homedir()
/** Model used for real P0-B probe turns (overridable via CONDUCTABLE_CLAUDE_PROBE_MODEL). */
export const PROBE_MODEL = process.env.CONDUCTABLE_CLAUDE_PROBE_MODEL || 'claude-haiku-4-5-20251001'

/** Load the exact-pinned Claude Agent SDK and zod from @conductable/provider-claude. */
export async function loadPinnedSdk() {
  const req = createRequire(join(REPO_ROOT, 'packages/provider-claude/package.json'))
  const sdk = await import(req.resolve('@anthropic-ai/claude-agent-sdk'))
  const { z } = await import(req.resolve('zod'))
  return { sdk, z }
}

function hasNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function isRegularFile(filePath) {
  try {
    return lstatSync(filePath).isFile()
  } catch {
    return false
  }
}

function hasValidCredentialsJson(filePath) {
  if (!isRegularFile(filePath)) return false
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    for (const key of ['accessToken', 'apiKey', 'token', 'oauthToken']) {
      if (hasNonEmptyString(parsed[key])) return true
    }
    const oauth = parsed['claudeAiOauth']
    if (oauth !== null && typeof oauth === 'object' && !Array.isArray(oauth)) {
      if (hasNonEmptyString(oauth['accessToken']) || hasNonEmptyString(oauth['refreshToken'])) return true
    }
  } catch {
    return false
  }
  return false
}

/** Returns true only when `configDir` contains actual regular-file Claude auth configuration (never symlinks or `{}`). */
export function hasClaudeConfigAuth(configDir) {
  if (!hasNonEmptyString(configDir) || !existsSync(configDir)) return false
  for (const credFile of ['.credentials.json', 'credentials.json']) {
    if (hasValidCredentialsJson(join(configDir, credFile))) return true
  }
  const settingsPath = join(configDir, 'settings.json')
  if (!isRegularFile(settingsPath)) return false
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    if (hasNonEmptyString(parsed['apiKeyHelper'])) return true
    const env = parsed['env']
    if (env !== null && typeof env === 'object') {
      if (hasNonEmptyString(env['ANTHROPIC_API_KEY']) || hasNonEmptyString(env['ANTHROPIC_AUTH_TOKEN'])) {
        return true
      }
    }
  } catch {
    return false
  }
  return false
}

/** Auth/settings filenames copied from a designated Claude test home into a disposable dir. */
export const CLAUDE_AUTH_FILES = Object.freeze([
  '.credentials.json',
  'credentials.json',
  'settings.json',
  '.claude.json',
])

function canonicalPath(targetPath) {
  let current = resolve(targetPath)
  const tail = []
  while (true) {
    try {
      const real = realpathSync(current)
      return tail.length > 0 ? join(real, ...tail.toReversed()) : real
    } catch {
      const parent = dirname(current)
      if (parent === current) return resolve(targetPath)
      tail.push(current.slice(parent.length).replace(/^[/\\]+/, ''))
      current = parent
    }
  }
}

function isPathEqualOrInside(parentDir, targetPath) {
  const rel = relative(canonicalPath(parentDir), canonicalPath(targetPath))
  if (rel === '') return true
  if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')) return false
  return !isAbsolute(rel)
}

/**
 * Throws if `configDir` resolves to `CONDUCTABLE_TEST_CLAUDE_HOME` itself (or any path inside it).
 * Live Claude probes must never point `CLAUDE_CONFIG_DIR` directly at the designated test home.
 */
export function assertNotDesignatedClaudeTestHome(configDir, baseEnv = process.env) {
  const designated = typeof baseEnv.CONDUCTABLE_TEST_CLAUDE_HOME === 'string'
    ? baseEnv.CONDUCTABLE_TEST_CLAUDE_HOME.trim()
    : ''
  if (!designated) return
  if (isPathEqualOrInside(designated, configDir)) {
    throw new Error(
      'Refusing to run Claude with CLAUDE_CONFIG_DIR pointing at CONDUCTABLE_TEST_CLAUDE_HOME; clone auth files into a disposable 0700 directory under artifacts/tmp instead.',
    )
  }
}

/**
 * Copies only regular auth/settings files from `sourceConfigDir` into a fresh mode-0700 disposable
 * directory under `artifacts/tmp` (`parentDir`). Rejects equal/nested destinations BEFORE creating
 * any directory, cleans up on any setup error, verifies the clone is authenticated, and never
 * writes back to `sourceConfigDir`. Call `dispose()` in `finally` to delete the disposable dir.
 */
export function cloneClaudeAuthToDisposableConfigDir(
  sourceConfigDir,
  parentDir = join(TMP_ROOT, 'disposable-config'),
  baseEnv = process.env,
) {
  const src = resolve(sourceConfigDir)
  if (!hasClaudeConfigAuth(src)) {
    throw new Error('Source Claude config dir does not contain valid regular-file Claude auth configuration.')
  }
  if (isPathEqualOrInside(src, parentDir)) {
    throw new Error(
      'Refusing to create disposable Claude config dir inside source CONDUCTABLE_TEST_CLAUDE_HOME.',
    )
  }
  assertNotDesignatedClaudeTestHome(parentDir, baseEnv)

  mkdirSync(parentDir, { recursive: true })
  const dir = mkdtempSync(join(parentDir, 'claude-run-'))
  try {
    chmodSync(dir, 0o700)
    if (isPathEqualOrInside(src, dir)) {
      throw new Error('Disposable Claude config dir must not equal or nest inside source config dir.')
    }
    assertNotDesignatedClaudeTestHome(dir, baseEnv)

    for (const filename of CLAUDE_AUTH_FILES) {
      const srcFile = join(src, filename)
      if (!isRegularFile(srcFile)) continue
      const destFile = join(dir, filename)
      copyFileSync(srcFile, destFile)
      chmodSync(destFile, 0o600)
    }
    if (!hasClaudeConfigAuth(dir)) {
      throw new Error('Cloned disposable Claude config dir did not contain valid regular-file auth configuration.')
    }
  } catch (err) {
    rmSync(dir, { recursive: true, force: true })
    throw err
  }

  let disposed = false
  return {
    configDir: dir,
    dispose() {
      if (disposed) return
      disposed = true
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** Creates an isolated mode-0700 writable config directory for API-key-only runs (never under HOME). */
export function createEphemeralClaudeConfigDir(parentDir = join(TMP_ROOT, 'ephemeral-config')) {
  mkdirSync(parentDir, { recursive: true })
  const dir = mkdtempSync(join(parentDir, 'claude-cfg-'))
  chmodSync(dir, 0o700)
  return dir
}

/**
 * Resolves live Claude credentials strictly from `CONDUCTABLE_TEST_CLAUDE_HOME`.
 * Ignores ambient `CLAUDE_CONFIG_DIR` and `ANTHROPIC_API_KEY` entirely and never derives a path under HOME.
 */
export function resolveClaudeLiveCredentials(baseEnv = process.env) {
  const designated = typeof baseEnv.CONDUCTABLE_TEST_CLAUDE_HOME === 'string'
    ? baseEnv.CONDUCTABLE_TEST_CLAUDE_HOME.trim()
    : ''
  if (!designated) {
    return {
      hasCredentials: false,
      configDir: null,
      authMode: 'none',
      reason: 'Set CONDUCTABLE_TEST_CLAUDE_HOME to a dedicated authenticated Claude config dir (ambient CLAUDE_CONFIG_DIR and ANTHROPIC_API_KEY are ignored).',
    }
  }
  const resolvedDir = resolve(designated)
  if (!hasClaudeConfigAuth(resolvedDir)) {
    return {
      hasCredentials: false,
      configDir: null,
      authMode: 'none',
      reason: 'CONDUCTABLE_TEST_CLAUDE_HOME does not contain valid Claude auth configuration; set CONDUCTABLE_TEST_CLAUDE_HOME to a dedicated authenticated Claude config dir.',
    }
  }
  return {
    hasCredentials: true,
    configDir: resolvedDir,
    authMode: 'config-dir',
    reason: null,
  }
}

/** Removes every ambient `ANTHROPIC_*` variable from `targetEnv` in place. */
export function stripAmbientAnthropicEnv(targetEnv) {
  for (const key of Object.keys(targetEnv)) {
    if (key.startsWith('ANTHROPIC_')) {
      delete targetEnv[key]
    }
  }
  return targetEnv
}

/**
 * Temporarily scopes `process.env` to `configDir` while stripping every ambient `ANTHROPIC_*`
 * variable so in-process SDK transports (`buildSubprocessEnv`) never inherit ambient credentials
 * or custom endpoints. Refuses to point `CLAUDE_CONFIG_DIR` directly at `CONDUCTABLE_TEST_CLAUDE_HOME`.
 * Call the returned disposer in `finally` to restore `process.env`.
 */
export function applyIsolatedClaudeProcessEnv(configDir, baseEnv = process.env) {
  assertNotDesignatedClaudeTestHome(configDir, baseEnv)
  const saved = new Map()
  saved.set('CLAUDE_CONFIG_DIR', process.env.CLAUDE_CONFIG_DIR)
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('ANTHROPIC_')) {
      saved.set(key, process.env[key])
      delete process.env[key]
    }
  }
  process.env.CLAUDE_CONFIG_DIR = configDir
  let restored = false
  return () => {
    if (restored) return
    restored = true
    for (const [key, value] of saved.entries()) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

/**
 * Clones auth files from `CONDUCTABLE_TEST_CLAUDE_HOME` into a disposable mode-0700 config dir
 * under `artifacts/tmp` and returns `{ env, configDir, dispose }`. Strips every ambient
 * `ANTHROPIC_*` variable and never sets `CLAUDE_CONFIG_DIR` to `CONDUCTABLE_TEST_CLAUDE_HOME`.
 */
export function prepareDisposableProbeEnv(baseEnv = process.env) {
  const auth = resolveClaudeLiveCredentials(baseEnv)
  if (!auth.hasCredentials || !auth.configDir) {
    throw new Error(auth.reason ?? 'Set CONDUCTABLE_TEST_CLAUDE_HOME to a dedicated authenticated Claude config dir.')
  }
  const cloned = cloneClaudeAuthToDisposableConfigDir(auth.configDir, undefined, baseEnv)
  const env = stripAmbientAnthropicEnv({ ...baseEnv })
  env.CLAUDE_CONFIG_DIR = cloned.configDir
  return { env, configDir: cloned.configDir, dispose: cloned.dispose }
}

/**
 * Build child subprocess env strictly from a disposable clone of `CONDUCTABLE_TEST_CLAUDE_HOME`.
 * Strips every ambient `ANTHROPIC_*` variable and never points `CLAUDE_CONFIG_DIR` at the test home.
 */
export function prepareProbeEnv(baseEnv = process.env) {
  const prepared = prepareDisposableProbeEnv(baseEnv)
  process.once('exit', prepared.dispose)
  return prepared.env
}

/**
 * Runs an async P0-B probe entry point under an isolated `process.env` scoped to a disposable
 * mode-0700 clone of `CONDUCTABLE_TEST_CLAUDE_HOME` (stripping every ambient `ANTHROPIC_*`
 * variable), restoring `process.env` and deleting the disposable dir in `finally`.
 */
export async function withIsolatedP0bEnv(fn) {
  const prepared = prepareDisposableProbeEnv()
  const restore = applyIsolatedClaudeProcessEnv(prepared.configDir)
  try {
    return await fn(prepared.env)
  } finally {
    restore()
    prepared.dispose()
  }
}

/** Recursively redact paths, emails, Bearer tokens, API keys, and secret fields. */
export function redactValue(value, extraPaths = []) {
  if (typeof value === 'string') return redactString(value, extraPaths)
  if (Array.isArray(value)) return value.map((item) => redactValue(item, extraPaths))
  if (!value || typeof value !== 'object') return value
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    const isSecret = k !== 'apiKeySource' && /token|secret|apikey|api_key|authorization|password|cookie/i.test(k)
    out[k] = isSecret ? '<REDACTED>' : redactValue(v, extraPaths)
  }
  return out
}

function redactString(input, extraPaths) {
  let out = input
  for (const target of extraPaths) {
    if (target) out = out.split(target).join('<REDACTED_PATH>')
  }
  return out
    .split(HOME)
    .join('<HOME>')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <REDACTED>')
    .replace(/\bAuthorization\s*:\s*\S+(?:\s+\S+)?/gi, 'Authorization: <REDACTED>')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<REDACTED_EMAIL>')
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, '<REDACTED_KEY>')
}

/** Allowlisted projection of an SDK stream message (omits raw tool inputs and raw diagnostics). */
export function summarizeMessage(msg) {
  const base = { type: msg.type, subtype: msg.subtype, session_id: msg.session_id, uuid: msg.uuid }
  if (msg.type === 'system' && msg.subtype === 'init') return summarizeInit(base, msg)
  if (msg.type === 'assistant') return { ...base, content: summarizeBlocks(msg.message?.content) }
  if (msg.type === 'user') return { ...base, content: summarizeUserContent(msg.message?.content) }
  if (msg.type === 'result') return summarizeResult(base, msg)
  return base
}

function summarizeInit(base, msg) {
  const tools = Array.isArray(msg.tools) ? msg.tools : []
  const servers = Array.isArray(msg.mcp_servers)
    ? msg.mcp_servers.map((s) => ({ name: s.name, status: s.status, source: s.source }))
    : []
  return {
    ...base,
    model: msg.model,
    apiKeySource: msg.apiKeySource,
    permissionMode: msg.permissionMode,
    claude_code_version: msg.claude_code_version,
    mcp_servers: servers,
    tool_count: tools.length,
    has_conductable_ping: tools.includes('mcp__conductable__conductable_ping'),
  }
}

function summarizeBlocks(content) {
  if (!Array.isArray(content)) return []
  return content.map((b) => {
    if (b.type === 'text') return { type: 'text', text: String(b.text ?? '').slice(0, 240) }
    if (b.type === 'tool_use') {
      return {
        type: 'tool_use',
        id: b.id,
        name: b.name,
        inputDigest: canonicalActionDigest(b.name, b.input ?? {}),
      }
    }
    return { type: b.type }
  })
}

function summarizeUserContent(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content.slice(0, 240) }]
  if (!Array.isArray(content)) return []
  return content.map((b) => {
    if (typeof b === 'string') return { type: 'text', text: b.slice(0, 240) }
    if (b.type !== 'tool_result') return { type: b.type }
    return { type: 'tool_result', tool_use_id: b.tool_use_id, is_error: Boolean(b.is_error) }
  })
}

function summarizeResult(base, msg) {
  const deferred = msg.deferred_tool_use
  return {
    ...base,
    is_error: Boolean(msg.is_error),
    num_turns: msg.num_turns,
    stop_reason: msg.stop_reason,
    terminal_reason: msg.terminal_reason,
    resultSummary: typeof msg.result === 'string' ? msg.result.slice(0, 240) : '',
    ...(deferred
      ? {
          deferred_tool_use: {
            id: deferred.id,
            name: deferred.name,
            inputDigest: canonicalActionDigest(deferred.name, deferred.input ?? {}),
          },
        }
      : {}),
  }
}

/** Write redacted JSONL trace to staged artifacts/tmp (or tracked fixtures when promoted). */
export function writeTrace(filename, events, redactPaths, promote = false) {
  const dir = promote ? PROMOTED_TRACE_DIR : STAGED_TRACE_DIR
  mkdirSync(dir, { recursive: true })
  const outPath = join(dir, filename)
  const body = events.map((e) => JSON.stringify(redactValue(e, redactPaths))).join('\n') + '\n'
  writeFileSync(outPath, body, 'utf8')
  return outPath
}

/** Emit a line to stdout without using console.log (oxlint no-console). */
export function writeLine(line) {
  process.stdout.write(`${line}\n`)
}
