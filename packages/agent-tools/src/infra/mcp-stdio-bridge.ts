/**
 * Scoped stdio MCP bridge process for Codex and Claude sessions (ADR-0006 §4–5).
 *
 * Reads `CONDUCTABLE_BROKER_URL` and `CONDUCTABLE_BINDING_TOKEN` from its child
 * process environment (never from tool inputs or prompts), serves MCP JSON-RPC 2.0
 * over stdin/stdout (`initialize`, `tools/list`, `tools/call`), and forwards tool
 * invocations to the host loopback broker with `Authorization: Bearer <token>`.
 */
import { createInterface } from 'node:readline'
import { AGENT_TOOL_DESCRIPTORS } from '../domain/tool-schemas.js'

interface JsonRpcRequest {
  readonly jsonrpc?: string
  readonly id?: string | number | null
  readonly method?: string
  readonly params?: Record<string, unknown>
}

function sendResponse(id: string | number | null, payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...payload })}\n`)
}

async function handleToolCall(
  brokerUrl: string,
  token: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const name = typeof params['name'] === 'string' ? params['name'] : ''
  const args = params['arguments'] ?? {}
  const response = await fetch(brokerUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ tool: name, args }),
  })
  const result = (await response.json()) as { ok: boolean; value?: unknown; error?: unknown }
  return {
    content: [{ type: 'text', text: JSON.stringify(result) }],
    isError: !result.ok,
  }
}

/** Run the stdio MCP bridge loop until stdin closes. */
export function runMcpStdioBridge(): void {
  const brokerUrl = process.env['CONDUCTABLE_BROKER_URL'] ?? ''
  const token = process.env['CONDUCTABLE_BINDING_TOKEN'] ?? ''
  const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY })

  rl.on('line', async line => {
    if (!line.trim()) return
    let req: JsonRpcRequest
    try {
      req = JSON.parse(line) as JsonRpcRequest
    } catch {
      return
    }
    if (req.id === undefined) return

    if (req.method === 'initialize') {
      sendResponse(req.id, {
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'conductable', version: '0.0.0' },
        },
      })
      return
    }
    if (req.method === 'tools/list') {
      sendResponse(req.id, { result: { tools: AGENT_TOOL_DESCRIPTORS } })
      return
    }
    if (req.method === 'tools/call') {
      try {
        const result = await handleToolCall(brokerUrl, token, req.params ?? {})
        sendResponse(req.id, { result })
      } catch {
        sendResponse(req.id, {
          result: {
            content: [{ type: 'text', text: JSON.stringify({ ok: false, error: { code: 'UNAVAILABLE', message: 'broker unreachable' } }) }],
            isError: true,
          },
        })
      }
      return
    }
    sendResponse(req.id, { error: { code: -32601, message: `method not found: ${String(req.method)}` } })
  })
}

// Auto-start only when executed directly as a child process.
if (process.argv[1]?.endsWith('mcp-stdio-bridge.js')) {
  runMcpStdioBridge()
}
