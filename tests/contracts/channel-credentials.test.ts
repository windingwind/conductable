/**
 * Contract tests for the owner-run channel credential setup CLI `tests/smoke/channel-credentials.mjs`
 * (ADR-0013, R06, D315/D316).
 */
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  parseArgs,
  readSecretFromTty,
  resolveCredentialsPath,
  runChannelCredentialsCli,
  saveChannelSection,
} from '../smoke/channel-credentials.mjs'
import { expandSecretForms, loadProfileChannelCredentials } from '../smoke/channels.mjs'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function makeBufferStream() {
  let text = ''
  return {
    stream: {
      write(chunk: string) {
        text += String(chunk)
        return true
      },
    },
    read: () => text,
  }
}

function assertNoSecretLeaks(text: string, secrets: Array<{ label: string; value: string }>) {
  for (const { label, value } of secrets) {
    for (const form of expandSecretForms(label, value)) {
      expect(text, `leaked ${label} form`).not.toContain(form.needle)
    }
  }
}

describe('tests/smoke/channel-credentials.mjs owner-run credential CLI', () => {
  it('round-trips Telegram, Discord, and Feishu through loadProfileChannelCredentials, enforces 0700/0600 modes, merges sections atomically, and never leaks secrets', async () => {
    const dshHome = makeTempDir('conductable-cred-cli-')
    // Plant an unrelated DSH profile file to prove existing credentials are never touched or printed
    const otherSecret = `EXISTING_DSH_${randomBytes(10).toString('hex')}`
    const otherPath = join(dshHome, 'data', 'profiles', 'web', 'other-secret.json')
    mkdirSync(join(dshHome, 'data', 'profiles', 'web'), { recursive: true })
    writeFileSync(otherPath, JSON.stringify({ secret: otherSecret }), 'utf8')

    const tgToken = `123456:TG+Secret/${randomBytes(8).toString('hex')}=`
    const dcToken = `DC.Secret+${randomBytes(10).toString('hex')}=`
    const fsSecret = `FS_AppSec/${randomBytes(10).toString('hex')}+=`
    const fsTenant = `t-tenant_${randomBytes(10).toString('hex')}`
    const allSecrets = [
      { label: 'tgToken', value: tgToken },
      { label: 'dcToken', value: dcToken },
      { label: 'fsSecret', value: fsSecret },
      { label: 'fsTenant', value: fsTenant },
      { label: 'otherSecret', value: otherSecret },
    ]

    // 1. Telegram: getMe derives botId, getUpdates lists group chats and human senders (excluding bots)
    const tgOut = makeBufferStream()
    const tgErr = makeBufferStream()
    const tgPrompts: string[] = []
    const tgCode = await runChannelCredentialsCli(['telegram', '--dsh-home', dshHome, '--profile', 'web'], {
      stdin: { isTTY: true },
      stdout: tgOut.stream,
      stderr: tgErr.stream,
      promptSecret: async () => tgToken,
      promptVisible: async (label: string, def?: string) => {
        tgPrompts.push(`${label}:${def ?? ''}`)
        if (label.includes('groupChatId')) return def || '-100999888'
        return def || '10001'
      },
      fetchImpl: (async (input: string | URL) => {
        const url = String(input)
        if (url.endsWith(`/bot${tgToken}/getMe`)) {
          return new Response(JSON.stringify({ ok: true, result: { id: 777001, is_bot: true, username: 'test_bot' } }), { status: 200 })
        }
        if (url.endsWith(`/bot${tgToken}/getUpdates`)) {
          return new Response(
            JSON.stringify({
              ok: true,
              result: [
                { update_id: 1, message: { chat: { id: -100999888, type: 'supergroup', title: 'QA Group' }, from: { id: 777001, is_bot: true, first_name: 'Bot' } } },
                { update_id: 2, message: { chat: { id: -100999888, type: 'supergroup', title: 'QA Group' }, from: { id: 10001, is_bot: false, first_name: 'Alice', last_name: 'QA' } } },
              ],
            }),
            { status: 200 },
          )
        }
        return new Response('not found', { status: 404 })
      }) as unknown as typeof fetch,
    })
    expect(tgCode).toBe(0)
    expect(tgErr.read()).toBe('')
    expect(tgOut.read()).toContain('QA Group (id: -100999888)')
    expect(tgOut.read()).toContain('Alice QA (id: 10001)')
    expect(tgOut.read()).not.toContain('Bot (id: 777001)')
    expect(tgOut.read()).toContain('saved telegram (group): fields botToken=[REDACTED], botId=[REDACTED], groupChatId=[REDACTED], expectedHumanUserId=[REDACTED]')
    assertNoSecretLeaks(tgOut.read() + tgErr.read(), allSecrets)

    // 2. Discord: validates GET /users/@me and checks appId matches, merging without clobbering telegram
    const dcOut = makeBufferStream()
    const dcErr = makeBufferStream()
    const dcCode = await runChannelCredentialsCli(['discord', '--dsh-home', dshHome], {
      stdin: { isTTY: true },
      stdout: dcOut.stream,
      stderr: dcErr.stream,
      promptSecret: async () => dcToken,
      promptVisible: async (label: string, def?: string) => {
        if (label.includes('appId')) return def || '120000000000000001'
        if (label.includes('channelId')) return '990000000000000077'
        return '980000000000000002'
      },
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const url = String(input)
        const auth = new Headers(init?.headers).get('authorization')
        if (url.endsWith('/users/@me') && auth === `Bot ${dcToken}`) {
          return new Response(JSON.stringify({ id: '120000000000000001', bot: true }), { status: 200 })
        }
        return new Response('unauthorized', { status: 401 })
      }) as unknown as typeof fetch,
    })
    expect(dcCode).toBe(0)
    expect(dcErr.read()).toBe('')
    expect(dcOut.read()).toContain('saved discord (group): fields botToken=[REDACTED], appId=[REDACTED], channelId=[REDACTED], expectedHumanUserId=[REDACTED]')
    assertNoSecretLeaks(dcOut.read() + dcErr.read(), allSecrets)

    // 3. Feishu: validates via tenant_access_token, merging without clobbering telegram/discord
    const fsOut = makeBufferStream()
    const fsErr = makeBufferStream()
    const fsCode = await runChannelCredentialsCli(['feishu', '--dsh-home', dshHome], {
      stdin: { isTTY: true },
      stdout: fsOut.stream,
      stderr: fsErr.stream,
      promptSecret: async () => fsSecret,
      promptVisible: async (label: string, def?: string) => {
        if (label.includes('domain')) return def || 'feishu'
        if (label.includes('appId')) return 'cli_smokeA'
        if (label.includes('groupChatId')) return 'oc_smoke_group_01'
        return 'ou_smokehuman_001'
      },
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const url = String(input)
        const body = JSON.parse(String(init?.body ?? '{}'))
        if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal') && body.app_id === 'cli_smokeA' && body.app_secret === fsSecret) {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: fsTenant, expire: 7200 }), { status: 200 })
        }
        return new Response('forbidden', { status: 403 })
      }) as unknown as typeof fetch,
    })
    expect(fsCode).toBe(0)
    expect(fsErr.read()).toBe('')
    expect(fsOut.read()).toContain('saved feishu (group): fields domain=[REDACTED], appId=[REDACTED], appSecret=[REDACTED], groupChatId=[REDACTED], expectedHumanOpenId=[REDACTED]')
    assertNoSecretLeaks(fsOut.read() + fsErr.read(), allSecrets)

    // Verify modes (0700 dir, 0600 file), zero leftover temp files, and untouched sibling DSH credential file
    const credPath = resolveCredentialsPath(dshHome, 'web')
    const credDir = join(dshHome, 'data', 'profiles', 'web', 'conductable-channels')
    expect(readdirSync(credDir)).toEqual(['credentials.json'])
    if (process.platform !== 'win32') {
      expect(statSync(credDir).mode & 0o777).toBe(0o700)
      expect(statSync(credPath).mode & 0o777).toBe(0o600)
    }
    expect(readFileSync(otherPath, 'utf8')).toBe(JSON.stringify({ secret: otherSecret }))

    // Round-trip through loadProfileChannelCredentials (exact schema compatibility)
    const loaded = loadProfileChannelCredentials({ dshHome, profileName: 'web' })
    expect(loaded.ok).toBe(true)
    expect(loaded.credentialsPresent).toBe(true)
    expect(loaded.telegram).toEqual({
      botToken: tgToken,
      botId: '777001',
      groupChatId: '-100999888',
      expectedHumanUserId: '10001',
    })
    expect(loaded.discord).toEqual({
      botToken: dcToken,
      appId: '120000000000000001',
      channelId: '990000000000000077',
      expectedHumanUserId: '980000000000000002',
    })
    expect(loaded.feishu).toEqual({
      domain: 'feishu',
      appId: 'cli_smokeA',
      appSecret: fsSecret,
      groupChatId: 'oc_smoke_group_01',
      expectedHumanOpenId: 'ou_smokehuman_001',
    })

    // --check mode reports all sections complete with ZERO values/secrets
    const checkOut = makeBufferStream()
    const checkErr = makeBufferStream()
    const checkCode = await runChannelCredentialsCli(['--check', '--dsh-home', dshHome], {
      stdin: { isTTY: false },
      stdout: checkOut.stream,
      stderr: checkErr.stream,
    })
    expect(checkCode).toBe(0)
    expect(checkOut.read()).toContain('telegram: complete (group)')
    expect(checkOut.read()).toContain('discord: complete (group)')
    expect(checkOut.read()).toContain('feishu: complete (group)')
    for (const forbidden of ['777001', '-100999888', '10001', '120000000000000001', 'cli_smokeA', 'oc_smoke_group_01', 'ou_smokehuman_001']) {
      expect(checkOut.read()).not.toContain(forbidden)
    }
    assertNoSecretLeaks(checkOut.read() + checkErr.read(), allSecrets)
  })

  it('supports DM-only sections (no groupChatId/channelId), round-trips through loadProfileChannelCredentials, and reports dm mode in --check without leaking values', async () => {
    const dshHome = makeTempDir('conductable-cred-dm-')
    const tgToken = `123456:TG_DM_${randomBytes(8).toString('hex')}`
    const dcToken = `DC_DM_${randomBytes(10).toString('hex')}`
    const fsSecret = `FS_DM_${randomBytes(10).toString('hex')}`
    const fsTenant = `t-dm_${randomBytes(10).toString('hex')}`
    const allSecrets = [
      { label: 'tgToken', value: tgToken },
      { label: 'dcToken', value: dcToken },
      { label: 'fsSecret', value: fsSecret },
      { label: 'fsTenant', value: fsTenant },
    ]

    const tgOut = makeBufferStream()
    const tgCode = await runChannelCredentialsCli(['telegram', '--dsh-home', dshHome], {
      stdin: { isTTY: true },
      stdout: tgOut.stream,
      stderr: makeBufferStream().stream,
      promptSecret: async () => tgToken,
      promptVisible: async (label: string, def?: string) => (label.includes('groupChatId') ? '' : def || '10001'),
      fetchImpl: (async (input: string | URL) => {
        const url = String(input)
        if (url.endsWith('/getMe')) return new Response(JSON.stringify({ ok: true, result: { id: 777001 } }), { status: 200 })
        return new Response(JSON.stringify({ ok: true, result: [{ update_id: 1, message: { chat: { id: 10001, type: 'private' }, from: { id: 10001, is_bot: false, first_name: 'Alice' } } }] }), { status: 200 })
      }) as unknown as typeof fetch,
    })
    expect(tgCode).toBe(0)
    expect(tgOut.read()).toContain('saved telegram (dm):')

    const dcOut = makeBufferStream()
    const dcCode = await runChannelCredentialsCli(['discord', '--dsh-home', dshHome], {
      stdin: { isTTY: true },
      stdout: dcOut.stream,
      stderr: makeBufferStream().stream,
      promptSecret: async () => dcToken,
      promptVisible: async (label: string, def?: string) => {
        if (label.includes('appId')) return def || '120000000000000001'
        if (label.includes('channelId')) return ''
        return '980000000000000002'
      },
      fetchImpl: (async () => new Response(JSON.stringify({ id: '120000000000000001', bot: true }), { status: 200 })) as unknown as typeof fetch,
    })
    expect(dcCode).toBe(0)
    expect(dcOut.read()).toContain('saved discord (dm):')

    const fsOut = makeBufferStream()
    const fsCode = await runChannelCredentialsCli(['feishu', '--dsh-home', dshHome], {
      stdin: { isTTY: true },
      stdout: fsOut.stream,
      stderr: makeBufferStream().stream,
      promptSecret: async () => fsSecret,
      promptVisible: async (label: string, def?: string) => {
        if (label.includes('domain')) return def || 'feishu'
        if (label.includes('appId')) return 'cli_smokeA'
        if (label.includes('groupChatId')) return ''
        return 'ou_smokehuman_001'
      },
      fetchImpl: (async () => new Response(JSON.stringify({ code: 0, tenant_access_token: fsTenant, expire: 7200 }), { status: 200 })) as unknown as typeof fetch,
    })
    expect(fsCode).toBe(0)
    expect(fsOut.read()).toContain('saved feishu (dm):')

    const loaded = loadProfileChannelCredentials({ dshHome, profileName: 'web' })
    expect(loaded.ok).toBe(true)
    expect(loaded.modes).toEqual({ telegram: 'dm', discord: 'dm', feishu: 'dm' })
    expect(loaded.telegram).toEqual({ botToken: tgToken, botId: '777001', expectedHumanUserId: '10001' })
    expect(loaded.discord).toEqual({ botToken: dcToken, appId: '120000000000000001', expectedHumanUserId: '980000000000000002' })
    expect(loaded.feishu).toEqual({ domain: 'feishu', appId: 'cli_smokeA', appSecret: fsSecret, expectedHumanOpenId: 'ou_smokehuman_001' })

    const checkOut = makeBufferStream()
    const checkCode = await runChannelCredentialsCli(['--check', '--dsh-home', dshHome], {
      stdin: { isTTY: false },
      stdout: checkOut.stream,
      stderr: makeBufferStream().stream,
    })
    expect(checkCode).toBe(0)
    expect(checkOut.read()).toContain('telegram: complete (dm)')
    expect(checkOut.read()).toContain('discord: complete (dm)')
    expect(checkOut.read()).toContain('feishu: complete (dm)')
    assertNoSecretLeaks(tgOut.read() + dcOut.read() + fsOut.read() + checkOut.read(), allSecrets)
  })

  it('refuses non-TTY stdin (both unit and piped subprocess), unknown secret flags, and symlink targets without network calls', async () => {
    const dshHome = makeTempDir('conductable-cred-notty-')
    let fetchCalls = 0
    const spyFetch = (async () => {
      fetchCalls++
      throw new Error('must not call network')
    }) as unknown as typeof fetch

    const out = makeBufferStream()
    const err = makeBufferStream()
    const code = await runChannelCredentialsCli(['telegram', '--dsh-home', dshHome], {
      stdin: { isTTY: false },
      stdout: out.stream,
      stderr: err.stream,
      fetchImpl: spyFetch,
    })
    expect(code).toBe(2)
    expect(fetchCalls).toBe(0)
    expect(err.read()).toContain('TTY')
    expect(existsSync(resolveCredentialsPath(dshHome, 'web'))).toBe(false)

    // Subprocess with piped secret stdin MUST refuse and never echo the piped secret
    const repoRoot = resolve(import.meta.dirname, '../..')
    const pipedSecret = `PIPED_SECRET_${randomBytes(8).toString('hex')}`
    const child = spawnSync(
      process.execPath,
      [resolve(repoRoot, 'tests/smoke/channel-credentials.mjs'), 'telegram', '--dsh-home', dshHome],
      { input: `${pipedSecret}\n`, encoding: 'utf8' },
    )
    expect(child.status).toBe(2)
    expect(child.stderr).toContain('TTY')
    assertNoSecretLeaks(child.stdout + child.stderr, [{ label: 'pipedSecret', value: pipedSecret }])
    expect(existsSync(resolveCredentialsPath(dshHome, 'web'))).toBe(false)

    // Missing --dsh-home and CONDUCTABLE_TEST_DSH_HOME MUST fail closed in both write and --check modes with zero I/O
    expect(parseArgs(['feishu'], {}).ok).toBe(false)
    expect(parseArgs(['--check'], {}).ok).toBe(false)
    const noHomeWrite = await runChannelCredentialsCli(['feishu'], {
      env: {},
      stdin: { isTTY: true },
      stdout: makeBufferStream().stream,
      stderr: makeBufferStream().stream,
      fetchImpl: spyFetch,
    })
    const noHomeCheck = await runChannelCredentialsCli(['--check'], {
      env: {},
      stdin: { isTTY: false },
      stdout: makeBufferStream().stream,
      stderr: makeBufferStream().stream,
      fetchImpl: spyFetch,
    })
    expect(noHomeWrite).toBe(2)
    expect(noHomeCheck).toBe(2)
    expect(fetchCalls).toBe(0)

    // Rejected unknown flags and stray positional args MUST NOT echo canaries in subprocess output
    const argCanaryFlag = `FLAG_CANARY_${randomBytes(8).toString('hex')}`
    const argCanaryPos = `POS_CANARY_${randomBytes(8).toString('hex')}`
    const flagChild = spawnSync(
      process.execPath,
      [resolve(repoRoot, 'tests/smoke/channel-credentials.mjs'), 'telegram', `--bot-token=${argCanaryFlag}`, '--dsh-home', dshHome],
      { encoding: 'utf8' },
    )
    const posChild = spawnSync(
      process.execPath,
      [resolve(repoRoot, 'tests/smoke/channel-credentials.mjs'), 'telegram', argCanaryPos, '--dsh-home', dshHome],
      { encoding: 'utf8' },
    )
    expect(flagChild.status).toBe(2)
    expect(posChild.status).toBe(2)
    assertNoSecretLeaks(flagChild.stdout + flagChild.stderr, [{ label: 'argCanaryFlag', value: argCanaryFlag }])
    assertNoSecretLeaks(posChild.stdout + posChild.stderr, [{ label: 'argCanaryPos', value: argCanaryPos }])

    // Symlink target at credentials.json is refused
    const symHome = makeTempDir('conductable-cred-sym-')
    const credPath = resolveCredentialsPath(symHome, 'web')
    mkdirSync(join(symHome, 'data', 'profiles', 'web', 'conductable-channels'), { recursive: true })
    const targetFile = join(symHome, 'outside.json')
    writeFileSync(targetFile, '{}', 'utf8')
    symlinkSync(targetFile, credPath)
    expect(() => saveChannelSection(credPath, 'telegram', { botToken: 'x', botId: '1', groupChatId: '-1', expectedHumanUserId: '2' })).toThrow(/symlink/i)

    // Symlinked conductable-channels directory is refused in both write and --check, leaving target dir mode & contents untouched
    const symDirHome = makeTempDir('conductable-cred-symdir-')
    const outsideDir = makeTempDir('conductable-cred-outside-')
    if (process.platform !== 'win32') chmodSync(outsideDir, 0o755)
    const profileDir = join(symDirHome, 'data', 'profiles', 'web')
    mkdirSync(profileDir, { recursive: true })
    symlinkSync(outsideDir, join(profileDir, 'conductable-channels'))

    const symWriteCode = await runChannelCredentialsCli(['telegram', '--dsh-home', symDirHome], {
      stdin: { isTTY: true },
      stdout: makeBufferStream().stream,
      stderr: makeBufferStream().stream,
      fetchImpl: spyFetch,
    })
    const symCheckCode = await runChannelCredentialsCli(['--check', '--dsh-home', symDirHome], {
      stdin: { isTTY: false },
      stdout: makeBufferStream().stream,
      stderr: makeBufferStream().stream,
      fetchImpl: spyFetch,
    })
    expect(symWriteCode).toBe(1)
    expect(symCheckCode).toBe(1)
    expect(fetchCalls).toBe(0)
    expect(readdirSync(outsideDir)).toEqual([])
    if (process.platform !== 'win32') {
      expect(statSync(outsideDir).mode & 0o777).toBe(0o755)
    }
  })

  it('prints only HTTP status on platform errors, rejects Discord appId mismatch, and hides echoed secret bytes in TTY reader', async () => {
    const dshHome = makeTempDir('conductable-cred-err-')
    const tgToken = `999:TG_ERR_${randomBytes(8).toString('hex')}`
    const dcToken = `DC_ERR_${randomBytes(8).toString('hex')}`
    const fsSecret = `FS_ERR_${randomBytes(8).toString('hex')}`
    const secrets = [
      { label: 'tgToken', value: tgToken },
      { label: 'dcToken', value: dcToken },
      { label: 'fsSecret', value: fsSecret },
    ]

    // Telegram HTTP 401: only status printed, never URL or token
    const tgErr = makeBufferStream()
    const tgOut = makeBufferStream()
    const tgCode = await runChannelCredentialsCli(['telegram', '--dsh-home', dshHome], {
      stdin: { isTTY: true },
      stdout: tgOut.stream,
      stderr: tgErr.stream,
      promptSecret: async () => tgToken,
      promptVisible: async () => '1',
      fetchImpl: (async () => new Response(`Unauthorized token=${tgToken}`, { status: 401 })) as unknown as typeof fetch,
    })
    expect(tgCode).toBe(1)
    expect(tgErr.read()).toContain('HTTP 401')
    assertNoSecretLeaks(tgOut.read() + tgErr.read(), secrets)

    // Discord appId mismatch rejected without saving or leaking token
    const dcErr = makeBufferStream()
    const dcOut = makeBufferStream()
    const dcCode = await runChannelCredentialsCli(['discord', '--dsh-home', dshHome], {
      stdin: { isTTY: true },
      stdout: dcOut.stream,
      stderr: dcErr.stream,
      promptSecret: async () => dcToken,
      promptVisible: async () => '120000000000000099',
      fetchImpl: (async () => new Response(JSON.stringify({ id: '120000000000000001' }), { status: 200 })) as unknown as typeof fetch,
    })
    expect(dcCode).toBe(1)
    expect(dcErr.read()).toContain('does not match')
    assertNoSecretLeaks(dcOut.read() + dcErr.read(), secrets)

    // Feishu HTTP 500: only status printed, never secret
    const fsErr = makeBufferStream()
    const fsOut = makeBufferStream()
    const fsCode = await runChannelCredentialsCli(['feishu', '--dsh-home', dshHome], {
      stdin: { isTTY: true },
      stdout: fsOut.stream,
      stderr: fsErr.stream,
      promptSecret: async () => fsSecret,
      promptVisible: async (label: string, def?: string) => (label.includes('domain') ? def || 'feishu' : 'cli_errA'),
      fetchImpl: (async () => new Response(`secret=${fsSecret}`, { status: 500 })) as unknown as typeof fetch,
    })
    expect(fsCode).toBe(1)
    expect(fsErr.read()).toContain('HTTP 500')
    assertNoSecretLeaks(fsOut.read() + fsErr.read(), secrets)

    // TTY reader with echo off writes only prompt + newline, never secret bytes, and restores raw mode
    const fakeTty = Object.assign(new EventEmitter(), {
      isTTY: true,
      isRaw: false,
      rawHistory: [] as boolean[],
      setRawMode(v: boolean) {
        this.isRaw = v
        this.rawHistory.push(v)
      },
      resume() {},
      pause() {},
    })
    const ttyOut = makeBufferStream()
    const secretPromise = readSecretFromTty('Secret: ', fakeTty as unknown as typeof process.stdin, ttyOut.stream as unknown as typeof process.stdout)
    fakeTty.emit('data', Buffer.from(`ab\x7f${fsSecret}\r`))
    const readVal = await secretPromise
    expect(readVal).toBe(`a${fsSecret}`)
    expect(ttyOut.read()).toBe('Secret: \n')
    expect(fakeTty.rawHistory).toEqual([true, false])

    // --check fails cleanly when credentials.json has loose permissions (0644)
    if (process.platform !== 'win32') {
      const credPath = resolveCredentialsPath(dshHome, 'web')
      saveChannelSection(credPath, 'telegram', { botToken: tgToken, botId: '1', groupChatId: '-1', expectedHumanUserId: '2' })
      chmodSync(credPath, 0o644)
      const badOut = makeBufferStream()
      const badCode = await runChannelCredentialsCli(['--check', '--dsh-home', dshHome], {
        stdin: { isTTY: false },
        stdout: badOut.stream,
        stderr: makeBufferStream().stream,
      })
      expect(badCode).toBe(1)
      expect(badOut.read()).toContain('0600')
      assertNoSecretLeaks(badOut.read(), secrets)
    }
  })
})
