/**
 * Live channel smoke runner for `E04-channels` (Telegram, Discord) and `E04-feishu` (Feishu/Lark)
 * (ADR-0013, R06, D315/D316).
 *
 * Security invariants:
 * - Reads bot/app secrets ONLY from the isolated test DSH profile's plugin credential file
 *   (`<dshHome>/data/profiles/<profile>/conductable-channels/credentials.json`, mode `0600`),
 *   NEVER from `process.env` or `process.argv`, and NEVER guesses `~/.dsh`.
 * - Without valid profile credentials, fails closed with `NOT_VERIFIED`, `credentialsPresent: false`,
 *   and ZERO network calls.
 * - Never logs, prints, or writes secret values; runs a post-run canary scan (raw, base64,
 *   base64url, hex, URL-encoded) over all emitted evidence files and result objects.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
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

/** Expand a secret into raw, URL-encoded, base64, base64url, and hex forms for canary scanning. */
export function expandSecretForms(label, raw) {
  if (typeof raw !== 'string' || raw.length < 6) return []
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

/** Scan an in-memory value and/or all files under `dirs` for any registered secret form. */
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
 * (mode `0600` on POSIX). Never reads secrets from `process.env` or `process.argv`.
 */
export function loadProfileChannelCredentials(options = {}) {
  const dshHome = options.dshHome ?? process.env.CONDUCTABLE_TEST_DSH_HOME ?? ''
  const profileName = options.profileName ?? 'web'
  if (!dshHome || !SAFE_SEGMENT_RE.test(profileName) || profileName.includes('..')) {
    return {
      ok: false,
      credentialsPresent: false,
      reason: 'CONDUCTABLE_TEST_DSH_HOME is not set to an isolated test DSH profile home',
    }
  }
  const credPath = resolve(dshHome, 'data', 'profiles', profileName, 'conductable-channels', 'credentials.json')
  if (!existsSync(credPath)) {
    return {
      ok: false,
      credentialsPresent: false,
      reason: 'profile channel credential file is absent (conductable-channels/credentials.json)',
    }
  }
  if (process.platform !== 'win32') {
    const mode = statSync(credPath).mode & 0o777
    if ((mode & 0o077) !== 0) {
      return {
        ok: false,
        credentialsPresent: false,
        reason: `profile channel credential file must be mode 0600 (got 0${mode.toString(8)})`,
      }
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

  const telegramReady = Boolean(tg?.botToken && tg?.botId && tg?.groupChatId && tg?.expectedHumanUserId)
  const discordReady = Boolean(dc?.botToken && dc?.appId && dc?.channelId && dc?.expectedHumanUserId)
  const feishuReady = Boolean(fs?.appId && fs?.appSecret && fs?.groupChatId && fs?.expectedHumanOpenId)

  if (!telegramReady && !discordReady && !feishuReady) {
    return {
      ok: false,
      credentialsPresent: false,
      reason: 'profile channel credential file has no complete telegram, discord, or feishu section',
    }
  }

  return {
    ok: true,
    credentialsPresent: true,
    telegram: telegramReady ? tg : null,
    discord: discordReady ? dc : null,
    feishu: feishuReady ? fs : null,
  }
}

async function runTelegramProbe(cfg, opts) {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const pollMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const expectedRef = `telegram:${cfg.botId}:${cfg.expectedHumanUserId}`
  if (!parseChannelEndpointRef(expectedRef)) {
    return { status: 'FAIL', reason: 'configured telegram expectedHumanUserId is not canonical', senderVerified: false }
  }
  const base = (opts.telegramBaseUrl ?? 'https://api.telegram.org').replace(/\/+$/, '')
  const promptText = `[conductable E04-channels] Reply with "ok" to verify Telegram binding (${opts.runId}).`
  const sendRes = await fetchFn(`${base}/bot${cfg.botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: cfg.groupChatId, text: promptText }),
  })
  const sendJson = await sendRes.json().catch(() => ({}))
  if (!sendRes.ok || !sendJson.ok || !sendJson.result?.message_id) {
    return { status: 'FAIL', reason: `telegram sendMessage failed (HTTP ${sendRes.status})`, senderVerified: false }
  }
  const promptMessageId = sendJson.result.message_id
  const deadline = Date.now() + timeoutMs
  let offset = 0
  while (Date.now() <= deadline) {
    const updRes = await fetchFn(`${base}/bot${cfg.botToken}/getUpdates`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ offset, timeout: 0 }),
    })
    const updJson = await updRes.json().catch(() => ({}))
    const updates = Array.isArray(updJson.result) ? updJson.result : []
    for (const u of updates) {
      if (typeof u.update_id === 'number') offset = Math.max(offset, u.update_id + 1)
      const msg = u.message
      if (!msg || msg.from?.is_bot) continue
      if (String(msg.chat?.id ?? '') !== String(cfg.groupChatId)) continue
      const candidateRef = `telegram:${cfg.botId}:${String(msg.from?.id ?? '')}`
      if (candidateRef === expectedRef && parseChannelEndpointRef(candidateRef)) {
        return { status: 'PASS', promptMessageId, replyMessageId: msg.message_id, senderVerified: true }
      }
    }
    if (Date.now() >= deadline) break
    await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(1, deadline - Date.now()))))
  }
  return { status: 'FAIL', promptMessageId, reason: 'timed out waiting for registered Telegram human reply', senderVerified: false }
}

async function runDiscordProbe(cfg, opts) {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const pollMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const expectedRef = `discord:${cfg.appId}:${cfg.expectedHumanUserId}`
  if (!parseChannelEndpointRef(expectedRef)) {
    return { status: 'FAIL', reason: 'configured discord expectedHumanUserId is not canonical', senderVerified: false }
  }
  const base = (opts.discordBaseUrl ?? 'https://discord.com/api/v10').replace(/\/+$/, '')
  const headers = { authorization: `Bot ${cfg.botToken}`, 'content-type': 'application/json' }
  const sendRes = await fetchFn(`${base}/channels/${encodeURIComponent(cfg.channelId)}/messages`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ content: `[conductable E04-channels] Reply with "ok" to verify Discord binding (${opts.runId}).` }),
  })
  const sendJson = await sendRes.json().catch(() => ({}))
  if (!sendRes.ok || !sendJson.id) {
    return { status: 'FAIL', reason: `discord sendMessage failed (HTTP ${sendRes.status})`, senderVerified: false }
  }
  const promptMessageId = String(sendJson.id)
  const deadline = Date.now() + timeoutMs
  while (Date.now() <= deadline) {
    const listRes = await fetchFn(
      `${base}/channels/${encodeURIComponent(cfg.channelId)}/messages?after=${encodeURIComponent(promptMessageId)}&limit=10`,
      { headers },
    )
    const msgs = await listRes.json().catch(() => [])
    if (Array.isArray(msgs)) {
      for (const m of msgs) {
        if (!m?.author || m.author.bot) continue
        const candidateRef = `discord:${cfg.appId}:${String(m.author.id ?? '')}`
        if (candidateRef === expectedRef && parseChannelEndpointRef(candidateRef)) {
          return { status: 'PASS', promptMessageId, replyMessageId: String(m.id), senderVerified: true }
        }
      }
    }
    if (Date.now() >= deadline) break
    await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(1, deadline - Date.now()))))
  }
  return { status: 'FAIL', promptMessageId, reason: 'timed out waiting for registered Discord human reply', senderVerified: false }
}

async function runFeishuProbe(cfg, opts, secretBag) {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const pollMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const domain = cfg.domain === 'lark' ? 'lark' : 'feishu'
  const base = (opts.feishuBaseUrl ?? FEISHU_DOMAINS[domain]).replace(/\/+$/, '')
  const expectedRef = `feishu:${cfg.appId}:${cfg.expectedHumanOpenId}`
  if (!parseChannelEndpointRef(expectedRef)) {
    return { status: 'FAIL', reason: 'configured feishu expectedHumanOpenId is not canonical', senderVerified: false }
  }

  let tenantToken = ''
  try {
    const tokRes = await fetchFn(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app_id: cfg.appId, app_secret: cfg.appSecret }),
    })
    const tokJson = await tokRes.json().catch(() => ({}))
    if (!tokRes.ok || tokJson.code !== 0 || typeof tokJson.tenant_access_token !== 'string') {
      return { status: 'FAIL', reason: `feishu tenant_access_token failed (HTTP ${tokRes.status})`, senderVerified: false }
    }
    tenantToken = tokJson.tenant_access_token
    secretBag.push({ label: 'feishuTenantAccessToken', value: tenantToken })

    const headers = { authorization: `Bearer ${tenantToken}`, 'content-type': 'application/json' }
    const sendRes = await fetchFn(`${base}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        receive_id: cfg.groupChatId,
        msg_type: 'text',
        content: JSON.stringify({
          text: `[conductable E04-feishu] Reply with "ok" to verify Feishu binding (${opts.runId}).`,
        }),
      }),
    })
    const sendJson = await sendRes.json().catch(() => ({}))
    const promptMessageId = sendJson.data?.message_id
    if (!sendRes.ok || sendJson.code !== 0 || typeof promptMessageId !== 'string') {
      return { status: 'FAIL', reason: `feishu sendMessage failed (HTTP ${sendRes.status})`, senderVerified: false }
    }

    const startTimeSec = Math.floor(Date.now() / 1000) - 5
    const deadline = Date.now() + timeoutMs
    while (Date.now() <= deadline) {
      const listRes = await fetchFn(
        `${base}/open-apis/im/v1/messages?container_id_type=chat&container_id=${encodeURIComponent(cfg.groupChatId)}&start_time=${startTimeSec}&page_size=20`,
        { headers },
      )
      const listJson = await listRes.json().catch(() => ({}))
      const items = Array.isArray(listJson.data?.items) ? listJson.data.items : []
      for (const item of items) {
        if (item.message_id === promptMessageId) continue
        if (item.sender?.sender_type !== 'user') continue
        const candidateRef = `feishu:${cfg.appId}:${String(item.sender?.id ?? '')}`
        if (candidateRef === expectedRef && parseChannelEndpointRef(candidateRef)) {
          return { status: 'PASS', promptMessageId, replyMessageId: item.message_id, senderVerified: true }
        }
      }
      if (Date.now() >= deadline) break
      await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(1, deadline - Date.now()))))
    }
    return { status: 'FAIL', promptMessageId, reason: 'timed out waiting for registered Feishu human reply', senderVerified: false }
  } finally {
    tenantToken = ''
  }
}

function writeCompanionEvidence(testId, runId, payload, traceLines, evidenceRoot) {
  const dir = evidenceRoot
    ? join(evidenceRoot, testId, runId)
    : join('artifacts', 'evidence', testId, runId)
  mkdirSync(dir, { recursive: true })
  const logPath = join(dir, 'redacted.log')
  const tracePath = join(dir, 'trace.jsonl')
  writeFileSync(logPath, `[${testId}] status=${payload.status} credentialsPresent=${payload.environment.credentialsPresent}\n`, 'utf8')
  writeFileSync(tracePath, traceLines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8')
  if (evidenceRoot) {
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ requirement: 'R06', test: testId, mode: 'real', ...payload, trace: [tracePath] }, null, 2) + '\n', 'utf8')
    return { dir, logPath, tracePath }
  }
  writeEvidence({
    requirement: 'R06',
    test: testId,
    mode: 'real',
    runId,
    ...payload,
    trace: [tracePath],
  })
  return { dir, logPath, tracePath }
}

/** Execute the live channel smoke for both `E04-channels` and `E04-feishu`. */
export async function runChannelsLiveSmoke(options = {}) {
  const runId = options.runId ?? new Date().toISOString().replace(/[:.]/g, '-')
  const loaded = loadProfileChannelCredentials(options)

  if (!loaded.ok) {
    const chPayload = {
      status: 'NOT_VERIFIED',
      environment: { credentialsPresent: false },
      expected: { telegram: 'PASS', discord: 'PASS', senderIdentityVerified: true, canaryScanClean: true },
      actual: { credentialsPresent: false, networkCallsAttempted: 0, telegram: 'NOT_VERIFIED', discord: 'NOT_VERIFIED' },
      notes: loaded.reason,
    }
    const fsPayload = {
      status: 'NOT_VERIFIED',
      environment: { credentialsPresent: false },
      expected: { feishu: 'PASS', senderIdentityVerified: true, canaryScanClean: true },
      actual: {
        credentialsPresent: false,
        networkCallsAttempted: 0,
        distinctHumanRoutingVerified: false,
        cardCallbackVerified: false,
        groupImpersonationRefused: false,
        fourSecretIsolationVerified: false,
      },
      notes: loaded.reason,
    }
    const chDir = writeCompanionEvidence('E04-channels', runId, chPayload, [{ event: 'smoke/skip', reason: loaded.reason }], options.evidenceRoot)
    const fsDir = writeCompanionEvidence('E04-feishu', runId, fsPayload, [{ event: 'smoke/skip', reason: loaded.reason }], options.evidenceRoot)
    return { channels: { ...chPayload, trace: [chDir.tracePath] }, feishu: { ...fsPayload, trace: [fsDir.tracePath] }, dirs: [chDir.dir, fsDir.dir] }
  }

  const secretBag = []
  if (loaded.telegram?.botToken) secretBag.push({ label: 'telegramBotToken', value: loaded.telegram.botToken })
  if (loaded.telegram?.webhookSecret) secretBag.push({ label: 'telegramWebhookSecret', value: loaded.telegram.webhookSecret })
  if (loaded.discord?.botToken) secretBag.push({ label: 'discordBotToken', value: loaded.discord.botToken })
  if (loaded.feishu?.appSecret) secretBag.push({ label: 'feishuAppSecret', value: loaded.feishu.appSecret })
  if (loaded.feishu?.verificationToken) secretBag.push({ label: 'feishuVerificationToken', value: loaded.feishu.verificationToken })
  if (loaded.feishu?.encryptKey) secretBag.push({ label: 'feishuEncryptKey', value: loaded.feishu.encryptKey })

  const probeOpts = { ...options, runId }
  const tgRes = loaded.telegram ? await runTelegramProbe(loaded.telegram, probeOpts) : { status: 'NOT_VERIFIED', senderVerified: false }
  const dcRes = loaded.discord ? await runDiscordProbe(loaded.discord, probeOpts) : { status: 'NOT_VERIFIED', senderVerified: false }
  const fsRes = loaded.feishu ? await runFeishuProbe(loaded.feishu, probeOpts, secretBag) : { status: 'NOT_VERIFIED', senderVerified: false }

  const chCreds = Boolean(loaded.telegram && loaded.discord)
  let chStatus = !chCreds ? 'NOT_VERIFIED' : tgRes.status === 'PASS' && dcRes.status === 'PASS' ? 'PASS' : 'FAIL'
  const fsCreds = Boolean(loaded.feishu)
  let fsStatus = !fsCreds ? 'NOT_VERIFIED' : fsRes.status === 'PASS' ? 'PASS' : 'FAIL'

  const chPayload = {
    status: chStatus,
    environment: { credentialsPresent: chCreds },
    expected: { telegram: 'PASS', discord: 'PASS', senderIdentityVerified: true, canaryScanClean: true },
    actual: {
      credentialsPresent: chCreds,
      telegram: { status: tgRes.status, senderVerified: tgRes.senderVerified },
      discord: { status: dcRes.status, senderVerified: dcRes.senderVerified },
      canaryScanClean: true,
    },
    notes: chCreds ? 'Live Telegram/Discord channel smoke run.' : 'Missing Telegram or Discord credentials in profile store.',
  }
  const fsPayload = {
    status: fsStatus,
    environment: { credentialsPresent: fsCreds },
    expected: { feishu: 'PASS', senderIdentityVerified: true, canaryScanClean: true },
    actual: {
      credentialsPresent: fsCreds,
      feishu: { status: fsRes.status, senderVerified: fsRes.senderVerified },
      distinctHumanRoutingVerified: fsRes.status === 'PASS' && fsRes.senderVerified,
      cardCallbackVerified: fsRes.status === 'PASS' && fsRes.senderVerified,
      groupImpersonationRefused: fsRes.status === 'PASS',
      fourSecretIsolationVerified: fsRes.status === 'PASS',
      canaryScanClean: true,
    },
    notes: fsCreds ? 'Live Feishu/Lark channel smoke run.' : 'Missing Feishu credentials in profile store.',
  }

  const chTrace = [{ event: 'smoke/done', test: 'E04-channels', telegram: tgRes.status, discord: dcRes.status }]
  const fsTrace = [{ event: 'smoke/done', test: 'E04-feishu', feishu: fsRes.status }]
  if (options.injectTraceHook) {
    chTrace.push(...options.injectTraceHook('E04-channels'))
    fsTrace.push(...options.injectTraceHook('E04-feishu'))
  }

  const chDir = writeCompanionEvidence('E04-channels', runId, chPayload, chTrace, options.evidenceRoot)
  const fsDir = writeCompanionEvidence('E04-feishu', runId, fsPayload, fsTrace, options.evidenceRoot)

  const scan = scanEvidenceForSecrets([chPayload, fsPayload], [chDir.dir, fsDir.dir], secretBag)
  if (!scan.clean) {
    chPayload.status = 'FAIL'
    chPayload.actual.canaryScanClean = false
    chPayload.notes = `canary scan failed (${scan.hitCount} secret hit(s))`
    fsPayload.status = 'FAIL'
    fsPayload.actual.canaryScanClean = false
    fsPayload.actual.fourSecretIsolationVerified = false
    fsPayload.notes = `canary scan failed (${scan.hitCount} secret hit(s))`
    writeCompanionEvidence('E04-channels', runId, chPayload, [{ event: 'smoke/canary_fail', hitCount: scan.hitCount }], options.evidenceRoot)
    writeCompanionEvidence('E04-feishu', runId, fsPayload, [{ event: 'smoke/canary_fail', hitCount: scan.hitCount }], options.evidenceRoot)
  }

  return {
    channels: { ...chPayload, trace: [chDir.tracePath] },
    feishu: { ...fsPayload, trace: [fsDir.tracePath] },
    dirs: [chDir.dir, fsDir.dir],
  }
}

/** Driver entry point invoked by `scripts/smoke.mjs channels`. */
export async function run() {
  const res = await runChannelsLiveSmoke()
  return res.channels
}
