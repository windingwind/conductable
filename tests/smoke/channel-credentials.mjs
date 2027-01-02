#!/usr/bin/env node
/**
 * Owner-run interactive CLI to store channel smoke credentials without any agent seeing secrets
 * (ADR-0013, R06, D315/D316).
 *
 * Usage:
 *   node tests/smoke/channel-credentials.mjs <telegram|discord|feishu> [--dsh-home <path>] [--profile <name>]
 *   node tests/smoke/channel-credentials.mjs --check [<telegram|discord|feishu>] [--dsh-home <path>] [--profile <name>]
 *
 * Security invariants:
 * - Writes `<dshHome>/data/profiles/<profile>/conductable-channels/credentials.json` (dir 0700,
 *   file 0600, atomic temp+rename), merging only the chosen channel section.
 * - Reads secrets (telegram.botToken, discord.botToken, feishu.appSecret) ONLY from an interactive
 *   TTY prompt with echo off. Refuses when stdin is not a TTY; never accepts secrets via argv/env.
 * - Never prints any secret in any form; HTTP errors print only the status code.
 */
import { randomBytes } from 'node:crypto'
import {
  chmodSync, closeSync, constants as fsConstants, existsSync, fsyncSync, lstatSync,
  mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { parseChannelEndpointRef } from '../../packages/api-v1/lib/organization/index.js'
import { loadProfileChannelCredentials } from './channels.mjs'

const CHANNELS = new Set(['telegram', 'discord', 'feishu'])
const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const TELEGRAM_CHAT_ID_RE = /^-?\d+$/
const DISCORD_SNOWFLAKE_RE = /^\d{17,22}$/
const FEISHU_CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{4,128}$/
const FEISHU_DOMAINS = Object.freeze({
  feishu: 'https://open.feishu.cn',
  lark: 'https://open.larksuite.com',
})
const DEFAULT_HTTP_TIMEOUT_MS = 15_000

function isNonBlank(value) {
  return typeof value === 'string' && value.trim().length > 0
}

/** Resolve `<dshHome>/data/profiles/<profile>/conductable-channels/credentials.json`. */
export function resolveCredentialsPath(dshHome, profileName = 'web') {
  if (!isNonBlank(dshHome)) throw new Error('dsh-home must be a non-empty path')
  if (!isNonBlank(profileName) || !SAFE_SEGMENT_RE.test(profileName) || profileName.includes('..')) {
    throw new Error('profile must match /^[A-Za-z0-9][A-Za-z0-9._-]*$/')
  }
  return resolve(dshHome, 'data', 'profiles', profileName, 'conductable-channels', 'credentials.json')
}

/**
 * Verify that no existing descendant along `data/profiles/<profile>/conductable-channels[/credentials.json]`
 * is a symlink and that every existing path stays contained within `dshHome`.
 */
export function assertSafeProfilePath(dshHome, profileName = 'web') {
  const credPath = resolveCredentialsPath(dshHome, profileName)
  const root = resolve(dshHome)
  const rootReal = existsSync(root) ? realpathSync(root) : null
  const segments = ['data', 'profiles', profileName, 'conductable-channels', 'credentials.json']
  let cur = root
  for (let i = 0; i < segments.length; i++) {
    cur = join(cur, segments[i])
    let st
    try {
      st = lstatSync(cur)
    } catch {
      continue
    }
    if (st.isSymbolicLink()) {
      throw new Error('refusing symlinked path under dsh-home')
    }
    const isFileSlot = i === segments.length - 1
    if (isFileSlot ? !st.isFile() : !st.isDirectory()) {
      throw new Error('unexpected file type under dsh-home')
    }
    if (rootReal !== null) {
      const segReal = realpathSync(cur)
      const rel = relative(rootReal, segReal)
      if (rel.startsWith('..') || rel === '') {
        throw new Error('credential path escapes dsh-home')
      }
    }
  }
  return credPath
}

/** Parse CLI arguments. Rejects unknown flags and requires explicit --dsh-home or CONDUCTABLE_TEST_DSH_HOME. */
export function parseArgs(argv, env = process.env) {
  let channel = null
  let check = false
  let dshHome = null
  let profile = 'web'

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--check') {
      check = true
    } else if (arg === '--dsh-home') {
      const next = argv[++i]
      if (!isNonBlank(next) || next.startsWith('--')) return { ok: false, error: '--dsh-home requires a path' }
      dshHome = next.trim()
    } else if (arg === '--profile') {
      const next = argv[++i]
      if (!isNonBlank(next) || next.startsWith('--')) return { ok: false, error: '--profile requires a profile name' }
      profile = next.trim()
    } else if (arg === '-h' || arg === '--help') {
      return { ok: false, help: true, error: '' }
    } else if (arg.startsWith('-')) {
      return { ok: false, error: 'unknown option' }
    } else if (CHANNELS.has(arg) && channel === null) {
      channel = arg
    } else {
      return { ok: false, error: 'unexpected argument' }
    }
  }

  if (!check && !channel) {
    return { ok: false, error: 'channel must be one of: telegram, discord, feishu (or pass --check)' }
  }
  if (!SAFE_SEGMENT_RE.test(profile) || profile.includes('..')) {
    return { ok: false, error: 'invalid --profile name' }
  }
  const envHome = typeof env.CONDUCTABLE_TEST_DSH_HOME === 'string' ? env.CONDUCTABLE_TEST_DSH_HOME.trim() : ''
  const resolvedHome = dshHome ?? envHome
  if (!isNonBlank(resolvedHome)) {
    return { ok: false, error: '--dsh-home or CONDUCTABLE_TEST_DSH_HOME is required' }
  }
  return { ok: true, channel, check, dshHome: resolvedHome, profile }
}

/**
 * Atomically merge `sectionData` into `credentials.json` under `channel`, enforcing dir mode 0700
 * and file mode 0600 (on POSIX) while preserving all other sections untouched.
 */
export function saveChannelSection(credPath, channel, sectionData, opts = {}) {
  if (!CHANNELS.has(channel)) throw new Error(`unsupported channel: ${channel}`)
  if (opts.dshHome) {
    assertSafeProfilePath(opts.dshHome, opts.profile ?? 'web')
  }
  const dir = dirname(credPath)
  try {
    const dirStat = lstatSync(dir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error('conductable-channels directory must be a real directory (symlinks are refused)')
    }
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    } else {
      throw err
    }
  }
  const postDirStat = lstatSync(dir)
  if (postDirStat.isSymbolicLink() || !postDirStat.isDirectory()) {
    throw new Error('conductable-channels directory must be a real directory (symlinks are refused)')
  }
  if (process.platform !== 'win32') chmodSync(dir, 0o700)

  let existing = {}
  if (existsSync(credPath)) {
    const st = lstatSync(credPath)
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error('credentials.json must be a regular file (symlinks are refused)')
    }
    let parsed
    try {
      parsed = JSON.parse(readFileSync(credPath, 'utf8'))
    } catch {
      throw new Error('existing credentials.json is not valid JSON')
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('existing credentials.json must be a JSON object')
    }
    existing = parsed
  }

  const next = { ...existing, [channel]: sectionData }
  const serialized = JSON.stringify(next, null, 2) + '\n'
  const tmpPath = join(dir, `.credentials.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  let fd = null
  try {
    fd = openSync(tmpPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600)
    writeSync(fd, serialized, 0, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    if (process.platform !== 'win32') chmodSync(tmpPath, 0o600)
    renameSync(tmpPath, credPath)
    if (process.platform !== 'win32') chmodSync(credPath, 0o600)
  } catch (err) {
    if (fd !== null) { try { closeSync(fd) } catch { /* ignore */ } }
    try { if (existsSync(tmpPath)) unlinkSync(tmpPath) } catch { /* ignore */ }
    throw err
  }
  return Object.keys(sectionData)
}

/** Read a secret from an interactive TTY with echo completely disabled. */
export async function readSecretFromTty(promptLabel, stdin = process.stdin, stdout = process.stdout) {
  if (!stdin?.isTTY || typeof stdin.setRawMode !== 'function') {
    throw new Error('Refusing to read secret without an interactive TTY stdin.')
  }
  stdout.write(promptLabel)
  const wasRaw = Boolean(stdin.isRaw)
  let buf = ''
  return new Promise((resolvePromise, rejectPromise) => {
    const cleanup = () => {
      stdin.off('data', onData)
      try {
        stdin.setRawMode(wasRaw)
      } catch {
        /* ignore */
      }
      stdin.pause()
    }
    const onData = (chunk) => {
      const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      for (const ch of str) {
        if (ch === '\u0003') {
          cleanup()
          stdout.write('\n')
          rejectPromise(new Error('Aborted'))
          return
        }
        if (ch === '\u0004' && buf.length === 0) {
          cleanup()
          stdout.write('\n')
          rejectPromise(new Error('Aborted'))
          return
        }
        if (ch === '\r' || ch === '\n') {
          cleanup()
          stdout.write('\n')
          resolvePromise(buf.trim())
          return
        }
        if (ch === '\u007f' || ch === '\b') {
          buf = buf.slice(0, -1)
        } else if (ch >= ' ') {
          buf += ch
        }
      }
    }
    stdin.setRawMode(true)
    stdin.resume()
    stdin.on('data', onData)
  })
}

/** Read a visible non-secret line from stdin. */
export async function readVisibleLine(promptLabel, defaultValue = '', stdin = process.stdin, stdout = process.stdout) {
  const rl = createInterface({ input: stdin, output: stdout })
  try {
    const suffix = defaultValue ? ` [${defaultValue}]` : ''
    const answer = await rl.question(`${promptLabel}${suffix}: `)
    const trimmed = answer.trim()
    return trimmed || defaultValue
  } finally {
    rl.close()
  }
}

async function fetchJsonSafe(fetchFn, url, init, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchFn(url, { ...init, signal: controller.signal })
    const json = await res.json().catch(() => null)
    return { ok: res.ok, status: res.status, json }
  } catch {
    return { ok: false, status: 0, json: null }
  } finally {
    clearTimeout(timer)
  }
}

async function configureTelegram(deps) {
  const base = (deps.telegramBaseUrl ?? 'https://api.telegram.org').replace(/\/+$/, '')
  const botToken = await deps.promptSecret('Telegram botToken (hidden): ')
  if (!isNonBlank(botToken)) throw new Error('Telegram botToken must not be empty')

  const me = await fetchJsonSafe(deps.fetchImpl, `${base}/bot${botToken}/getMe`, { method: 'GET' })
  if (!me.ok) throw new Error(`Telegram getMe failed (HTTP ${me.status})`)
  if (!me.json?.ok || me.json?.result?.id === undefined || me.json?.result?.id === null) {
    throw new Error(`Telegram getMe returned invalid payload (HTTP ${me.status})`)
  }
  const botId = String(me.json.result.id)

  const groups = new Map()
  const senders = new Map()
  const upd = await fetchJsonSafe(deps.fetchImpl, `${base}/bot${botToken}/getUpdates`, { method: 'GET' })
  if (!upd.ok) {
    deps.stderr.write(`Warning: Telegram getUpdates failed (HTTP ${upd.status}); enter IDs manually.\n`)
  } else if (Array.isArray(upd.json?.result)) {
    for (const item of upd.json.result) {
      const msg = item?.message ?? item?.edited_message ?? item?.my_chat_member
      const chat = msg?.chat
      if (chat && (chat.type === 'group' || chat.type === 'supergroup') && chat.id !== undefined) {
        const cid = String(chat.id)
        if (!groups.has(cid)) groups.set(cid, String(chat.title ?? '(untitled)'))
      }
      const from = msg?.from
      if (from && !from.is_bot && from.id !== undefined) {
        const uid = String(from.id)
        const name = [from.first_name, from.last_name].filter(isNonBlank).join(' ') || from.username || '(unknown)'
        if (!senders.has(uid)) senders.set(uid, name)
      }
    }
  }

  if (groups.size > 0) {
    deps.stdout.write('Recent Telegram group chats:\n')
    for (const [id, title] of groups) deps.stdout.write(`  - ${title} (id: ${id})\n`)
  } else {
    deps.stdout.write('No recent Telegram group chats found in getUpdates (send a message in the group first).\n')
  }
  if (senders.size > 0) {
    deps.stdout.write('Recent Telegram human senders:\n')
    for (const [id, name] of senders) deps.stdout.write(`  - ${name} (id: ${id})\n`)
  }

  const defaultSender = senders.size === 1 ? [...senders.keys()][0] : ''
  const expectedHumanUserId = await deps.promptVisible('Telegram expectedHumanUserId', defaultSender)
  if (!parseChannelEndpointRef(`telegram:${botId}:${expectedHumanUserId}`)) {
    throw new Error('Telegram botId/expectedHumanUserId is not a canonical endpoint ref')
  }
  const groupChatId = await deps.promptVisible('Telegram groupChatId (optional, leave empty for DM-only)')
  if (isNonBlank(groupChatId)) {
    if (!TELEGRAM_CHAT_ID_RE.test(groupChatId)) throw new Error('Telegram groupChatId must be numeric')
    return { botToken, botId, groupChatId, expectedHumanUserId }
  }
  return { botToken, botId, expectedHumanUserId }
}

async function configureDiscord(deps) {
  const base = (deps.discordBaseUrl ?? 'https://discord.com/api/v10').replace(/\/+$/, '')
  const botToken = await deps.promptSecret('Discord botToken (hidden): ')
  if (!isNonBlank(botToken)) throw new Error('Discord botToken must not be empty')

  const me = await fetchJsonSafe(deps.fetchImpl, `${base}/users/@me`, {
    method: 'GET',
    headers: { authorization: `Bot ${botToken}` },
  })
  if (!me.ok) throw new Error(`Discord GET /users/@me failed (HTTP ${me.status})`)
  const meId = isNonBlank(me.json?.id) ? String(me.json.id).trim() : ''
  if (!DISCORD_SNOWFLAKE_RE.test(meId)) {
    throw new Error(`Discord GET /users/@me returned invalid id (HTTP ${me.status})`)
  }

  const appId = await deps.promptVisible('Discord appId', meId)
  if (appId !== meId) throw new Error('Discord appId does not match GET /users/@me id')
  const expectedHumanUserId = await deps.promptVisible('Discord expectedHumanUserId (Developer Mode -> Copy ID)')
  if (!parseChannelEndpointRef(`discord:${appId}:${expectedHumanUserId}`)) {
    throw new Error('Discord appId/expectedHumanUserId is not a canonical endpoint ref')
  }
  const channelId = await deps.promptVisible('Discord channelId (optional, leave empty for DM-only)')
  if (isNonBlank(channelId)) {
    if (!DISCORD_SNOWFLAKE_RE.test(channelId)) throw new Error('Discord channelId must be a valid snowflake')
    return { botToken, appId, channelId, expectedHumanUserId }
  }
  return { botToken, appId, expectedHumanUserId }
}

async function configureFeishu(deps) {
  const domainRaw = (await deps.promptVisible('Feishu domain (feishu or lark)', 'feishu')).toLowerCase()
  if (domainRaw !== 'feishu' && domainRaw !== 'lark') {
    throw new Error('Feishu domain must be "feishu" or "lark"')
  }
  const appId = await deps.promptVisible('Feishu appId (cli_...)')
  if (!isNonBlank(appId)) throw new Error('Feishu appId must not be empty')
  const appSecret = await deps.promptSecret('Feishu appSecret (hidden): ')
  if (!isNonBlank(appSecret)) throw new Error('Feishu appSecret must not be empty')

  const base = (deps.feishuBaseUrl ?? FEISHU_DOMAINS[domainRaw]).replace(/\/+$/, '')
  const tok = await fetchJsonSafe(deps.fetchImpl, `${base}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  })
  if (!tok.ok) throw new Error(`Feishu tenant_access_token failed (HTTP ${tok.status})`)
  if (tok.json?.code !== 0 || !isNonBlank(tok.json?.tenant_access_token)) {
    throw new Error(`Feishu tenant_access_token rejected (HTTP ${tok.status})`)
  }

  const expectedHumanOpenId = await deps.promptVisible('Feishu expectedHumanOpenId (ou_...)')
  if (!parseChannelEndpointRef(`feishu:${appId}:${expectedHumanOpenId}`)) {
    throw new Error('Feishu appId/expectedHumanOpenId is not a canonical endpoint ref')
  }
  const groupChatId = await deps.promptVisible('Feishu groupChatId (oc_..., optional, leave empty for DM-only)')
  if (isNonBlank(groupChatId)) {
    if (!FEISHU_CHAT_ID_RE.test(groupChatId)) throw new Error('Feishu groupChatId must start with oc_')
    return { domain: domainRaw, appId, appSecret, groupChatId, expectedHumanOpenId }
  }
  return { domain: domainRaw, appId, appSecret, expectedHumanOpenId }
}

/** Check which channel sections are complete (and their dm/group mode) without printing any values. */
export function checkChannelCredentials(options = {}) {
  try {
    assertSafeProfilePath(options.dshHome, options.profile ?? 'web')
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'unsafe credential path'
    return {
      ok: false,
      reason,
      sections: { telegram: false, discord: false, feishu: false },
      modes: { telegram: null, discord: null, feishu: null },
    }
  }
  const loaded = loadProfileChannelCredentials({ dshHome: options.dshHome, profileName: options.profile })
  const status = {
    telegram: Boolean(loaded.ok && loaded.telegram),
    discord: Boolean(loaded.ok && loaded.discord),
    feishu: Boolean(loaded.ok && loaded.feishu),
  }
  const modes = loaded.ok && loaded.modes ? loaded.modes : { telegram: null, discord: null, feishu: null }
  return { ok: loaded.ok, reason: loaded.ok ? null : loaded.reason, sections: status, modes }
}

/** Execute the channel credentials CLI with injectable streams/prompts/fetch for deterministic testing. */
export async function runChannelCredentialsCli(argv = process.argv.slice(2), deps = {}) {
  const env = deps.env ?? process.env
  const stdin = deps.stdin ?? process.stdin
  const stdout = deps.stdout ?? process.stdout
  const stderr = deps.stderr ?? process.stderr
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch

  const parsed = parseArgs(argv, env)
  if (!parsed.ok) {
    const usage =
      'Usage: node tests/smoke/channel-credentials.mjs <telegram|discord|feishu> [--dsh-home <path>] [--profile <name>]\n' +
      '       node tests/smoke/channel-credentials.mjs --check [<telegram|discord|feishu>] [--dsh-home <path>] [--profile <name>]\n'
    if (parsed.help) {
      stdout.write(usage)
      return 0
    }
    stderr.write(`Error: ${parsed.error}\n${usage}`)
    return 2
  }

  if (parsed.check) {
    const res = checkChannelCredentials({ dshHome: parsed.dshHome, profile: parsed.profile })
    if (!res.ok) {
      stdout.write(`status: incomplete (${res.reason})\n`)
    }
    for (const ch of ['telegram', 'discord', 'feishu']) {
      if (!parsed.channel || parsed.channel === ch) {
        const modeLabel = res.sections[ch] && res.modes[ch] ? ` (${res.modes[ch]})` : ''
        stdout.write(`${ch}: ${res.sections[ch] ? `complete${modeLabel}` : 'incomplete'}\n`)
      }
    }
    if (parsed.channel) return res.sections[parsed.channel] ? 0 : 1
    return res.ok ? 0 : 1
  }

  if (!stdin?.isTTY) {
    stderr.write('Error: refusing to read channel secrets without an interactive TTY stdin.\n')
    return 2
  }

  const promptSecret = deps.promptSecret ?? ((label) => readSecretFromTty(label, stdin, stdout))
  const promptVisible = deps.promptVisible ?? ((label, def = '') => readVisibleLine(label, def, stdin, stdout))
  const runnerDeps = {
    fetchImpl, stdout, stderr, promptSecret, promptVisible,
    telegramBaseUrl: deps.telegramBaseUrl, discordBaseUrl: deps.discordBaseUrl, feishuBaseUrl: deps.feishuBaseUrl,
  }

  try {
    const credPath = assertSafeProfilePath(parsed.dshHome, parsed.profile)
    let sectionData
    if (parsed.channel === 'telegram') sectionData = await configureTelegram(runnerDeps)
    else if (parsed.channel === 'discord') sectionData = await configureDiscord(runnerDeps)
    else sectionData = await configureFeishu(runnerDeps)

    const fields = saveChannelSection(credPath, parsed.channel, sectionData, { dshHome: parsed.dshHome, profile: parsed.profile })
    const mode =
      parsed.channel === 'discord'
        ? (isNonBlank(sectionData.channelId) ? 'group' : 'dm')
        : (isNonBlank(sectionData.groupChatId) ? 'group' : 'dm')
    const redactedList = fields.map((f) => `${f}=[REDACTED]`).join(', ')
    stdout.write(`saved ${parsed.channel} (${mode}): fields ${redactedList}\n`)
    return 0
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'failed'
    stderr.write(`Error: ${msg}\n`)
    return 1
  }
}

const isDirectEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isDirectEntry) {
  runChannelCredentialsCli().then(
    (code) => { process.exitCode = code },
    () => { process.stderr.write('Error: unexpected failure\n'); process.exitCode = 1 },
  )
}
