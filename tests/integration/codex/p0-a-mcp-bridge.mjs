#!/usr/bin/env node
/**
 * Minimal stdio MCP server for the P0-A Codex active-communication probe.
 *
 * Bridges MCP `tools/list` and `tools/call` over stdio to the Conductable probe's
 * loopback HTTP broker, authenticating strictly with the host-injected
 * `CONDUCTABLE_BINDING_TOKEN` (never from LLM-supplied arguments).
 */
import { createInterface } from 'node:readline'

const BROKER_URL = process.env.CONDUCTABLE_BROKER_URL
const BINDING_TOKEN = process.env.CONDUCTABLE_BINDING_TOKEN

if (!BROKER_URL || !BINDING_TOKEN) {
  process.stderr.write('Missing CONDUCTABLE_BROKER_URL or CONDUCTABLE_BINDING_TOKEN\n')
  process.exit(1)
}

const TOOLS = [
  {
    name: 'conductable_send_message',
    description:
      'Send a direct message to another conductable participant. Your sender identity is bound automatically by the conductable host.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Target participant ID (e.g. "participant-b")' },
        body: { type: 'string', description: 'Message text to send' },
        replyTo: { type: 'string', description: 'Optional message ID being replied to' },
      },
      required: ['to', 'body'],
      additionalProperties: false,
    },
  },
  {
    name: 'conductable_read_inbox',
    description: 'Read messages addressed to you in your conductable inbox.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
]

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`)
}

async function handleToolCall(id, params) {
  const toolName = params?.name
  const toolArgs = params?.arguments ?? {}
  try {
    const res = await fetch(`${BROKER_URL}/rpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${BINDING_TOKEN}`,
      },
      body: JSON.stringify({ tool: toolName, args: toolArgs }),
    })
    const payload = await res.json()
    send({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        isError: !res.ok,
      },
    })
  } catch (err) {
    // Surface transport failure as a structured MCP tool error instead of crashing the bridge.
    send({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify({ error: { code: 'UNAVAILABLE', message: String(err) } }) }],
        isError: true,
      },
    })
  }
}

async function handleRequest(msg) {
  const { id, method, params } = msg
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'conductable-p0a-probe', version: '0.0.1' },
      },
    })
    return
  }
  if (method === 'notifications/initialized' || id === undefined || id === null) return
  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} })
    return
  }
  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
    return
  }
  if (method === 'tools/call') {
    await handleToolCall(id, params)
    return
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${String(method)}` } })
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  try {
    void handleRequest(JSON.parse(trimmed))
  } catch {
    // Ignore malformed stdin lines rather than terminating the MCP bridge process.
  }
})
