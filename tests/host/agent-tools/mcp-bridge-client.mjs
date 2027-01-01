/**
 * Minimal stdio JSON-RPC client for invoking the real `@conductable/agent-tools`
 * `mcp-stdio-bridge` subprocess in real-DSH-host tests.
 */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

/**
 * Spawn the MCP stdio bridge from `resolvedAttachment.launch`, execute `initialize`
 * followed by `tools/call` for `toolName(args)`, parse the JSON result, and terminate
 * the child process cleanly in `finally`.
 */
export async function callMcpBridge(resolvedAttachment, toolName, args) {
  const { command, args: launchArgs, env } = resolvedAttachment.launch
  const child = spawn(command, [...launchArgs], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const rl = createInterface({ input: child.stdout })
  const pending = new Map()
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    try {
      const msg = JSON.parse(trimmed)
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id)
        pending.delete(msg.id)
        resolve(msg)
      }
    } catch {
      // Ignore non-JSON lines on stdout.
    }
  })

  const rpc = (id, method, params) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`MCP bridge timeout on ${method}`))
      }, 15_000)
      pending.set(id, (msg) => {
        clearTimeout(timer)
        resolve(msg)
      })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })

  try {
    await rpc(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'host-test', version: '0.0.0' },
    })
    const res = await rpc(2, 'tools/call', { name: toolName, arguments: args })
    const text = res?.result?.content?.[0]?.text
    if (typeof text !== 'string') {
      throw new Error(`unexpected MCP response: ${JSON.stringify(res)}`)
    }
    return JSON.parse(text)
  } finally {
    rl.close()
    child.kill('SIGTERM')
  }
}
