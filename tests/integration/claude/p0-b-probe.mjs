/**
 * CLI entry point for P0-B real probes of @conductable/provider-claude (spec pp.22-23).
 *
 * Usage:
 *   node tests/integration/claude/p0-b-probe.mjs [--scenario 1|2|3|all] [--promote-traces]
 */
import { fileURLToPath } from 'node:url'
import { runDeferRestartProbe, runDeferredResumeChild } from './p0-b-defer.mjs'
import { ProbeArgumentError, parseScenarioArg } from './p0-b-policy.mjs'
import { runConfigHistoryProbe, runMcpApprovalProbe } from './p0-b-scenarios.mjs'
import { withIsolatedP0bEnv, writeLine } from './p0-b-support.mjs'

async function main() {
  const args = process.argv.slice(2)
  if (args[0] === '--resume-child') {
    const [, ws, sessionId, toolUseId, toolName, actionDigest] = args
    if (!ws || !sessionId || !toolUseId || !toolName || !actionDigest) {
      throw new ProbeArgumentError('--resume-child requires <ws> <sessionId> <toolUseId> <toolName> <actionDigest>')
    }
    await withIsolatedP0bEnv(() => runDeferredResumeChild({ ws, sessionId, toolUseId, toolName, actionDigest }))
    return
  }

  const promoteTraces = args.includes('--promote-traces')
  const scenarioIdx = args.indexOf('--scenario')
  const rawScenario = scenarioIdx !== -1 ? args[scenarioIdx + 1] : 'all'
  const scenario = parseScenarioArg(rawScenario)
  const entryPath = fileURLToPath(import.meta.url)

  await withIsolatedP0bEnv(async () => {
    const results = {}
    if (scenario === '1' || scenario === 'all') results.p0b1 = await runConfigHistoryProbe(promoteTraces)
    if (scenario === '2' || scenario === 'all') results.p0b2 = await runMcpApprovalProbe(promoteTraces)
    if (scenario === '3' || scenario === 'all') results.p0b3 = await runDeferRestartProbe(entryPath, promoteTraces)
    writeLine(`\n=== P0-B SUMMARY ===\n${JSON.stringify(results, null, 2)}`)
  })
}

await main()
