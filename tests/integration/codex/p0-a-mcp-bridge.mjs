#!/usr/bin/env node
/**
 * Minimal stdio MCP server for the P0-A Codex active-communication probe.
 *
 * Bridges MCP `tools/list` and `tools/call` over stdio to the Fleet probe's
 * loopback HTTP broker, authenticating strictly with the host-injected
 * `FLEET_BINDING_TOKEN` (never from LLM-supplied arguments).
 */
import { createInterface } from 'node:readline'

const brokerUrl = process.env.FLEET_BROKER_URL
const bindingToken = process.env.FLEET_BINDING_TOKEN

if (!brokerUrl || !bindingToken) {
  process.stderr.write('Missing FLEET_BROKER_URL or FLEET_BINDING_TOKEN\n')
  process.exit(1)
}

const TOOLS = [
  {
    name: 'fleet_send_message',
    description:
      'Send a direct message to another Fleet participant. Your sender identity is bound automatically by the Fleet host.',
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
    name: 'fleet_read_inbox',
    description: 'Read messages addressed to you in your Fleet inbox.',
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

async function handleRequest(msg) {
  const { id, method, params } = msg

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'fleet-p0a-probe', version: '0.0.1' },
      },
    })
    return
  }

  if (method === 'notifications/initialized' || id === undefined || id === null) {
    return
  }

  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} })
    return
  }

  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
    return
  }

  if (method === 'tools/call') {
    const toolName = params?.name
    const toolArgs = params?.arguments ?? {}
    try {
      const res = await fetch(`${brokerUrl}/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${bindingToken}`,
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
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: { code: 'UNAVAILABLE', message: String(err) },
              }),
            },
          ],
          isError: true,
        },
      })
    }
    return
  }

  send({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${String(method)}` },
  })
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return
  }
  void handleRequest(parsed)
})
