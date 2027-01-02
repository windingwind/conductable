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

  const telegramReady = Boolean(
    tg && isNonBlankString(tg.botToken) && isNonBlankString(tg.botId) && isNonBlankString(tg.groupChatId) && isNonBlankString(tg.expectedHumanUserId),
  )
  const discordReady = Boolean(
    dc && isNonBlankString(dc.botToken) && isNonBlankString(dc.appId) && isNonBlankString(dc.channelId) && isNonBlankString(dc.expectedHumanUserId),
  )
  const feishuReady = Boolean(
    fs && isNonBlankString(fs.appId) && isNonBlankString(fs.appSecret) && isNonBlankString(fs.groupChatId) && isNonBlankString(fs.expectedHumanOpenId),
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

async function runTelegramProbe(cfg, opts) {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const pollMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const expectedRef = `telegram:${cfg.botId}:${cfg.expectedHumanUserId}`
  if (!parseChannelEndpointRef(expectedRef)) {
    return { status: 'FAILED', reason: 'configured telegram expectedHumanUserId is not canonical', senderBindingVerified: false, challengeMatched: false }
  }
  const base = (opts.telegramBaseUrl ?? 'https://api.telegram.org').replace(/\/+$/, '')
  const promptText = `[conductable E04-channels] Reply to this message with "${opts.challenge}".`
  const send = await fetchJsonWithDeadline(
    fetchFn,
    `${base}/bot${cfg.botToken}/sendMessage`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: cfg.groupChatId, text: promptText }) },
    deadline,
  )
  if (send.timedOut || !send.ok || !send.json?.ok || !send.json?.result?.message_id) {
    return { status: 'FAILED', reason: send.timedOut ? 'telegram sendMessage timed out' : `telegram sendMessage failed (HTTP ${send.status})`, senderBindingVerified: false, challengeMatched: false }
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
      if (String(msg.chat?.id ?? '') !== String(cfg.groupChatId)) continue
      if (msg.reply_to_message?.message_id !== promptMessageId) continue
      if (!textMatchesChallenge(msg.text, opts.challenge)) continue
      const candidateRef = `telegram:${cfg.botId}:${String(msg.from?.id ?? '')}`
      if (candidateRef === expectedRef && parseChannelEndpointRef(candidateRef)) {
        return { status: 'OBSERVED', promptMessageId, replyMessageId: msg.message_id, senderBindingVerified: true, challengeMatched: true }
      }
    }
    const rem = deadline - Date.now()
    if (rem <= 0) break
    await new Promise((r) => setTimeout(r, Math.min(pollMs, rem)))
  }
  return { status: 'FAILED', promptMessageId, reason: 'timed out waiting for registered Telegram human reply to prompt', senderBindingVerified: false, challengeMatched: false }
}

async function runDiscordProbe(cfg, opts) {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const pollMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const expectedRef = `discord:${cfg.appId}:${cfg.expectedHumanUserId}`
  if (!parseChannelEndpointRef(expectedRef)) {
    return { status: 'FAILED', reason: 'configured discord expectedHumanUserId is not canonical', senderBindingVerified: false, challengeMatched: false }
  }
  const base = (opts.discordBaseUrl ?? 'https://discord.com/api/v10').replace(/\/+$/, '')
  const headers = { authorization: `Bot ${cfg.botToken}`, 'content-type': 'application/json' }
  const send = await fetchJsonWithDeadline(
    fetchFn,
    `${base}/channels/${encodeURIComponent(cfg.channelId)}/messages`,
    { method: 'POST', headers, body: JSON.stringify({ content: `[conductable E04-channels] Reply to this message with "${opts.challenge}".` }) },
    deadline,
  )
  if (send.timedOut || !send.ok || !send.json?.id) {
    return { status: 'FAILED', reason: send.timedOut ? 'discord sendMessage timed out' : `discord sendMessage failed (HTTP ${send.status})`, senderBindingVerified: false, challengeMatched: false }
  }
  const promptMessageId = String(send.json.id)
  while (Date.now() <= deadline) {
    const list = await fetchJsonWithDeadline(
      fetchFn,
      `${base}/channels/${encodeURIComponent(cfg.channelId)}/messages?after=${encodeURIComponent(promptMessageId)}&limit=10`,
      { headers },
      deadline,
    )
    if (list.timedOut) break
    const msgs = Array.isArray(list.json) ? list.json : []
    for (const m of msgs) {
      if (!m?.author || m.author.bot) continue
      if (String(m.message_reference?.message_id ?? '') !== promptMessageId) continue
      if (!textMatchesChallenge(m.content, opts.challenge)) continue
      const candidateRef = `discord:${cfg.appId}:${String(m.author.id ?? '')}`
      if (candidateRef === expectedRef && parseChannelEndpointRef(candidateRef)) {
        return { status: 'OBSERVED', promptMessageId, replyMessageId: String(m.id), senderBindingVerified: true, challengeMatched: true }
      }
    }
    const rem = deadline - Date.now()
    if (rem <= 0) break
    await new Promise((r) => setTimeout(r, Math.min(pollMs, rem)))
  }
  return { status: 'FAILED', promptMessageId, reason: 'timed out waiting for registered Discord human reply to prompt', senderBindingVerified: false, challengeMatched: false }
}

async function runFeishuProbe(cfg, opts, secretBag) {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const pollMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const domain = cfg.domain === 'lark' ? 'lark' : 'feishu'
  const base = (opts.feishuBaseUrl ?? FEISHU_DOMAINS[domain]).replace(/\/+$/, '')
  const expectedRef = `feishu:${cfg.appId}:${cfg.expectedHumanOpenId}`
  if (!parseChannelEndpointRef(expectedRef)) {
    return { status: 'FAILED', reason: 'configured feishu expectedHumanOpenId is not canonical', senderBindingVerified: false, challengeMatched: false }
  }

  let tenantToken = ''
  try {
    const tok = await fetchJsonWithDeadline(
      fetchFn,
      `${base}/open-apis/auth/v3/tenant_access_token/internal`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ app_id: cfg.appId, app_secret: cfg.appSecret }) },
      deadline,
    )
    if (tok.timedOut || !tok.ok || tok.json?.code !== 0 || !isNonBlankString(tok.json?.tenant_access_token)) {
      return { status: 'FAILED', reason: tok.timedOut ? 'feishu token timed out' : `feishu tenant_access_token failed (HTTP ${tok.status})`, senderBindingVerified: false, challengeMatched: false }
    }
    tenantToken = tok.json.tenant_access_token
    secretBag.push({ label: 'feishuTenantAccessToken', value: tenantToken })

    const headers = { authorization: `Bearer ${tenantToken}`, 'content-type': 'application/json' }
    const send = await fetchJsonWithDeadline(
      fetchFn,
      `${base}/open-apis/im/v1/messages?receive_id_type=chat_id`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          receive_id: cfg.groupChatId,
          msg_type: 'text',
          content: JSON.stringify({ text: `[conductable E04-feishu] Reply to this message with "${opts.challenge}".` }),
        }),
      },
      deadline,
    )
    const promptMessageId = send.json?.data?.message_id
    if (send.timedOut || !send.ok || send.json?.code !== 0 || !isNonBlankString(promptMessageId)) {
      return { status: 'FAILED', reason: send.timedOut ? 'feishu sendMessage timed out' : `feishu sendMessage failed (HTTP ${send.status})`, senderBindingVerified: false, challengeMatched: false }
    }

    const startTimeSec = Math.floor(Date.now() / 1000) - 5
    while (Date.now() <= deadline) {
      const list = await fetchJsonWithDeadline(
        fetchFn,
        `${base}/open-apis/im/v1/messages?container_id_type=chat&container_id=${encodeURIComponent(cfg.groupChatId)}&start_time=${startTimeSec}&page_size=20`,
        { headers },
        deadline,
      )
      if (list.timedOut) break
      const items = Array.isArray(list.json?.data?.items) ? list.json.data.items : []
      for (const item of items) {
        if (item.message_id === promptMessageId) continue
        if (item.sender?.sender_type !== 'user') continue
        const replyTarget = item.parent_id ?? item.root_id
        if (replyTarget !== promptMessageId) continue
        const bodyContent = typeof item.body?.content === 'string' ? item.body.content : ''
        if (!textMatchesChallenge(bodyContent, opts.challenge)) continue
        const candidateRef = `feishu:${cfg.appId}:${String(item.sender?.id ?? '')}`
        if (candidateRef === expectedRef && parseChannelEndpointRef(candidateRef)) {
          return { status: 'OBSERVED', promptMessageId, replyMessageId: item.message_id, senderBindingVerified: true, challengeMatched: true }
        }
      }
      const rem = deadline - Date.now()
      if (rem <= 0) break
      await new Promise((r) => setTimeout(r, Math.min(pollMs, rem)))
    }
    return { status: 'FAILED', promptMessageId, reason: 'timed out waiting for registered Feishu human reply to prompt', senderBindingVerified: false, challengeMatched: false }
  } finally {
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
