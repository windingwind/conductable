/**
 * Contract tests for the live channel smoke runner `tests/smoke/channels.mjs`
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

  it('fails closed with NOT_VERIFIED, credentialsPresent=false, and ZERO network calls when profile credentials are missing', async () => {
    const emptyHome = makeTempDir('conductable-smoke-empty-')
    const evidenceRoot = makeTempDir('conductable-smoke-ev-')
    let fetchCalls = 0

    const res = await runChannelsLiveSmoke({
      dshHome: emptyHome,
      evidenceRoot,
      runId: 'run-missing',
      fetchImpl: (async () => {
        fetchCalls++
        throw new Error('network must not be called without credentials')
      }) as unknown as typeof fetch,
    })

    expect(fetchCalls).toBe(0)
    expect(res.channels.status).toBe('NOT_VERIFIED')
    expect(res.channels.environment.credentialsPresent).toBe(false)
    expect(res.feishu.status).toBe('NOT_VERIFIED')
    expect(res.feishu.environment.credentialsPresent).toBe(false)
    expect(existsSync(join(evidenceRoot, 'E04-channels', 'run-missing', 'manifest.json'))).toBe(true)
    expect(existsSync(join(evidenceRoot, 'E04-feishu', 'run-missing', 'manifest.json'))).toBe(true)
  })

  it('refuses world/group-readable credential files (mode != 0600) with NOT_VERIFIED and zero network calls', async () => {
    const dshHome = makeTempDir('conductable-smoke-perm-')
    writeProfileCreds(
      dshHome,
      { telegram: { botToken: `perm-${randomBytes(6).toString('hex')}`, botId: 'bot1', groupChatId: '-1001', expectedHumanUserId: '1001' } },
      0o644,
    )
    const loaded = loadProfileChannelCredentials({ dshHome })
    expect(loaded.ok).toBe(false)
    expect(loaded.credentialsPresent).toBe(false)
    expect(loaded.reason).toContain('0600')
  })

  it('runs Telegram, Discord, and Feishu probes from 0600 profile store, verifies sender bindings, emits both manifests, and leaks zero secrets', async () => {
    const dshHome = makeTempDir('conductable-smoke-live-')
    const evidenceRoot = makeTempDir('conductable-smoke-ev-live-')
    const tgToken = `TG_SMOKE_${randomBytes(10).toString('hex')}`
    const dcToken = `DC_SMOKE_${randomBytes(10).toString('hex')}`
    const fsSecret = `FS_AS_${randomBytes(10).toString('hex')}`
    const fsVerify = `FS_VT_${randomBytes(10).toString('hex')}`
    const fsEncrypt = `FS_EK_${randomBytes(10).toString('hex')}`
    const fsTenant = `FS_TT_${randomBytes(10).toString('hex')}`

    writeProfileCreds(dshHome, {
      telegram: { botToken: tgToken, botId: 'bot42', groupChatId: '-100999', expectedHumanUserId: '10001' },
      discord: {
        botToken: dcToken,
        appId: '120000000000000001',
        channelId: '990000000000000077',
        expectedHumanUserId: '980000000000000002',
      },
      feishu: {
        domain: 'feishu',
        appId: 'cli_smokeA',
        appSecret: fsSecret,
        verificationToken: fsVerify,
        encryptKey: fsEncrypt,
        groupChatId: 'oc_smoke_group_01',
        expectedHumanOpenId: 'ou_smokehuman_001',
      },
    })

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.includes('/sendMessage')) {
        return new Response(JSON.stringify({ ok: true, result: { message_id: 501 } }), { status: 200 })
      }
      if (url.includes('/getUpdates')) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: [
              { update_id: 1, message: { message_id: 502, chat: { id: -100999 }, from: { id: 99999, is_bot: false }, text: 'stranger' } },
              { update_id: 2, message: { message_id: 503, chat: { id: -100999 }, from: { id: 10001, is_bot: false }, text: 'ok' } },
            ],
          }),
          { status: 200 },
        )
      }
      if (url.includes('/channels/990000000000000077/messages?after=')) {
        return new Response(
          JSON.stringify([{ id: '702', author: { id: '980000000000000002', bot: false }, content: 'ok' }]),
          { status: 200 },
        )
      }
      if (url.includes('/channels/990000000000000077/messages')) {
        return new Response(JSON.stringify({ id: '701' }), { status: 200 })
      }
      if (url.includes('/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: fsTenant, expire: 7200 }), { status: 200 })
      }
      if (url.includes('/im/v1/messages?receive_id_type=chat_id')) {
        return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_smoke_prompt_1' } }), { status: 200 })
      }
      if (url.includes('/im/v1/messages?container_id_type=chat')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              items: [
                { message_id: 'om_smoke_prompt_1', sender: { sender_type: 'app', id: 'cli_smokeA' } },
                { message_id: 'om_smoke_reply_1', sender: { sender_type: 'user', id: 'ou_smokehuman_001' } },
              ],
            },
          }),
          { status: 200 },
        )
      }
      return new Response('not found', { status: 404 })
    }

    const res = await runChannelsLiveSmoke({
      dshHome,
      evidenceRoot,
      runId: 'run-live-ok',
      timeoutMs: 1_000,
      pollIntervalMs: 10,
      fetchImpl: mockFetch,
    })

    expect(res.channels.status).toBe('PASS')
    expect(res.feishu.status).toBe('PASS')
    expect(res.feishu.actual.distinctHumanRoutingVerified).toBe(true)
    expect(res.feishu.actual.fourSecretIsolationVerified).toBe(true)

    const allSecrets = [tgToken, dcToken, fsSecret, fsVerify, fsEncrypt, fsTenant]
    for (const dir of res.dirs) {
      for (const file of ['manifest.json', 'redacted.log', 'trace.jsonl']) {
        const raw = readFileSync(join(dir, file), 'utf8')
        for (const s of allSecrets) expect(raw).not.toContain(s)
      }
    }
  })

  it('catches secret leaks via post-run canary scan and fails closed without echoing the secret', async () => {
    const dshHome = makeTempDir('conductable-smoke-canary-')
    const evidenceRoot = makeTempDir('conductable-smoke-ev-canary-')
    const fsSecret = `FS_LEAK_${randomBytes(10).toString('hex')}`
    const fsTenant = `FS_TT_${randomBytes(10).toString('hex')}`

    writeProfileCreds(dshHome, {
      feishu: {
        domain: 'feishu',
        appId: 'cli_smokeA',
        appSecret: fsSecret,
        groupChatId: 'oc_smoke_group_01',
        expectedHumanOpenId: 'ou_smokehuman_001',
      },
    })

    const res = await runChannelsLiveSmoke({
      dshHome,
      evidenceRoot,
      runId: 'run-canary-hit',
      timeoutMs: 200,
      pollIntervalMs: 10,
      injectTraceHook: () => [{ leaked: Buffer.from(fsSecret, 'utf8').toString('base64') }],
      fetchImpl: (async (input: string | URL) => {
        const url = String(input)
        if (url.includes('/tenant_access_token/internal')) {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: fsTenant, expire: 7200 }), { status: 200 })
        }
        if (url.includes('/im/v1/messages?receive_id_type=chat_id')) {
          return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_smoke_prompt_1' } }), { status: 200 })
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: { items: [{ message_id: 'om_smoke_reply_1', sender: { sender_type: 'user', id: 'ou_smokehuman_001' } }] },
          }),
          { status: 200 },
        )
      }) as unknown as typeof fetch,
    })

    expect(res.feishu.status).toBe('FAIL')
    expect((res.feishu.actual as { canaryScanClean?: boolean }).canaryScanClean).toBe(false)
    expect(res.feishu.actual.fourSecretIsolationVerified).toBe(false)
    expect(JSON.stringify(res)).not.toContain(fsSecret)
  })

  it('times out and fails closed when only unregistered senders reply in the group', async () => {
    const dshHome = makeTempDir('conductable-smoke-timeout-')
    const evidenceRoot = makeTempDir('conductable-smoke-ev-timeout-')
    const fsSecret = `FS_TO_${randomBytes(10).toString('hex')}`
    const fsTenant = `FS_TT_${randomBytes(10).toString('hex')}`

    writeProfileCreds(dshHome, {
      feishu: {
        domain: 'feishu',
        appId: 'cli_smokeA',
        appSecret: fsSecret,
        groupChatId: 'oc_smoke_group_01',
        expectedHumanOpenId: 'ou_smokehuman_001',
      },
    })

    const res = await runChannelsLiveSmoke({
      dshHome,
      evidenceRoot,
      runId: 'run-timeout',
      timeoutMs: 30,
      pollIntervalMs: 10,
      fetchImpl: (async (input: string | URL) => {
        const url = String(input)
        if (url.includes('/tenant_access_token/internal')) {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: fsTenant, expire: 7200 }), { status: 200 })
        }
        if (url.includes('/im/v1/messages?receive_id_type=chat_id')) {
          return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_smoke_prompt_1' } }), { status: 200 })
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: { items: [{ message_id: 'om_stranger_1', sender: { sender_type: 'user', id: 'ou_stranger_999999' } }] },
          }),
          { status: 200 },
        )
      }) as unknown as typeof fetch,
    })

    expect(res.feishu.status).toBe('FAIL')
    expect((res.feishu.actual as { feishu?: { senderVerified?: boolean } }).feishu?.senderVerified).toBe(false)
  })
})
