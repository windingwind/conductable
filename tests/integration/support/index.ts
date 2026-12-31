/**
 * Public entry point for the shared isolated DSH host integration test harness.
 *
 * All lanes import from this barrel rather than internal support modules or forking spawners.
 */
export {
  assertHasPlugin,
  assertNoPlugin,
  parseDumpConfigYaml,
  parseInactiveWarnings,
  type DshConfigEntry,
  type DumpConfigResult,
  type InactiveEntry,
  type PluginMatcher,
} from './dsh-config.js'
export {
  buildIsolatedEnv,
  collectStartupLogsSync,
  getDshVersion,
  resolveDshCli,
  type BuildIsolatedEnvOptions,
  type ResolveDshCliOptions,
  type StartupLogFile,
} from './dsh-env.js'
export {
  createIsolatedDshHost,
  IsolatedDshHost,
  type CreateIsolatedDshHostOptions,
  type ExecResult,
} from './dsh-host.js'
export {
  type ActivationReport,
  type BootedDshProcess,
  type BootOptions,
  type ShutdownOptions,
  type ShutdownResult,
} from './dsh-process.js'
export { DshActivationError, DshArgumentError, DshHostError, redactTokens } from './errors.js'
