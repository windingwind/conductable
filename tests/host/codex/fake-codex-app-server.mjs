#!/usr/bin/env node
/**
 * Clearly labelled scripted fake `codex app-server --stdio` executable for L2 real-DSH-host tests.
 *
 * Replays the `codex-cli 0.180.0` JSON-RPC message shapes recorded in
 * `fixtures/traces/codex/0.180.0/p0-a-active-comms.jsonl` over stdio.
 * Uses NO real Codex binary, NO credentials, NO network, and NEVER touches `~/.codex`.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
if (!args.includes('app-server') || !args.includes('--stdio')) {
  process.stderr.write(`scripted-fake-codex: expected "app-server --stdio", got ${args.join(' ')}\n`)
  process.exit(2)
}

const statePath = process.env['CONDUCTABLE_FAKE_CODEX_STATE']
const threads = new Map()
const pendingApprovals = new Map()
let nextThreadSeq = 1
let nextTurnSeq = 1
let nextServerReqId = 0
let heldSendCount = 0

if (statePath && existsSync(statePath)) {
  try {
    const saved = JSON.parse(readFileSync(statePath, 'utf8'))
    for (const t of saved.threads ?? []) threads.set(t.id, t)
    if (typeof saved.nextThreadSeq === 'number') nextThreadSeq = saved.nextThreadSeq
    if (typeof saved.nextTurnSeq === 'number') nextTurnSeq = saved.nextTurnSeq
    if (typeof saved.heldSendCount === 'number') heldSendCount = saved.heldSendCount
  } catch {
    // Start fresh if state file is unreadable.
  }
}

function persistState() {
  if (!statePath) return
  writeFileSync(
    statePath,
    JSON.stringify({
      threads: Array.from(threads.values()),
      nextThreadSeq,
      nextTurnSeq,
      heldSendCount,
    }),
    'utf8',
  )
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`)
}

function handleRequest(msg) {
  const { id, method } = msg
  const params = msg.params ?? {}

  if (method === 'initialize') {
    send({
      id,
      result: {
        userAgent: 'scripted-fake-codex/0.180.0',
        codexHome: '/tmp/scripted-codex-host',
        platformFamily: 'unix',
        platformOs: process.platform,
      },
    })
    return
  }

  if (method === 'thread/start') {
    const threadId = `thr-scripted-${nextThreadSeq++}`
    const thread = {
      id: threadId,
      cwd: params.cwd ?? '/tmp',
      status: { type: 'idle' },
      name: null,
      turns: [],
    }
    threads.set(threadId, thread)
    persistState()
    send({ id, result: { thread, model: 'scripted-codex-0.180.0' } })
    return
  }

  if (method === 'thread/list') {
    send({ id, result: { data: Array.from(threads.values()), nextCursor: null, backwardsCursor: null } })
    return
  }

  if (method === 'thread/read' || method === 'thread/resume') {
    const thread = threads.get(String(params.threadId))
    if (thread) send({ id, result: { thread: { ...thread }, model: 'scripted-codex-0.180.0' } })
    else send({ id, error: { code: -32004, message: 'RAW_UPSTREAM_NOT_FOUND_SENTINEL' } })
    return
  }

  if (method === 'turn/start') {
    const thread = threads.get(String(params.threadId))
    if (!thread) {
      send({ id, error: { code: -32004, message: 'RAW_UPSTREAM_NOT_FOUND_SENTINEL' } })
      return
    }
    const text = Array.isArray(params.input)
      ? params.input.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('\n')
      : ''

    if (text.includes('RPC_ERROR_WITH_SENTINEL')) {
      send({ id, error: { code: -32000, message: 'RAW_UPSTREAM_RPC_SENTINEL_SECRET: internal boom' } })
      return
    }

    if (text.includes('HOLD_UNTIL_SHUTDOWN')) {
      heldSendCount += 1
      persistState()
      // Intentionally hold RPC response until host shuts down to exercise IN_DOUBT recovery.
      return
    }

    if (text.includes('CRASH_BEFORE_REPLY')) {
      process.stderr.write('RAW_UPSTREAM_CRASH_SENTINEL: simulated pre-reply app-server crash\n')
      process.exit(1)
    }

    const turnId = `turn-scripted-${nextTurnSeq++}`
    thread.status = { type: 'active', activeFlags: [] }
    send({ id, result: { turn: { id: turnId, items: [], status: 'inProgress', error: null } } })

    if (text.includes('CRASH_AFTER_TURN_START')) {
      setTimeout(() => {
        process.stderr.write('RAW_UPSTREAM_MID_TURN_CRASH_SENTINEL: simulated mid-turn app-server crash\n')
        process.exit(1)
      }, 150)
      return
    }

    if (text.includes('APPROVAL_FLOW')) {
      const serverReqId = nextServerReqId++
      pendingApprovals.set(JSON.stringify(serverReqId), { threadId: thread.id, turnId, serverReqId })
      send({
        method: 'mcpServer/elicitation/request',
        id: serverReqId,
        params: {
          threadId: thread.id,
          turnId,
          serverName: 'conductable',
          environmentId: null,
          mode: 'form',
          _meta: {
            codex_approval_kind: 'mcp_tool_call',
            persist: ['session', 'always'],
            tool_name: 'conductable_send_message',
            tool_description: 'Send a direct message to another conductable participant.',
            tool_params: { to: 'participant-b', body: 'HOST-APPROVAL-BODY' },
          },
          message: 'Allow the conductable MCP server to run tool "conductable_send_message"?',
          requestedSchema: { type: 'object', properties: {} },
        },
      })
      return
    }

    thread.turns.push({
      id: turnId,
      status: 'completed',
      items: [{ type: 'agentMessage', id: `msg-${turnId}`, text: `ECHO:${text}` }],
    })
    thread.status = { type: 'idle' }
    send({ method: 'turn/completed', params: { threadId: thread.id, turn: thread.turns.at(-1) } })
    return
  }

  send({ id, result: {} })
}

function handleServerResponse(msg) {
  const key = JSON.stringify(msg.id)
  const pending = pendingApprovals.get(key)
  if (!pending) return
  pendingApprovals.delete(key)

  const thread = threads.get(pending.threadId)
  if (!thread) return
  const accepted = msg.result?.action === 'accept'
  const turn = {
    id: pending.turnId,
    status: 'completed',
    items: [
      {
        type: 'mcpToolCall',
        id: `mcp-${pending.turnId}`,
        server: 'conductable',
        tool: 'conductable_send_message',
        status: accepted ? 'completed' : 'failed',
      },
      {
        type: 'agentMessage',
        id: `msg-${pending.turnId}`,
        text: accepted ? 'APPROVED-DONE' : 'DECLINED-DONE',
      },
    ],
  }
  thread.turns.push(turn)
  thread.status = { type: 'idle' }
  send({ method: 'serverRequest/resolved', params: { threadId: thread.id, requestId: pending.serverReqId } })
  send({ method: 'turn/completed', params: { threadId: thread.id, turn } })
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (raw) => {
  const line = raw.trim()
  if (!line) return
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  if ('method' in msg && 'id' in msg) {
    handleRequest(msg)
  } else if ('id' in msg && ('result' in msg || 'error' in msg)) {
    handleServerResponse(msg)
  }
})
