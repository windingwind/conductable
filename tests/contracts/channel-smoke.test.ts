/**
 * Contract tests for the live channel connectivity smoke runner `tests/smoke/channels.mjs`
 * (`E04-channels`, `E04-feishu`, ADR-0013, D315/D316).
 */
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  loadProfileChannelCredentials,
  requirement,
  runChannelsLiveSmoke,
  test as smokeTestId,
} from '../smoke/channels.mjs'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function writeProfileCreds(dshHome: string, data: Record<string, unknown>, mode = 0o600): string {
  const dir = join(dshHome, 'data', 'profiles', 'web', 'conductable-channels')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const credPath = join(dir, 'credentials.json')
  writeFileSync(credPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode })
  chmodSync(credPath, mode)
  return credPath
}

describe('tests/smoke/channels.mjs live channel smoke runner contract (E04-channels & E04-feishu)', () => {
  it('exports scripts/smoke.mjs contract identifiers', () => {
    expect(requirement).toBe('R06')
    expect(smokeTestId).toBe('E04-channels')
  })

  it('fails closed with NOT_VERIFIED, credentialsPresent=false, and ZERO network calls for missing, blank, wrong-type, or non-0600 credentials', async () => {
    const emptyHome = makeTempDir('conductable-smoke-empty-')
    const evidenceRoot = makeTempDir('conductable-smoke-ev-')
    let fetchCalls = 0
    const spyFetch = (async () => {
      fetchCalls++
      throw new Error('network must not be called')
    }) as unknown as typeof fetch

    const res = await runChannelsLiveSmoke({ dshHome: emptyHome, evidenceRoot, runId: 'run-missing', fetchImpl: spyFetch })
    expect(fetchCalls).toBe(0)
    expect(res.channels.status).toBe('NOT_VERIFIED')
    expect(res.channels.environment.credentialsPresent).toBe(false)
    expect(res.feishu.status).toBe('NOT_VERIFIED')
    expect(res.feishu.environment.credentialsPresent).toBe(false)
    expect(existsSync(join(evidenceRoot, 'E04-channels', 'run-missing', 'manifest.json'))).toBe(true)
    expect(existsSync(join(evidenceRoot, 'E04-feishu', 'run-missing', 'manifest.json'))).toBe(true)

    // Whitespace-only & wrong-type fields fail closed with 0 network calls
    const blankHome = makeTempDir('conductable-smoke-blank-')
    writeProfileCreds(blankHome, {
      telegram: { botToken: '   ', botId: 'bot1', groupChatId: '-1001', expectedHumanUserId: '1001' },
      discord: { botToken: 12345, appId: '120000000000000001', channelId: '990000000000000077', expectedHumanUserId: '980000000000000002' },
    })
    const blankRes = await runChannelsLiveSmoke({ dshHome: blankHome, evidenceRoot, runId: 'run-blank', fetchImpl: spyFetch })
    expect(fetchCalls).toBe(0)
    expect(blankRes.channels.status).toBe('NOT_VERIFIED')
    expect(blankRes.channels.environment.credentialsPresent).toBe(false)

    // Non-0600 permissions fail closed
    const permHome = makeTempDir('conductable-smoke-perm-')
    writeProfileCreds(
      permHome,
      { telegram: { botToken: `perm-${randomBytes(6).toString('hex')}`, botId: 'bot1', groupChatId: '-1001', expectedHumanUserId: '1001' } },
      0o644,
    )
    const loaded = loadProfileChannelCredentials({ dshHome: permHome })
    expect(loaded.ok).toBe(false)
    expect(loaded.reason).toContain('0600')
  })

  it('requires reply reference + per-run challenge (rejects stale/unrelated messages), records honest NOT_VERIFIED connectivity facts, and leaks zero secrets', async () => {
    const dshHome = makeTempDir('conductable-smoke-live-')
    const evidenceRoot = makeTempDir('conductable-smoke-ev-live-')
    const tgToken = `TG_SMOKE_${randomBytes(10).toString('hex')}`
    const dcToken = `DC_SMOKE_${randomBytes(10).toString('hex')}`
    const fsSecret = `FS_AS_${randomBytes(10).toString('hex')}`
    const fsTenant = `FS_TT_${randomBytes(10).toString('hex')}`
    const challenge = 'ack-test1234'

    writeProfileCreds(dshHome, {
      telegram: { botToken: tgToken, botId: 'bot42', groupChatId: '-100999', expectedHumanUserId: '10001' },
      discord: { botToken: dcToken, appId: '120000000000000001', channelId: '990000000000000077', expectedHumanUserId: '980000000000000002' },
      feishu: { domain: 'feishu', appId: 'cli_smokeA', appSecret: fsSecret, groupChatId: 'oc_smoke_group_01', expectedHumanOpenId: 'ou_smokehuman_001' },
    })

    // First verify stale/unrelated messages from the CORRECT user do NOT count as replies
    const staleRes = await runChannelsLiveSmoke({
      dshHome,
      evidenceRoot,
      runId: 'run-stale',
      challenge,
      timeoutMs: 40,
      pollIntervalMs: 10,
      fetchImpl: (async (input: string | URL) => {
        const url = String(input)
        if (url.includes('/sendMessage')) return new Response(JSON.stringify({ ok: true, result: { message_id: 501 } }), { status: 200 })
        if (url.includes('/getUpdates')) {
          return new Response(
            JSON.stringify({
              ok: true,
              result: [{ update_id: 1, message: { message_id: 400, chat: { id: -100999 }, from: { id: 10001, is_bot: false }, reply_to_message: { message_id: 399 }, text: 'unrelated' } }],
            }),
            { status: 200 },
          )
        }
        if (url.includes('/channels/990000000000000077/messages?after=')) {
          return new Response(JSON.stringify([{ id: '702', author: { id: '980000000000000002', bot: false }, content: 'unrelated' }]), { status: 200 })
        }
        if (url.includes('/channels/990000000000000077/messages')) return new Response(JSON.stringify({ id: '701' }), { status: 200 })
        if (url.includes('/tenant_access_token/internal')) return new Response(JSON.stringify({ code: 0, tenant_access_token: fsTenant, expire: 7200 }), { status: 200 })
        if (url.includes('/im/v1/messages?receive_id_type=chat_id')) return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_prompt_1' } }), { status: 200 })
        return new Response(JSON.stringify({ code: 0, data: { items: [{ message_id: 'om_stale_1', sender: { sender_type: 'user', id: 'ou_smokehuman_001' }, body: { content: '{"text":"unrelated"}' } }] } }), { status: 200 })
      }) as unknown as typeof fetch,
    })
    expect(staleRes.channels.status).toBe('FAIL')
    expect(staleRes.feishu.status).toBe('FAIL')

    // Now supply valid reply-referenced + challenge-bearing replies from registered humans
    const okRes = await runChannelsLiveSmoke({
      dshHome,
      evidenceRoot,
      runId: 'run-live-ok',
      challenge,
      timeoutMs: 1_000,
      pollIntervalMs: 10,
      fetchImpl: (async (input: string | URL) => {
        const url = String(input)
        if (url.includes('/sendMessage')) return new Response(JSON.stringify({ ok: true, result: { message_id: 501 } }), { status: 200 })
        if (url.includes('/getUpdates')) {
          return new Response(
            JSON.stringify({
              ok: true,
              result: [{ update_id: 2, message: { message_id: 503, chat: { id: -100999 }, from: { id: 10001, is_bot: false }, reply_to_message: { message_id: 501 }, text: challenge } }],
            }),
            { status: 200 },
          )
        }
        if (url.includes('/channels/990000000000000077/messages?after=')) {
          return new Response(
            JSON.stringify([{ id: '702', author: { id: '980000000000000002', bot: false }, message_reference: { message_id: '701' }, content: challenge }]),
            { status: 200 },
          )
        }
        if (url.includes('/channels/990000000000000077/messages')) return new Response(JSON.stringify({ id: '701' }), { status: 200 })
        if (url.includes('/tenant_access_token/internal')) return new Response(JSON.stringify({ code: 0, tenant_access_token: fsTenant, expire: 7200 }), { status: 200 })
        if (url.includes('/im/v1/messages?receive_id_type=chat_id')) return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_prompt_1' } }), { status: 200 })
        return new Response(
          JSON.stringify({
            code: 0,
            data: { items: [{ message_id: 'om_reply_1', parent_id: 'om_prompt_1', sender: { sender_type: 'user', id: 'ou_smokehuman_001' }, body: { content: JSON.stringify({ text: challenge }) } }] },
          }),
          { status: 200 },
        )
      }) as unknown as typeof fetch,
    })

    // Honest evidence: raw connectivity probes observe connectivity and keep aggregate E04 NOT_VERIFIED
    expect(okRes.channels.status).toBe('NOT_VERIFIED')
    expect((okRes.channels.actual.liveConnectivity as { telegram: { status: string }; discord: { status: string } }).telegram.status).toBe('OBSERVED')
    expect((okRes.channels.actual.liveConnectivity as { telegram: { status: string }; discord: { status: string } }).discord.status).toBe('OBSERVED')
    expect(okRes.feishu.status).toBe('NOT_VERIFIED')
    expect((okRes.feishu.actual.liveConnectivity as { feishu: { status: string } }).feishu.status).toBe('OBSERVED')
    // Unexercised E04-feishu sub-criteria MUST remain false (never fabricated!)
    expect(okRes.feishu.actual.distinctHumanRoutingVerified).toBe(false)
    expect(okRes.feishu.actual.cardCallbackVerified).toBe(false)
    expect(okRes.feishu.actual.groupImpersonationRefused).toBe(false)
    expect(okRes.feishu.actual.fourSecretIsolationVerified).toBe(false)

    for (const dir of okRes.dirs) {
      for (const file of ['manifest.json', 'redacted.log', 'trace.jsonl']) {
        const raw = readFileSync(join(dir, file), 'utf8')
        for (const s of [tgToken, dcToken, fsSecret, fsTenant]) expect(raw).not.toContain(s)
      }
    }
  })

  it('rejects a late valid reply after timeoutMs and propagates E04-feishu FAIL to cliResult on mixed outcomes', async () => {
    const dshHome = makeTempDir('conductable-smoke-late-')
    const evidenceRoot = makeTempDir('conductable-smoke-ev-late-')
    const tgToken = `TG_LATE_${randomBytes(8).toString('hex')}`
    const dcToken = `DC_LATE_${randomBytes(8).toString('hex')}`
    const fsSecret = `FS_MIX_${randomBytes(8).toString('hex')}`
    const challenge = 'ack-late1234'

    writeProfileCreds(dshHome, {
      telegram: { botToken: tgToken, botId: 'bot42', groupChatId: '-100999', expectedHumanUserId: '10001' },
    })
    const lateRes = await runChannelsLiveSmoke({
      dshHome,
      evidenceRoot,
      runId: 'run-late',
      challenge,
      timeoutMs: 15,
      pollIntervalMs: 5,
      fetchImpl: (async (input: string | URL) => {
        const url = String(input)
        if (url.includes('/sendMessage')) return new Response(JSON.stringify({ ok: true, result: { message_id: 501 } }), { status: 200 })
        await new Promise((r) => setTimeout(r, 60))
        return new Response(
          JSON.stringify({
            ok: true,
            result: [{ update_id: 2, message: { message_id: 503, chat: { id: -100999 }, from: { id: 10001, is_bot: false }, reply_to_message: { message_id: 501 }, text: challenge } }],
          }),
          { status: 200 },
        )
      }) as unknown as typeof fetch,
    })
    expect(lateRes.channels.status).toBe('FAIL')

    // Mixed result: Telegram & Discord observed, Feishu token code 999 fails -> cliResult propagates FAIL
    writeProfileCreds(dshHome, {
      telegram: { botToken: tgToken, botId: 'bot42', groupChatId: '-100999', expectedHumanUserId: '10001' },
      discord: { botToken: dcToken, appId: '120000000000000001', channelId: '990000000000000077', expectedHumanUserId: '980000000000000002' },
      feishu: { domain: 'feishu', appId: 'cli_smokeA', appSecret: fsSecret, groupChatId: 'oc_smoke_group_01', expectedHumanOpenId: 'ou_smokehuman_001' },
    })
    const mixedRes = await runChannelsLiveSmoke({
      dshHome,
      evidenceRoot,
      runId: 'run-mixed',
      challenge,
      timeoutMs: 500,
      pollIntervalMs: 10,
      writeChannelsManifest: false,
      fetchImpl: (async (input: string | URL) => {
        const url = String(input)
        if (url.includes('/sendMessage')) return new Response(JSON.stringify({ ok: true, result: { message_id: 501 } }), { status: 200 })
        if (url.includes('/getUpdates')) {
          return new Response(JSON.stringify({ ok: true, result: [{ update_id: 2, message: { message_id: 503, chat: { id: -100999 }, from: { id: 10001, is_bot: false }, reply_to_message: { message_id: 501 }, text: challenge } }] }), { status: 200 })
        }
        if (url.includes('/channels/990000000000000077/messages?after=')) {
          return new Response(JSON.stringify([{ id: '702', author: { id: '980000000000000002', bot: false }, message_reference: { message_id: '701' }, content: challenge }]), { status: 200 })
        }
        if (url.includes('/channels/990000000000000077/messages')) return new Response(JSON.stringify({ id: '701' }), { status: 200 })
        return new Response(JSON.stringify({ code: 999, msg: 'invalid app_secret' }), { status: 200 })
      }) as unknown as typeof fetch,
    })
    expect(mixedRes.channels.status).toBe('NOT_VERIFIED')
    expect(mixedRes.feishu.status).toBe('FAIL')
    expect(mixedRes.cliResult.status).toBe('FAIL')
    // Single writer: when writeChannelsManifest=false, E04-channels manifest.json is left to scripts/smoke.mjs
    expect(existsSync(join(evidenceRoot, 'E04-channels', 'run-mixed', 'manifest.json'))).toBe(false)
    expect(existsSync(join(evidenceRoot, 'E04-feishu', 'run-mixed', 'manifest.json'))).toBe(true)
  })

  it('catches secret leaks via post-run canary scan and fails closed without echoing the secret', async () => {
    const dshHome = makeTempDir('conductable-smoke-canary-')
    const evidenceRoot = makeTempDir('conductable-smoke-ev-canary-')
    const fsSecret = `FS_LEAK_${randomBytes(10).toString('hex')}`
    const fsTenant = `FS_TT_${randomBytes(10).toString('hex')}`
    const challenge = 'ack-canary01'

    writeProfileCreds(dshHome, {
      feishu: { domain: 'feishu', appId: 'cli_smokeA', appSecret: fsSecret, groupChatId: 'oc_smoke_group_01', expectedHumanOpenId: 'ou_smokehuman_001' },
    })

    const res = await runChannelsLiveSmoke({
      dshHome,
      evidenceRoot,
      runId: 'run-canary-hit',
      challenge,
      timeoutMs: 300,
      pollIntervalMs: 10,
      injectTraceHook: () => [{ leaked: Buffer.from(fsSecret, 'utf8').toString('base64') }],
      fetchImpl: (async (input: string | URL) => {
        const url = String(input)
        if (url.includes('/tenant_access_token/internal')) return new Response(JSON.stringify({ code: 0, tenant_access_token: fsTenant, expire: 7200 }), { status: 200 })
        if (url.includes('/im/v1/messages?receive_id_type=chat_id')) return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_prompt_1' } }), { status: 200 })
        return new Response(JSON.stringify({ code: 0, data: { items: [{ message_id: 'om_reply_1', parent_id: 'om_prompt_1', sender: { sender_type: 'user', id: 'ou_smokehuman_001' }, body: { content: JSON.stringify({ text: challenge }) } }] } }), { status: 200 })
      }) as unknown as typeof fetch,
    })

    expect(res.feishu.status).toBe('FAIL')
    expect((res.feishu.actual as { canaryScanClean?: boolean }).canaryScanClean).toBe(false)
    expect(res.cliResult.status).toBe('FAIL')
    expect(JSON.stringify(res)).not.toContain(fsSecret)
  })
})
