#!/usr/bin/env node
/**
 * Guided live channel session runner (owner D325, G2 DM-only + extensible for G3 pairing & G1 commands).
 *
 * Runs Telegram, Discord, and Feishu probes in sequence, prints clear per-step instructions for
 * the participating humans (reply / press button), runs a post-write canary scan, and writes ONE
 * combined manifest under `artifacts/evidence/E04-channel-session/<runId>/manifest.json`.
 *
 * Usage:
 *   node tests/smoke/channel-session.mjs [--dsh-home <path>] [--profile <name>] [--timeout-ms <ms>]
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertSafeProfilePath } from './channel-credentials.mjs'
import {
  loadProfileChannelCredentials,
  runDiscordProbe,
  runFeishuProbe,
  runTelegramProbe,
  scanEvidenceForSecrets,
} from './channels.mjs'

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const DEFAULT_TIMEOUT_MS = 180_000

function isNonBlank(v) {
  return typeof v === 'string' && v.trim().length > 0
}

/** Parse CLI arguments. Requires --dsh-home or CONDUCTABLE_TEST_DSH_HOME; never echoes rejected args. */
export function parseSessionArgs(argv, env = process.env) {
  let dshHome = null
  let profile = 'web'
  let timeoutMs = DEFAULT_TIMEOUT_MS

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--dsh-home') {
      const next = argv[++i]
      if (!isNonBlank(next) || next.startsWith('--')) return { ok: false, error: '--dsh-home requires a path' }
      dshHome = next.trim()
    } else if (arg === '--profile') {
      const next = argv[++i]
      if (!isNonBlank(next) || next.startsWith('--')) return { ok: false, error: '--profile requires a profile name' }
      profile = next.trim()
    } else if (arg === '--timeout-ms') {
      const next = argv[++i]
      const parsed = Number(next)
      if (!Number.isInteger(parsed) || parsed < 10 || parsed > 1_800_000) {
        return { ok: false, error: '--timeout-ms must be an integer between 10 and 1800000' }
      }
      timeoutMs = parsed
    } else if (arg === '-h' || arg === '--help') {
      return { ok: false, help: true, error: '' }
    } else if (arg.startsWith('-')) {
      return { ok: false, error: 'unknown option' }
    } else {
      return { ok: false, error: 'unexpected argument' }
    }
  }

  if (!SAFE_SEGMENT_RE.test(profile) || profile.includes('..')) {
    return { ok: false, error: 'invalid --profile name' }
  }
  const envHome = typeof env.CONDUCTABLE_TEST_DSH_HOME === 'string' ? env.CONDUCTABLE_TEST_DSH_HOME.trim() : ''
  const resolvedHome = dshHome ?? envHome
  if (!isNonBlank(resolvedHome)) {
    return { ok: false, error: '--dsh-home or CONDUCTABLE_TEST_DSH_HOME is required' }
  }
  return { ok: true, dshHome: resolvedHome, profile, timeoutMs }
}

/**
 * Default ordered G2 steps. Future G3 (pairing) and G1 (commands) steps append to this same
 * `{ id, phase, channel, title, instructions(mode), run(ctx) }` descriptor contract.
 */
export function buildDefaultSessionSteps() {
  return [
    {
      id: 'g2-telegram-connectivity',
      phase: 'G2',
      channel: 'telegram',
      title: 'Telegram live reply & sender binding',
      instructions: (mode) =>
        mode === 'group'
          ? 'Human: open the Telegram test group and reply directly to the bot prompt message with the challenge token.'
          : 'Human: open your Telegram DM with the test bot and reply directly to the prompt message with the challenge token.',
      run: (ctx) => runTelegramProbe(ctx.credentials.telegram, ctx.probeOpts),
    },
    {
      id: 'g2-discord-connectivity',
      phase: 'G2',
      channel: 'discord',
      title: 'Discord live reply & sender binding',
      instructions: (mode) =>
        mode === 'group'
          ? 'Human: open the Discord test channel and reply directly to the bot prompt message with the challenge token.'
          : 'Human: open your Discord DM with the test bot and reply directly to the prompt message with the challenge token.',
      run: (ctx) => runDiscordProbe(ctx.credentials.discord, ctx.probeOpts),
    },
    {
      id: 'g2-feishu-connectivity',
      phase: 'G2',
      channel: 'feishu',
      title: 'Feishu/Lark live reply & sender binding',
      instructions: (mode) =>
        mode === 'group'
          ? 'Human: open the Feishu test group, reply directly to the bot prompt message, and @mention the bot with the challenge token (or press the card button when prompted in later phases).'
          : 'Human: open your Feishu DM with the test bot and reply directly to the prompt message with the challenge token (or press the card button when prompted in later phases).',
      run: (ctx) => runFeishuProbe(ctx.credentials.feishu, ctx.probeOpts, ctx.secretBag),
    },
    {
      id: 'g3-channel-pairing',
      phase: 'G3',
      channel: null,
      title: 'Channel DM /pair <code> binding',
      instructions: () =>
        'Human: send "/pair <code>" in a direct message (DM) to the bot (never in a group; never paste the code into agent chat).',
      run: async (ctx) => {
        if (typeof ctx.pairingHandler !== 'function') {
          return { status: 'NOT_VERIFIED', reason: 'live pairing handler not attached', senderBindingVerified: false, challengeMatched: false }
        }
        return ctx.pairingHandler(ctx)
      },
    },
  ]
}

function collectSecrets(loaded) {
  const bag = []
  if (isNonBlank(loaded.telegram?.botToken)) bag.push({ label: 'telegramBotToken', value: loaded.telegram.botToken })
  if (isNonBlank(loaded.telegram?.webhookSecret)) bag.push({ label: 'telegramWebhookSecret', value: loaded.telegram.webhookSecret })
  if (isNonBlank(loaded.discord?.botToken)) bag.push({ label: 'discordBotToken', value: loaded.discord.botToken })
  if (isNonBlank(loaded.feishu?.appSecret)) bag.push({ label: 'feishuAppSecret', value: loaded.feishu.appSecret })
  if (isNonBlank(loaded.feishu?.verificationToken)) bag.push({ label: 'feishuVerificationToken', value: loaded.feishu.verificationToken })
  if (isNonBlank(loaded.feishu?.encryptKey)) bag.push({ label: 'feishuEncryptKey', value: loaded.feishu.encryptKey })
  return bag
}

function buildBaseVersions() {
  return { node: process.versions.node }
}

function writeSingleManifest(dir, manifest) {
  mkdirSync(dir, { recursive: true })
  const manifestPath = join(dir, 'manifest.json')
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  return manifestPath
}

/**
 * Run the guided live channel session sequentially and emit ONE combined manifest.
 * Accepts optional `extraSteps` so G3 (pairing) and G1 (commands) plug into the same session.
 */
export async function runGuidedChannelSession(options = {}) {
  const stdout = options.stdout ?? process.stdout
  const runId = options.runId ?? new Date().toISOString().replace(/[:.]/g, '-')
  const challenge = options.challenge ?? `ack-${runId.replace(/[^A-Za-z0-9]/g, '').slice(-8)}`
  const evidenceRoot = options.evidenceRoot ?? join('artifacts', 'evidence')
  const runDir = join(evidenceRoot, 'E04-channel-session', runId)
  const dshHome = options.dshHome ?? ''
  const profileName = options.profile ?? 'web'

  let pathError = null
  try {
    assertSafeProfilePath(dshHome, profileName)
  } catch (err) {
    pathError = err instanceof Error ? err.message : 'unsafe credential path'
  }

  const loaded = pathError
    ? { ok: false, credentialsPresent: false, reason: pathError }
    : loadProfileChannelCredentials({ dshHome, profileName })

  const steps = [...buildDefaultSessionSteps(), ...(options.extraSteps ?? [])]
  const plannedPhases = {
    G2: 'active',
    G3: typeof options.pairingHandler === 'function' || steps.some((s) => s.phase === 'G3' && s.id !== 'g3-channel-pairing') ? 'active' : 'pending',
    G1: steps.some((s) => s.phase === 'G1') ? 'active' : 'pending',
  }

  if (!loaded.ok) {
    stdout.write(`Guided channel session skipped: ${loaded.reason}\n`)
    const manifest = {
      requirement: 'R06',
      test: 'E04-channel-session',
      command: 'node tests/smoke/channel-session.mjs',
      mode: 'real',
      runId,
      status: 'NOT_VERIFIED',
      versions: buildBaseVersions(),
      environment: { credentialsPresent: false, os: process.platform, arch: process.arch },
      plannedPhases,
      steps: steps.map((s) => ({ id: s.id, phase: s.phase, channel: s.channel, status: 'NOT_VERIFIED', reason: loaded.reason })),
      notes: loaded.reason,
    }
    const manifestPath = writeSingleManifest(runDir, manifest)
    return { runId, exitCode: 3, manifest, manifestPath, dir: runDir }
  }

  const secretBag = collectSecrets(loaded)
  if (Array.isArray(options.extraSecrets)) {
    for (const s of options.extraSecrets) {
      if (s && isNonBlank(s.label) && isNonBlank(s.value)) secretBag.push({ label: s.label, value: s.value })
    }
  }
  const stepResults = []
  const probeOpts = {
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    pollIntervalMs: options.pollIntervalMs,
    fetchImpl: options.fetchImpl,
    wsImpl: options.wsImpl,
    telegramBaseUrl: options.telegramBaseUrl,
    discordBaseUrl: options.discordBaseUrl,
    feishuBaseUrl: options.feishuBaseUrl,
    runId,
    challenge,
  }

  let secretLeakDetected = false
  let capturedOutput = ''
  const emit = (line) => {
    const text = String(line)
    if (!scanEvidenceForSecrets([text], [], secretBag).clean) {
      secretLeakDetected = true
      const safeLine = '[suppressed: secret leak detected]\n'
      capturedOutput += safeLine
      stdout.write(safeLine)
      return
    }
    capturedOutput += text
    stdout.write(text)
  }

  emit(`=== Conductable Guided Channel Session (${runId}) ===\n`)
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]
    const num = `${i + 1}/${steps.length}`
    if (step.channel && !loaded[step.channel]) {
      emit(`[Step ${num}] ${step.title}: SKIPPED (credentials not configured)\n`)
      stepResults.push({ id: step.id, phase: step.phase, channel: step.channel, mode: null, status: 'NOT_VERIFIED', reason: 'not configured' })
      continue
    }
    const mode = step.channel ? (loaded.modes?.[step.channel] ?? 'dm') : null
    emit(`[Step ${num}] ${step.title}${mode ? ` (${mode} mode)` : ''}\n`)
    emit(`  -> ${step.instructions(mode)}\n`)
    let res
    try {
      res = await step.run({ credentials: loaded, mode, probeOpts, secretBag, emit, pairingHandler: options.pairingHandler })
    } catch {
      res = { status: 'FAILED', mode, reason: 'step execution error', senderBindingVerified: false, challengeMatched: false }
    }
    let safeReason = res?.reason
    if (safeReason && !scanEvidenceForSecrets([safeReason], [], secretBag).clean) {
      secretLeakDetected = true
      safeReason = 'secret leak detected'
    }
    const stepStatus = res?.status ?? 'FAILED'
    emit(`  => Result: ${stepStatus}${safeReason ? ` (${safeReason})` : ''}\n`)
    stepResults.push({
      id: step.id,
      phase: step.phase,
      channel: step.channel ?? null,
      mode: res?.mode ?? mode,
      status: stepStatus,
      senderBindingVerified: Boolean(res?.senderBindingVerified),
      challengeMatched: Boolean(res?.challengeMatched),
      ...(safeReason ? { reason: safeReason } : {}),
    })
  }

  const anyFailed = secretLeakDetected || stepResults.some((r) => r.status === 'FAILED' || r.status === 'FAIL')
  const makeRedactedFailManifest = () => ({
    requirement: 'R06',
    test: 'E04-channel-session',
    command: 'node tests/smoke/channel-session.mjs',
    mode: 'real',
    runId,
    status: 'FAIL',
    versions: buildBaseVersions(),
    environment: { credentialsPresent: true, os: process.platform, arch: process.arch },
    actual: { canaryScanClean: false, redactedOnCanaryHit: true },
    notes: 'secret leak detected',
  })

  let manifest = {
    requirement: 'R06',
    test: 'E04-channel-session',
    command: 'node tests/smoke/channel-session.mjs',
    mode: 'real',
    runId,
    status: anyFailed ? 'FAIL' : 'NOT_VERIFIED',
    versions: buildBaseVersions(),
    environment: { credentialsPresent: true, os: process.platform, arch: process.arch, modes: loaded.modes },
    plannedPhases,
    steps: stepResults,
    actual: { canaryScanClean: !secretLeakDetected },
    notes: anyFailed
      ? 'One or more guided channel session steps failed.'
      : 'Guided live connectivity observed; aggregate acceptance stays NOT_VERIFIED until full E04/G3/G1 checks complete.',
  }

  // Pre-write canary scan prevents tainted bytes from ever landing on disk.
  const preScan = scanEvidenceForSecrets([manifest, capturedOutput], [], secretBag)
  if (secretLeakDetected || !preScan.clean) {
    rmSync(runDir, { recursive: true, force: true })
    manifest = makeRedactedFailManifest()
    const manifestPath = writeSingleManifest(runDir, manifest)
    const postRedactedScan = scanEvidenceForSecrets([manifest], [runDir], secretBag)
    if (!postRedactedScan.clean) rmSync(runDir, { recursive: true, force: true })
    return { runId, exitCode: 1, manifest, manifestPath, dir: runDir }
  }

  let manifestPath = writeSingleManifest(runDir, manifest)
  const postScan = scanEvidenceForSecrets([manifest, capturedOutput], [runDir], secretBag)
  if (!postScan.clean) {
    rmSync(runDir, { recursive: true, force: true })
    manifest = makeRedactedFailManifest()
    manifestPath = writeSingleManifest(runDir, manifest)
    return { runId, exitCode: 1, manifest, manifestPath, dir: runDir }
  }

  emit(`Manifest written: ${manifestPath}\n`)
  return { runId, exitCode: anyFailed ? 1 : 0, manifest, manifestPath, dir: runDir }
}

/** CLI entry point for `node tests/smoke/channel-session.mjs`. */
export async function runGuidedChannelSessionCli(argv = process.argv.slice(2), deps = {}) {
  const env = deps.env ?? process.env
  const stdout = deps.stdout ?? process.stdout
  const stderr = deps.stderr ?? process.stderr

  const parsed = parseSessionArgs(argv, env)
  if (!parsed.ok) {
    const usage =
      'Usage: node tests/smoke/channel-session.mjs [--dsh-home <path>] [--profile <name>] [--timeout-ms <ms>]\n'
    if (parsed.help) {
      stdout.write(usage)
      return 0
    }
    stderr.write(`Error: ${parsed.error}\n${usage}`)
    return 2
  }

  const res = await runGuidedChannelSession({
    ...deps,
    dshHome: parsed.dshHome,
    profile: parsed.profile,
    timeoutMs: parsed.timeoutMs,
    stdout,
  })
  return res.exitCode
}

const isDirectEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isDirectEntry) {
  runGuidedChannelSessionCli().then(
    (code) => { process.exitCode = code },
    () => { process.stderr.write('Error: unexpected failure\n'); process.exitCode = 1 },
  )
}
