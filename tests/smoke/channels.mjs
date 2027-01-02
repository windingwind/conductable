/**
 * Live channel connectivity smoke runner for `E04-channels` (Telegram, Discord) and `E04-feishu`
 * (Feishu/Lark) (ADR-0013, R06, D315/D316).
 *
 * Security & honesty invariants:
 * - Reads bot/app secrets ONLY from `<dshHome>/data/profiles/<profile>/conductable-channels/credentials.json`
 *   (mode `0600`, non-blank strings), NEVER from `process.env` or `process.argv`, never guessing `~/.dsh`.
 * - Without valid credentials, fails closed with `NOT_VERIFIED`, `credentialsPresent: false`, and
 *   ZERO network calls.
 * - Requires a fresh per-run challenge AND a reply reference to the current prompt from the
 *   registered human's canonical sender ID, bounded strictly by `timeoutMs` on fetch + body read.
 * - Records ONLY what was actually observed (live connectivity, registered human reply binding,
 *   and runner artifact canary scan). Leaves aggregate `E04-channels` / `E04-feishu` as
 *   `NOT_VERIFIED` on connectivity success (or `FAIL` on any platform/canary failure) until full
 *   adapter-routed two-human E04 / card-callback / group-impersonation acceptance is executed.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { writeEvidence } from '../../scripts/lib/evidence.mjs'
import { parseChannelEndpointRef } from '../../packages/api-v1/lib/organization/index.js'

/** Requirement covered by this smoke driver (scripts/smoke.mjs contract). */
export const requirement = 'R06'
/** Primary acceptance test ID returned to scripts/smoke.mjs (E04-feishu is also emitted). */
export const test = 'E04-channels'

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const FEISHU_DOMAINS = Object.freeze({
  feishu: 'https://open.feishu.cn',
  lark: 'https://open.larksuite.com',
})
const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_POLL_INTERVAL_MS = 2_000

function encodeVarint(value) {
  let v = BigInt(value)
  const out = []
  do {
    let byte = Number(v & 0x7fn)
    v >>= 7n
    if (v > 0n) byte |= 0x80
    out.push(byte)
  } while (v > 0n)
  return Uint8Array.from(out)
}

function decodeVarint(buf, offset) {
  let value = 0n
  let shift = 0n
  let i = offset
  while (i < buf.length) {
    const b = buf[i++]
    value |= BigInt(b & 0x7f) << shift
    if ((b & 0x80) === 0) return { value, offset: i }
    shift += 7n
    if (shift > 63n) throw new Error('varint overflow')
  }
  throw new Error('truncated varint')
}

function concatBytes(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0)
  const out = new Uint8Array(total)
  let pos = 0
  for (const p of parts) {
    out.set(p, pos)
    pos += p.length
  }
  return out
}

function encodeLengthDelimited(fieldNum, bytes) {
  return concatBytes([encodeVarint((fieldNum << 3) | 2), encodeVarint(bytes.length), bytes])
}

/** Encode a Feishu/Lark long-connection `pbbp2.Frame` protobuf message. */
export function encodePbbp2Frame(frame) {
  const parts = []
  const enc = new TextEncoder()
  if (frame.seqId !== undefined) parts.push(encodeVarint((1 << 3) | 0), encodeVarint(frame.seqId))
  if (frame.logId !== undefined) parts.push(encodeVarint((2 << 3) | 0), encodeVarint(frame.logId))
  if (frame.service !== undefined) parts.push(encodeVarint((3 << 3) | 0), encodeVarint(frame.service))
  if (frame.method !== undefined) parts.push(encodeVarint((4 << 3) | 0), encodeVarint(frame.method))
  for (const h of frame.headers ?? []) {
    const hb = concatBytes([
      encodeLengthDelimited(1, enc.encode(String(h.key))),
      encodeLengthDelimited(2, enc.encode(String(h.value))),
    ])
    parts.push(encodeLengthDelimited(5, hb))
  }
  if (frame.payloadEncoding) parts.push(encodeLengthDelimited(6, enc.encode(frame.payloadEncoding)))
  if (frame.payloadType) parts.push(encodeLengthDelimited(7, enc.encode(frame.payloadType)))
  if (frame.payload && frame.payload.length > 0) parts.push(encodeLengthDelimited(8, frame.payload))
  if (frame.logIdNew) parts.push(encodeLengthDelimited(9, enc.encode(frame.logIdNew)))
  return concatBytes(parts)
}

/** Decode a Feishu/Lark long-connection `pbbp2.Frame` protobuf message. */
export function decodePbbp2Frame(raw) {
  const buf = raw instanceof Uint8Array ? raw : new Uint8Array(raw)
  const dec = new TextDecoder()
  const frame = { seqId: 0n, logId: 0n, service: 0, method: 0, headers: [], payloadEncoding: '', payloadType: '', payload: new Uint8Array(0), logIdNew: '' }
  let i = 0
  while (i < buf.length) {
    const tag = decodeVarint(buf, i)
    i = tag.offset
    const fieldNum = Number(tag.value >> 3n)
    const wireType = Number(tag.value & 7n)
    if (wireType === 0) {
      const val = decodeVarint(buf, i)
      i = val.offset
      if (fieldNum === 1) frame.seqId = val.value
      else if (fieldNum === 2) frame.logId = val.value
      else if (fieldNum === 3) frame.service = Number(val.value)
      else if (fieldNum === 4) frame.method = Number(val.value)
    } else if (wireType === 2) {
      const len = decodeVarint(buf, i)
      i = len.offset
      const end = i + Number(len.value)
      const slice = buf.subarray(i, end)
      i = end
      if (fieldNum === 5) {
        let hi = 0
        let key = ''
        let value = ''
        while (hi < slice.length) {
          const ht = decodeVarint(slice, hi)
          hi = ht.offset
          const hfn = Number(ht.value >> 3n)
          const hwt = Number(ht.value & 7n)
          if (hwt === 2) {
            const hl = decodeVarint(slice, hi)
            hi = hl.offset
            const hs = slice.subarray(hi, hi + Number(hl.value))
            hi += Number(hl.value)
            if (hfn === 1) key = dec.decode(hs)
            else if (hfn === 2) value = dec.decode(hs)
          } else if (hwt === 0) {
            hi = decodeVarint(slice, hi).offset
          } else if (hwt === 1) {
            hi += 8
          } else if (hwt === 5) {
            hi += 4
          } else {
            break
          }
        }
        frame.headers.push({ key, value })
      } else if (fieldNum === 6) frame.payloadEncoding = dec.decode(slice)
      else if (fieldNum === 7) frame.payloadType = dec.decode(slice)
      else if (fieldNum === 8) frame.payload = slice
      else if (fieldNum === 9) frame.logIdNew = dec.decode(slice)
    } else if (wireType === 1) {
      i += 8
    } else if (wireType === 5) {
      i += 4
    } else {
      break
    }
  }
  return frame
}

function isNonBlankString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

/** Expand a secret into raw, URL-encoded, base64, base64url, and hex forms for canary scanning. */
export function expandSecretForms(label, raw) {
  if (!isNonBlankString(raw) || raw.length < 6) return []
  const buf = Buffer.from(raw, 'utf8')
  const forms = new Set([
    raw,
    encodeURIComponent(raw),
    buf.toString('base64'),
    buf.toString('base64url'),
    buf.toString('hex'),
    buf.toString('hex').toUpperCase(),
  ])
  return Array.from(forms)
    .filter((v) => v.length >= 6)
    .map((needle) => ({ label, needle }))
}

/** Scan in-memory values and/or all files under `dirs` for any registered secret form. */
export function scanEvidenceForSecrets(values, dirs, secrets) {
  const forms = secrets.flatMap(({ label, value }) => expandSecretForms(label, value))
  if (forms.length === 0) return { clean: true, hitCount: 0, locations: [] }
  const locations = []

  const checkText = (text, location) => {
    for (const f of forms) {
      if (text.includes(f.needle)) {
        locations.push(`${location}:${f.label}`)
        break
      }
    }
  }
  for (let i = 0; i < values.length; i++) {
    checkText(JSON.stringify(values[i] ?? null), `value[${i}]`)
  }
  const walk = (dir) => {
    if (!dir || !existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) checkText(readFileSync(full, 'utf8'), entry.name)
    }
  }
  for (const d of dirs) walk(d)
  return { clean: locations.length === 0, hitCount: locations.length, locations }
}

/**
 * Load channel credentials strictly from `<dshHome>/data/profiles/<profile>/conductable-channels/credentials.json`
 * (mode `0600` on POSIX, non-blank string fields). Never reads secrets from `process.env` or `process.argv`.
 */
export function loadProfileChannelCredentials(options = {}) {
  const dshHome = options.dshHome ?? process.env.CONDUCTABLE_TEST_DSH_HOME ?? ''
  const profileName = options.profileName ?? 'web'
  if (!isNonBlankString(dshHome) || !SAFE_SEGMENT_RE.test(profileName) || profileName.includes('..')) {
    return { ok: false, credentialsPresent: false, reason: 'CONDUCTABLE_TEST_DSH_HOME is not set to an isolated test DSH profile home' }
  }
  const credPath = resolve(dshHome, 'data', 'profiles', profileName, 'conductable-channels', 'credentials.json')
  if (!existsSync(credPath)) {
    return { ok: false, credentialsPresent: false, reason: 'profile channel credential file is absent (conductable-channels/credentials.json)' }
  }
  if (process.platform !== 'win32') {
    const mode = statSync(credPath).mode & 0o777
    if ((mode & 0o077) !== 0) {
      return { ok: false, credentialsPresent: false, reason: `profile channel credential file must be mode 0600 (got 0${mode.toString(8)})` }
    }
  }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(credPath, 'utf8'))
  } catch {
    return { ok: false, credentialsPresent: false, reason: 'profile channel credential file is not valid JSON' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, credentialsPresent: false, reason: 'profile channel credential file must be a JSON object' }
  }

  const tg = parsed.telegram && typeof parsed.telegram === 'object' ? parsed.telegram : null
  const dc = parsed.discord && typeof parsed.discord === 'object' ? parsed.discord : null
  const fs = parsed.feishu && typeof parsed.feishu === 'object' ? parsed.feishu : null

  const isOptionalNonBlank = (v) => v === undefined || v === null || v === '' || isNonBlankString(v)
  const telegramReady = Boolean(
    tg && isNonBlankString(tg.botToken) && isNonBlankString(tg.botId) && isNonBlankString(tg.expectedHumanUserId) && isOptionalNonBlank(tg.groupChatId),
  )
  const discordReady = Boolean(
    dc && isNonBlankString(dc.botToken) && isNonBlankString(dc.appId) && isNonBlankString(dc.expectedHumanUserId) && isOptionalNonBlank(dc.channelId),
  )
  const feishuReady = Boolean(
    fs && isNonBlankString(fs.appId) && isNonBlankString(fs.appSecret) && isNonBlankString(fs.expectedHumanOpenId) && isOptionalNonBlank(fs.groupChatId),
  )

  if (!telegramReady && !discordReady && !feishuReady) {
    return { ok: false, credentialsPresent: false, reason: 'profile channel credential file has no valid non-blank telegram, discord, or feishu section' }
  }
  return {
    ok: true,
    credentialsPresent: true,
    telegram: telegramReady ? tg : null,
    discord: discordReady ? dc : null,
    feishu: feishuReady ? fs : null,
    modes: {
      telegram: telegramReady ? (isNonBlankString(tg.groupChatId) ? 'group' : 'dm') : null,
      discord: discordReady ? (isNonBlankString(dc.channelId) ? 'group' : 'dm') : null,
      feishu: feishuReady ? (isNonBlankString(fs.groupChatId) ? 'group' : 'dm') : null,
    },
  }
}

async function fetchJsonWithDeadline(fetchFn, url, init, deadline) {
  const remaining = deadline - Date.now()
  if (remaining <= 0) return { timedOut: true }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), remaining)
  try {
    const res = await fetchFn(url, { ...init, signal: controller.signal })
    if (Date.now() > deadline) return { timedOut: true }
    const json = await res.json().catch(() => ({}))
    if (Date.now() > deadline) return { timedOut: true }
    return { timedOut: false, ok: res.ok, status: res.status, json }
  } catch {
    return { timedOut: controller.signal.aborted || Date.now() > deadline, ok: false, status: 0, json: {} }
  } finally {
    clearTimeout(timer)
  }
}

function textMatchesChallenge(text, challenge) {
  return typeof text === 'string' && text.includes(challenge)
}

export async function runTelegramProbe(cfg, opts) {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const pollMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const mode = isNonBlankString(cfg.groupChatId) ? 'group' : 'dm'
  const expectedRef = `telegram:${cfg.botId}:${cfg.expectedHumanUserId}`
  if (!parseChannelEndpointRef(expectedRef)) {
    return { status: 'FAILED', mode, reason: 'configured telegram expectedHumanUserId is not canonical', senderBindingVerified: false, challengeMatched: false }
  }
  const targetChatId = mode === 'group' ? String(cfg.groupChatId) : String(cfg.expectedHumanUserId)
  const base = (opts.telegramBaseUrl ?? 'https://api.telegram.org').replace(/\/+$/, '')
  const promptText = `[conductable E04-channels] Reply to this message with "${opts.challenge}".`
  const send = await fetchJsonWithDeadline(
    fetchFn,
    `${base}/bot${cfg.botToken}/sendMessage`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: targetChatId, text: promptText }) },
    deadline,
  )
  if (send.timedOut || !send.ok || !send.json?.ok || !send.json?.result?.message_id) {
    return { status: 'FAILED', mode, reason: send.timedOut ? 'telegram sendMessage timed out' : `telegram sendMessage failed (HTTP ${send.status})`, senderBindingVerified: false, challengeMatched: false }
  }
  const promptMessageId = send.json.result.message_id
  let offset = 0
  while (Date.now() <= deadline) {
    const upd = await fetchJsonWithDeadline(
      fetchFn,
      `${base}/bot${cfg.botToken}/getUpdates`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ offset, timeout: 0 }) },
      deadline,
    )
    if (upd.timedOut) break
    const updates = Array.isArray(upd.json?.result) ? upd.json.result : []
    for (const u of updates) {
      if (typeof u.update_id === 'number') offset = Math.max(offset, u.update_id + 1)
      const msg = u.message
      if (!msg || msg.from?.is_bot) continue
      if (mode === 'dm') {
        if (msg.chat?.type !== 'private') continue
        if (String(msg.chat?.id ?? '') !== String(cfg.expectedHumanUserId)) continue
      } else {
        if (msg.chat?.type === 'private') continue
        if (String(msg.chat?.id ?? '') !== String(cfg.groupChatId)) continue
      }
      if (msg.reply_to_message?.message_id !== promptMessageId) continue
      if (!textMatchesChallenge(msg.text, opts.challenge)) continue
      const candidateRef = `telegram:${cfg.botId}:${String(msg.from?.id ?? '')}`
      if (candidateRef === expectedRef && parseChannelEndpointRef(candidateRef)) {
        return { status: 'OBSERVED', mode, promptMessageId, replyMessageId: msg.message_id, senderBindingVerified: true, challengeMatched: true }
      }
    }
    const rem = deadline - Date.now()
    if (rem <= 0) break
    await new Promise((r) => setTimeout(r, Math.min(pollMs, rem)))
  }
  return { status: 'FAILED', mode, promptMessageId, reason: 'timed out waiting for registered Telegram human reply to prompt', senderBindingVerified: false, challengeMatched: false }
}

export async function runDiscordProbe(cfg, opts) {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const pollMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const mode = isNonBlankString(cfg.channelId) ? 'group' : 'dm'
  const expectedRef = `discord:${cfg.appId}:${cfg.expectedHumanUserId}`
  if (!parseChannelEndpointRef(expectedRef)) {
    return { status: 'FAILED', mode, reason: 'configured discord expectedHumanUserId is not canonical', senderBindingVerified: false, challengeMatched: false }
  }
  const base = (opts.discordBaseUrl ?? 'https://discord.com/api/v10').replace(/\/+$/, '')
  const headers = { authorization: `Bot ${cfg.botToken}`, 'content-type': 'application/json' }
  let targetChannelId = mode === 'group' ? String(cfg.channelId) : ''
  if (mode === 'dm') {
    const dm = await fetchJsonWithDeadline(
      fetchFn,
      `${base}/users/@me/channels`,
      { method: 'POST', headers, body: JSON.stringify({ recipient_id: cfg.expectedHumanUserId }) },
      deadline,
    )
    const dmId = isNonBlankString(dm.json?.id) ? String(dm.json.id) : ''
    const dmTypeOk = dm.json?.type === 1 && !dm.json?.guild_id
    if (dm.timedOut || !dm.ok || !dmId || !dmTypeOk) {
      return { status: 'FAILED', mode, reason: dm.timedOut ? 'discord create DM timed out' : `discord create DM failed (HTTP ${dm.status})`, senderBindingVerified: false, challengeMatched: false }
    }
    targetChannelId = dmId
  }
  const send = await fetchJsonWithDeadline(
    fetchFn,
    `${base}/channels/${encodeURIComponent(targetChannelId)}/messages`,
    { method: 'POST', headers, body: JSON.stringify({ content: `[conductable E04-channels] Reply to this message with "${opts.challenge}".` }) },
    deadline,
  )
  if (send.timedOut || !send.ok || !send.json?.id) {
    return { status: 'FAILED', mode, reason: send.timedOut ? 'discord sendMessage timed out' : `discord sendMessage failed (HTTP ${send.status})`, senderBindingVerified: false, challengeMatched: false }
  }
  const promptMessageId = String(send.json.id)
  while (Date.now() <= deadline) {
    const list = await fetchJsonWithDeadline(
      fetchFn,
      `${base}/channels/${encodeURIComponent(targetChannelId)}/messages?after=${encodeURIComponent(promptMessageId)}&limit=10`,
      { headers },
      deadline,
    )
    if (list.timedOut) break
    const msgs = Array.isArray(list.json) ? list.json : []
    for (const m of msgs) {
      if (!m?.author || m.author.bot) continue
      if (mode === 'dm' && m.guild_id) continue
      if (String(m.message_reference?.message_id ?? '') !== promptMessageId) continue
      if (!textMatchesChallenge(m.content, opts.challenge)) continue
      const candidateRef = `discord:${cfg.appId}:${String(m.author.id ?? '')}`
      if (candidateRef === expectedRef && parseChannelEndpointRef(candidateRef)) {
        return { status: 'OBSERVED', mode, promptMessageId, replyMessageId: String(m.id), senderBindingVerified: true, challengeMatched: true }
      }
    }
    const rem = deadline - Date.now()
    if (rem <= 0) break
    await new Promise((r) => setTimeout(r, Math.min(pollMs, rem)))
  }
  return { status: 'FAILED', mode, promptMessageId, reason: 'timed out waiting for registered Discord human reply to prompt', senderBindingVerified: false, challengeMatched: false }
}

export async function runFeishuProbe(cfg, opts, secretBag) {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  const WsCtor = opts.wsImpl ?? globalThis.WebSocket
  const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const mode = isNonBlankString(cfg.groupChatId) ? 'group' : 'dm'
  const domain = cfg.domain === 'lark' ? 'lark' : 'feishu'
  const base = (opts.feishuBaseUrl ?? FEISHU_DOMAINS[domain]).replace(/\/+$/, '')
  const expectedRef = `feishu:${cfg.appId}:${cfg.expectedHumanOpenId}`
  if (!parseChannelEndpointRef(expectedRef)) {
    return { status: 'FAILED', mode, reason: 'configured feishu expectedHumanOpenId is not canonical', senderBindingVerified: false, challengeMatched: false }
  }
  if (typeof WsCtor !== 'function') {
    return { status: 'FAILED', mode, reason: 'WebSocket implementation is unavailable for Feishu long-connection', senderBindingVerified: false, challengeMatched: false }
  }

  let tenantToken = ''
  let ws = null
  let pingTimer = null
  try {
    const tok = await fetchJsonWithDeadline(
      fetchFn,
      `${base}/open-apis/auth/v3/tenant_access_token/internal`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ app_id: cfg.appId, app_secret: cfg.appSecret }) },
      deadline,
    )
    if (tok.timedOut || !tok.ok || tok.json?.code !== 0 || !isNonBlankString(tok.json?.tenant_access_token)) {
      return { status: 'FAILED', mode, reason: tok.timedOut ? 'feishu token timed out' : `feishu tenant_access_token failed (HTTP ${tok.status})`, senderBindingVerified: false, challengeMatched: false }
    }
    tenantToken = tok.json.tenant_access_token
    secretBag.push({ label: 'feishuTenantAccessToken', value: tenantToken })

    // Use Feishu long-connection (WebSocket) for im.message.receive_v1 so only minimal ADR-0013 §A.2
    // scopes (im:message:send_as_bot + p2p_msg:readonly / group_at_msg:readonly) are required—no chat history scope.
    const wsEp = await fetchJsonWithDeadline(
      fetchFn,
      `${base}/callback/ws/endpoint`,
      { method: 'POST', headers: { 'content-type': 'application/json', locale: 'zh' }, body: JSON.stringify({ AppID: cfg.appId, AppSecret: cfg.appSecret }) },
      deadline,
    )
    const wsUrl = wsEp.json?.data?.URL
    if (wsEp.timedOut || !wsEp.ok || wsEp.json?.code !== 0 || !isNonBlankString(wsUrl)) {
      return { status: 'FAILED', mode, reason: wsEp.timedOut ? 'feishu ws endpoint timed out' : `feishu ws endpoint failed (HTTP ${wsEp.status})`, senderBindingVerified: false, challengeMatched: false }
    }
    let serviceId = 0
    try {
      const parsedWsUrl = new URL(wsUrl)
      serviceId = Number(parsedWsUrl.searchParams.get('service_id') ?? 0) || 0
      const ticket = parsedWsUrl.searchParams.get('ticket')
      if (isNonBlankString(ticket)) secretBag.push({ label: 'feishuWsTicket', value: ticket })
    } catch {
      return { status: 'FAILED', mode, reason: 'feishu ws endpoint returned invalid URL', senderBindingVerified: false, challengeMatched: false }
    }

    let promptMessageId = ''
    let p2pChatId = ''
    const bufferedEvents = []
    const chunkCache = new Map()
    let resolveMatch = null
    const matchPromise = new Promise((r) => {
      resolveMatch = r
    })

    const tryMatchEvent = (evJson) => {
      if (!promptMessageId || !evJson || evJson.header?.event_type !== 'im.message.receive_v1') return false
      if (evJson.header?.app_id !== cfg.appId) return false
      const ev = evJson.event
      const msg = ev?.message
      if (!ev || !msg) return false
      if (ev.sender?.sender_type !== 'user') return false
      if (mode === 'dm') {
        if (msg.chat_type !== 'p2p') return false
        if (p2pChatId && msg.chat_id !== p2pChatId) return false
      } else {
        if (msg.chat_type === 'p2p') return false
        if (msg.chat_id !== cfg.groupChatId) return false
      }
      if (!isNonBlankString(msg.message_id) || msg.message_id === promptMessageId) return false
      const replyTarget = msg.parent_id ?? msg.root_id
      if (replyTarget !== promptMessageId) return false
      if (msg.message_type !== undefined && msg.message_type !== 'text') return false
      if (typeof msg.content !== 'string') return false
      let parsedContent
      try {
        parsedContent = JSON.parse(msg.content)
      } catch {
        return false
      }
      const text = typeof parsedContent?.text === 'string' ? parsedContent.text : ''
      if (!textMatchesChallenge(text, opts.challenge)) return false
      if (mode === 'group') {
        const mentions = Array.isArray(msg.mentions) ? msg.mentions : []
        const hasMentionEvidence = mentions.some((m) => isNonBlankString(m?.key) && text.includes(m.key))
        if (!hasMentionEvidence) return false
      }
      const senderOpenId = ev.sender?.sender_id?.open_id ?? ''
      const candidateRef = `feishu:${cfg.appId}:${String(senderOpenId)}`
      if (candidateRef === expectedRef && parseChannelEndpointRef(candidateRef)) {
        resolveMatch({ status: 'OBSERVED', mode, promptMessageId, replyMessageId: msg.message_id, senderBindingVerified: true, challengeMatched: true })
        return true
      }
      return false
    }

    ws = new WsCtor(wsUrl)
    ws.binaryType = 'arraybuffer'
    const opened = await new Promise((resolveOpen) => {
      const rem = deadline - Date.now()
      if (rem <= 0) return resolveOpen(false)
      const t = setTimeout(() => resolveOpen(false), rem)
      const onOpen = () => {
        clearTimeout(t)
        resolveOpen(true)
      }
      const onFail = () => {
        clearTimeout(t)
        resolveOpen(false)
      }
      ws.addEventListener('open', onOpen, { once: true })
      ws.addEventListener('error', onFail, { once: true })
      ws.addEventListener('close', onFail, { once: true })
    })
    if (!opened) {
      return { status: 'FAILED', mode, reason: 'feishu long-connection WebSocket failed to open before deadline', senderBindingVerified: false, challengeMatched: false }
    }

    const pingSec = Number(wsEp.json?.data?.ClientConfig?.PingInterval ?? 120)
    if (Number.isFinite(pingSec) && pingSec > 0) {
      pingTimer = setInterval(() => {
        try {
          if (ws?.readyState === 1) {
            ws.send(encodePbbp2Frame({ seqId: 0n, logId: 0n, service: serviceId, method: 0, headers: [{ key: 'type', value: 'ping' }] }))
          }
        } catch {
          /* ignore */
        }
      }, Math.max(5_000, pingSec * 1_000))
    }

    ws.addEventListener('message', async (evt) => {
      try {
        let bytes
        if (evt.data instanceof Uint8Array) bytes = evt.data
        else if (evt.data instanceof ArrayBuffer) bytes = new Uint8Array(evt.data)
        else if (typeof evt.data?.arrayBuffer === 'function') bytes = new Uint8Array(await evt.data.arrayBuffer())
        else return
        const frame = decodePbbp2Frame(bytes)
        if (frame.method !== 1) return
        const headerMap = new Map(frame.headers.map((h) => [h.key, h.value]))
        let payloadBytes = frame.payload
        const sum = Number(headerMap.get('sum') ?? 1)
        const seq = Number(headerMap.get('seq') ?? 0)
        const mid = headerMap.get('message_id') ?? ''
        if (sum > 1 && mid) {
          if (!Number.isInteger(sum) || sum > 64 || !Number.isInteger(seq) || seq < 0 || seq >= sum) return
          const slots = chunkCache.get(mid) ?? Array.from({ length: sum }, () => null)
          slots[seq] = payloadBytes
          chunkCache.set(mid, slots)
          if (slots.some((s) => s === null)) return
          chunkCache.delete(mid)
          payloadBytes = concatBytes(slots)
        }
        // Acknowledge receipt so Feishu marks the long-connection event delivered cleanly.
        try {
          if (ws?.readyState === 1) {
            ws.send(
              encodePbbp2Frame({
                seqId: frame.seqId,
                logId: frame.logId,
                service: frame.service,
                method: 1,
                headers: [...frame.headers, { key: 'biz_rt', value: '0' }],
                payload: new TextEncoder().encode(JSON.stringify({ code: 200 })),
              }),
            )
          }
        } catch {
          /* ignore */
        }
        if (headerMap.get('type') && headerMap.get('type') !== 'event') return
        const evJson = JSON.parse(new TextDecoder().decode(payloadBytes))
        if (!promptMessageId) bufferedEvents.push(evJson)
        else tryMatchEvent(evJson)
      } catch {
        /* ignore malformed frames */
      }
    })

    const headers = { authorization: `Bearer ${tenantToken}`, 'content-type': 'application/json' }
    const receiveIdType = mode === 'group' ? 'chat_id' : 'open_id'
    const receiveId = mode === 'group' ? cfg.groupChatId : cfg.expectedHumanOpenId
    const promptText =
      mode === 'group'
        ? `[conductable E04-feishu] Reply to this message and @mention this bot with "${opts.challenge}".`
        : `[conductable E04-feishu] Reply to this message with "${opts.challenge}".`
    const send = await fetchJsonWithDeadline(
      fetchFn,
      `${base}/open-apis/im/v1/messages?receive_id_type=${receiveIdType}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          receive_id: receiveId,
          msg_type: 'text',
          content: JSON.stringify({ text: promptText }),
        }),
      },
      deadline,
    )
    promptMessageId = isNonBlankString(send.json?.data?.message_id) ? send.json.data.message_id : ''
    if (mode === 'dm' && isNonBlankString(send.json?.data?.chat_id)) {
      p2pChatId = send.json.data.chat_id
    }
    if (send.timedOut || !send.ok || send.json?.code !== 0 || !promptMessageId) {
      return { status: 'FAILED', mode, reason: send.timedOut ? 'feishu sendMessage timed out' : `feishu sendMessage failed (HTTP ${send.status})`, senderBindingVerified: false, challengeMatched: false }
    }

    for (const evJson of bufferedEvents) {
      if (tryMatchEvent(evJson)) return await matchPromise
    }
    bufferedEvents.length = 0

    const timeoutReason =
      mode === 'group'
        ? 'timed out waiting for registered Feishu human @mention reply via long-connection'
        : 'timed out waiting for registered Feishu human DM reply via long-connection'
    const rem = deadline - Date.now()
    if (rem <= 0) {
      return { status: 'FAILED', mode, promptMessageId, reason: timeoutReason, senderBindingVerified: false, challengeMatched: false }
    }
    let timeoutHandle = null
    const wsClosedPromise = new Promise((r) => {
      if (ws.readyState !== 1) return r({ closed: true })
      ws.addEventListener('close', () => r({ closed: true }), { once: true })
      ws.addEventListener('error', () => r({ closed: true }), { once: true })
    })
    const outcome = await Promise.race([
      matchPromise,
      wsClosedPromise,
      new Promise((r) => {
        timeoutHandle = setTimeout(() => r(null), rem)
      }),
    ])
    if (timeoutHandle) clearTimeout(timeoutHandle)
    if (outcome && !outcome.closed) return outcome
    if (outcome?.closed) {
      return { status: 'FAILED', mode, promptMessageId, reason: 'feishu long-connection closed before receiving reply', senderBindingVerified: false, challengeMatched: false }
    }
    return { status: 'FAILED', mode, promptMessageId, reason: timeoutReason, senderBindingVerified: false, challengeMatched: false }
  } finally {
    if (pingTimer) clearInterval(pingTimer)
    try {
      ws?.close()
    } catch {
      /* ignore */
    }
    tenantToken = ''
  }
}

function writeRowArtifacts(testId, runId, payload, traceLines, evidenceRoot, writeManifest) {
  const dir = evidenceRoot ? join(evidenceRoot, testId, runId) : join('artifacts', 'evidence', testId, runId)
  mkdirSync(dir, { recursive: true })
  const logPath = join(dir, 'redacted.log')
  const tracePath = join(dir, 'trace.jsonl')
  writeFileSync(logPath, `[${testId}] status=${payload.status} credentialsPresent=${payload.environment.credentialsPresent}\n`, 'utf8')
  writeFileSync(tracePath, traceLines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8')
  if (writeManifest) {
    if (evidenceRoot) {
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ requirement: 'R06', test: testId, mode: 'real', ...payload, trace: [tracePath] }, null, 2) + '\n', 'utf8')
    } else {
      writeEvidence({
      requirement: 'R06',
      test: testId,
      command: 'pnpm test:smoke:channels',
      mode: 'real',
      runId,
      ...payload,
      trace: [tracePath],
    })
    }
  }
  return { dir, logPath, tracePath }
}

let lastRunSecrets = []

/** Execute the live channel connectivity smoke for `E04-channels` and `E04-feishu`. */
export async function runChannelsLiveSmoke(options = {}) {
  const runId = options.runId ?? new Date().toISOString().replace(/[:.]/g, '-')
  const challenge = options.challenge ?? `ack-${runId.replace(/[^A-Za-z0-9]/g, '').slice(-8)}`
  const writeChannelsManifest = options.writeChannelsManifest ?? Boolean(options.evidenceRoot)
  lastRunSecrets = []
  const loaded = loadProfileChannelCredentials(options)

  if (!loaded.ok) {
    const chPayload = {
      status: 'NOT_VERIFIED',
      environment: { credentialsPresent: false },
      expected: { liveConnectivity: { telegram: 'OBSERVED', discord: 'OBSERVED' }, canaryScanClean: true },
      actual: { credentialsPresent: false, networkCallsAttempted: 0, liveConnectivity: { telegram: 'NOT_VERIFIED', discord: 'NOT_VERIFIED' } },
      notes: loaded.reason,
    }
    const fsPayload = {
      status: 'NOT_VERIFIED',
      environment: { credentialsPresent: false },
      expected: { liveConnectivity: { feishu: 'OBSERVED' }, canaryScanClean: true },
      actual: {
        credentialsPresent: false,
        networkCallsAttempted: 0,
        liveConnectivity: { feishu: 'NOT_VERIFIED' },
        distinctHumanRoutingVerified: false,
        cardCallbackVerified: false,
        groupImpersonationRefused: false,
        fourSecretIsolationVerified: false,
      },
      notes: loaded.reason,
    }
    const chDir = writeRowArtifacts('E04-channels', runId, chPayload, [{ event: 'smoke/skip', reason: loaded.reason }], options.evidenceRoot, writeChannelsManifest)
    const fsDir = writeRowArtifacts('E04-feishu', runId, fsPayload, [{ event: 'smoke/skip', reason: loaded.reason }], options.evidenceRoot, true)
    return {
      runId,
      channels: { ...chPayload, runId, trace: [chDir.tracePath] },
      feishu: { ...fsPayload, runId, trace: [fsDir.tracePath] },
      cliResult: { ...chPayload, runId, exitStatus: 'NOT_VERIFIED', trace: [chDir.tracePath] },
      dirs: [chDir.dir, fsDir.dir],
    }
  }

  const secretBag = []
  if (isNonBlankString(loaded.telegram?.botToken)) secretBag.push({ label: 'telegramBotToken', value: loaded.telegram.botToken })
  if (isNonBlankString(loaded.telegram?.webhookSecret)) secretBag.push({ label: 'telegramWebhookSecret', value: loaded.telegram.webhookSecret })
  if (isNonBlankString(loaded.discord?.botToken)) secretBag.push({ label: 'discordBotToken', value: loaded.discord.botToken })
  if (isNonBlankString(loaded.feishu?.appSecret)) secretBag.push({ label: 'feishuAppSecret', value: loaded.feishu.appSecret })
  if (isNonBlankString(loaded.feishu?.verificationToken)) secretBag.push({ label: 'feishuVerificationToken', value: loaded.feishu.verificationToken })
  if (isNonBlankString(loaded.feishu?.encryptKey)) secretBag.push({ label: 'feishuEncryptKey', value: loaded.feishu.encryptKey })

  const probeOpts = { ...options, runId, challenge }
  const tgRes = loaded.telegram ? await runTelegramProbe(loaded.telegram, probeOpts) : { status: 'NOT_VERIFIED', senderBindingVerified: false, challengeMatched: false }
  const dcRes = loaded.discord ? await runDiscordProbe(loaded.discord, probeOpts) : { status: 'NOT_VERIFIED', senderBindingVerified: false, challengeMatched: false }
  const fsRes = loaded.feishu ? await runFeishuProbe(loaded.feishu, probeOpts, secretBag) : { status: 'NOT_VERIFIED', senderBindingVerified: false, challengeMatched: false }

  const chCreds = Boolean(loaded.telegram && loaded.discord)
  const chFailed = tgRes.status === 'FAILED' || dcRes.status === 'FAILED'
  const fsCreds = Boolean(loaded.feishu)
  const fsFailed = fsRes.status === 'FAILED'

  // Honest evidence: raw connectivity probes NEVER claim full E04 PASS; they report FAIL on
  // failure or NOT_VERIFIED with observed liveConnectivity facts until full adapter-routed E04 runs.
  const chPayload = {
    status: chFailed ? 'FAIL' : 'NOT_VERIFIED',
    environment: { credentialsPresent: chCreds },
    expected: { liveConnectivity: { telegram: 'OBSERVED', discord: 'OBSERVED' }, canaryScanClean: true },
    actual: {
      credentialsPresent: chCreds,
      liveConnectivity: { telegram: tgRes, discord: dcRes },
      canaryScanClean: true,
    },
    notes: chFailed
      ? 'Telegram or Discord live connectivity probe failed.'
      : 'Live connectivity observed only; full adapter-routed two-human E04-channels acceptance remains NOT_VERIFIED.',
  }
  const fsPayload = {
    status: fsFailed ? 'FAIL' : 'NOT_VERIFIED',
    environment: { credentialsPresent: fsCreds },
    expected: { liveConnectivity: { feishu: 'OBSERVED' }, canaryScanClean: true },
    actual: {
      credentialsPresent: fsCreds,
      liveConnectivity: { feishu: fsRes },
      distinctHumanRoutingVerified: false,
      cardCallbackVerified: false,
      groupImpersonationRefused: false,
      fourSecretIsolationVerified: false,
      canaryScanClean: true,
    },
    notes: fsFailed
      ? 'Feishu/Lark live connectivity probe failed.'
      : 'Live connectivity observed only; full adapter-routed two-human card/impersonation/4-secret E04-feishu acceptance remains NOT_VERIFIED.',
  }

  const chTrace = [{ event: 'smoke/done', test: 'E04-channels', telegram: tgRes.status, discord: dcRes.status }]
  const fsTrace = [{ event: 'smoke/done', test: 'E04-feishu', feishu: fsRes.status }]
  if (options.injectTraceHook) {
    chTrace.push(...options.injectTraceHook('E04-channels'))
    fsTrace.push(...options.injectTraceHook('E04-feishu'))
  }

  const chDir = writeRowArtifacts('E04-channels', runId, chPayload, chTrace, options.evidenceRoot, writeChannelsManifest)
  const fsDir = writeRowArtifacts('E04-feishu', runId, fsPayload, fsTrace, options.evidenceRoot, true)

  let finalCh = chPayload
  let finalFs = fsPayload
  const scan = scanEvidenceForSecrets([chPayload, fsPayload], [chDir.dir, fsDir.dir], secretBag)
  if (!scan.clean) {
    const safeReason = 'secret leak detected'
    // Replace tainted payloads and disk artifacts completely with minimal safe failure records.
    finalCh = {
      status: 'FAIL',
      environment: { credentialsPresent: chCreds },
      expected: null,
      actual: { canaryScanClean: false, redactedOnCanaryHit: true },
      notes: safeReason,
    }
    finalFs = {
      status: 'FAIL',
      environment: { credentialsPresent: fsCreds },
      expected: null,
      actual: {
        canaryScanClean: false,
        redactedOnCanaryHit: true,
        distinctHumanRoutingVerified: false,
        cardCallbackVerified: false,
        groupImpersonationRefused: false,
        fourSecretIsolationVerified: false,
      },
      notes: safeReason,
    }
    writeRowArtifacts('E04-channels', runId, finalCh, [{ event: 'smoke/canary_fail', hitCount: scan.hitCount }], options.evidenceRoot, writeChannelsManifest)
    writeRowArtifacts('E04-feishu', runId, finalFs, [{ event: 'smoke/canary_fail', hitCount: scan.hitCount }], options.evidenceRoot, true)
    const rescan = scanEvidenceForSecrets([finalCh, finalFs], [chDir.dir, fsDir.dir], secretBag)
    if (!rescan.clean) {
      // Wipe all tainted files in the current run directories only, write minimal secret-free FAIL
      // manifests with a fixed safe command, sweep any non-manifest files, and verify final bytes.
      rmSync(chDir.dir, { recursive: true, force: true })
      rmSync(fsDir.dir, { recursive: true, force: true })
      const sweepToManifestOnly = (d) => {
        if (!existsSync(d)) return
        for (const entry of readdirSync(d)) {
          if (entry !== 'manifest.json') rmSync(join(d, entry), { recursive: true, force: true })
        }
      }
      if (options.evidenceRoot) {
        if (writeChannelsManifest) {
          mkdirSync(chDir.dir, { recursive: true })
          writeFileSync(join(chDir.dir, 'manifest.json'), JSON.stringify({ requirement: 'R06', test: 'E04-channels', runId, command: 'pnpm test:smoke:channels', mode: 'real', ...finalCh, trace: [] }, null, 2) + '\n', 'utf8')
          sweepToManifestOnly(chDir.dir)
        }
        mkdirSync(fsDir.dir, { recursive: true })
        writeFileSync(join(fsDir.dir, 'manifest.json'), JSON.stringify({ requirement: 'R06', test: 'E04-feishu', runId, command: 'pnpm test:smoke:channels', mode: 'real', ...finalFs, trace: [] }, null, 2) + '\n', 'utf8')
        sweepToManifestOnly(fsDir.dir)
      } else {
        writeEvidence({ requirement: 'R06', test: 'E04-feishu', runId, command: 'pnpm test:smoke:channels', mode: 'real', ...finalFs, trace: [] })
        sweepToManifestOnly(fsDir.dir)
      }
      const postSweep = scanEvidenceForSecrets([], [fsDir.dir], secretBag)
      if (!postSweep.clean) {
        rmSync(fsDir.dir, { recursive: true, force: true })
      }
      lastRunSecrets = secretBag
      return {
        runId,
        channels: { ...finalCh, runId, trace: [] },
        feishu: { ...finalFs, runId, trace: [] },
        cliResult: { ...finalCh, runId, exitStatus: 'FAIL', trace: [] },
        dirs: [chDir.dir, fsDir.dir],
      }
    }
  }

  // Keep E04-channels row status independent of E04-feishu while propagating any configured-platform
  // failure via `exitStatus` so scripts/smoke.mjs exits 1 without corrupting E04-channels's manifest.
  const exitStatus = finalCh.status === 'FAIL' || finalFs.status === 'FAIL' ? 'FAIL' : finalCh.status
  lastRunSecrets = secretBag
  return {
    runId,
    channels: { ...finalCh, runId, trace: [chDir.tracePath] },
    feishu: { ...finalFs, runId, trace: [fsDir.tracePath] },
    cliResult: { ...finalCh, runId, exitStatus, trace: [chDir.tracePath] },
    dirs: [chDir.dir, fsDir.dir],
  }
}

/** Driver entry point invoked by `scripts/smoke.mjs channels` (single writer + shared runId). */
export async function run() {
  const res = await runChannelsLiveSmoke({ writeChannelsManifest: false })
  return res.cliResult
}

/**
 * Post-write verification hook invoked by `scripts/smoke.mjs` AFTER the final manifest.json is
 * written. On a hit, wipes tainted log/trace files in `writtenDir` and retains secrets for the
 * dispatcher's `finalCheck: true` rescan before clearing them.
 */
export async function postWriteVerify(writtenDir, opts = {}) {
  const scan = scanEvidenceForSecrets([], [writtenDir], lastRunSecrets)
  if (opts.finalCheck) {
    lastRunSecrets = []
    const files = existsSync(writtenDir) ? readdirSync(writtenDir) : []
    if (!scan.clean || files.length !== 1 || files[0] !== 'manifest.json') {
      return { ok: false, reason: 'final post-write verification failed' }
    }
    return { ok: true }
  }
  if (!scan.clean) {
    return { ok: false, reason: 'secret leak detected' }
  }
  lastRunSecrets = []
  return { ok: true }
}
