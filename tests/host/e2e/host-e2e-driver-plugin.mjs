/**
 * Real-DSH-host joint-gate Cordis driver plugin (`tests/host/e2e/`).
 *
 * Dispatches `CONDUCTABLE_HOST_E2E_SCENARIO` (`isolation`, `crash-boot1`, `crash-boot2`,
 * `messaging-loops`) inside the pinned DSH CLI using an explicitly labelled scripted LLM adapter.
 */
import { createScriptedAdapter, emit } from './driver-common.mjs'
import { runCrashBoot1, runCrashBoot2 } from './scenario-crash.mjs'
import { runE01HostScenario, runE02HostScenario } from './scenario-e01-e02.mjs'
import { runE06Boot1, runE06Boot2 } from './scenario-e06.mjs'
import { runE07Boot1, runE07Boot2, runE07Boot3 } from './scenario-e07.mjs'
import { runIsolationScenario } from './scenario-isolation.mjs'
import { runMessagingLoopsScenario } from './scenario-messaging-loops.mjs'

/** Cordis plugin name. */
export const name = 'conductable-host-e2e-driver'

/** Injects DSH native services required by provider-dsh and profile-scoped SQLite plugins. */
export const inject = [
  'agents',
  'sessions',
  'sessionPersistence',
  'llm',
  'tools',
  'approval',
  'profileContext',
  'dshPath',
]

/** Activate the real-host joint-gate driver for the requested scenario. */
export function apply(ctx) {
  const scenario = process.env.CONDUCTABLE_HOST_E2E_SCENARIO
  const tracePath = process.env.CONDUCTABLE_HOST_E2E_TRACE
  const statePath = process.env.CONDUCTABLE_HOST_E2E_STATE
  if (!scenario || !tracePath) return

  const script = []
  ctx.effect(() => ctx.llm.registerAdapter(['host-e2e'], createScriptedAdapter(script)))

  const run = async () => {
    try {
      const mods = {
        session: await import(process.env.CONDUCTABLE_MOD_SESSION),
        organization: await import(process.env.CONDUCTABLE_MOD_ORG),
        messaging: await import(process.env.CONDUCTABLE_MOD_MSG),
        agentTools: await import(process.env.CONDUCTABLE_MOD_TOOLS),
        providerDsh: await import(process.env.CONDUCTABLE_MOD_PROVIDER_DSH),
      }
      if (scenario === 'isolation') await runIsolationScenario(ctx, mods, tracePath, script)
      else if (scenario === 'e01-host') await runE01HostScenario(ctx, mods, tracePath, script)
      else if (scenario === 'e02-host') await runE02HostScenario(ctx, mods, tracePath)
      else if (scenario === 'e06-boot1') await runE06Boot1(ctx, mods, tracePath, statePath)
      else if (scenario === 'e06-boot2') await runE06Boot2(ctx, mods, tracePath, statePath)
      else if (scenario === 'e07-boot1') await runE07Boot1(ctx, mods, tracePath, statePath)
      else if (scenario === 'e07-boot2') await runE07Boot2(ctx, mods, tracePath, statePath)
      else if (scenario === 'e07-boot3') await runE07Boot3(ctx, mods, tracePath, statePath)
      else if (scenario === 'crash-boot1') await runCrashBoot1(ctx, mods, tracePath, statePath)
      else if (scenario === 'crash-boot2') await runCrashBoot2(ctx, mods, tracePath, statePath)
      else if (scenario === 'messaging-loops') await runMessagingLoopsScenario(ctx, mods, tracePath)
      else throw new Error(`Unknown CONDUCTABLE_HOST_E2E_SCENARIO: ${scenario}`)
    } catch (err) {
      emit(tracePath, 'probe/error', {
        message: err instanceof Error ? err.message : JSON.stringify(err),
        stack: err instanceof Error ? err.stack : undefined,
      })
    }
  }
  void run()
}
