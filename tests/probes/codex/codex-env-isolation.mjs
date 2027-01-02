/**
 * Shared allowlist child-environment builder and readable-directory validator for all live
 * Codex probe and smoke drivers (`tests/probes/codex/**` and `tests/smoke/codex.mjs`).
 *
 * Ensures every Codex CLI invocation (`--version`, `login status`, `app-server`) receives
 * only required runtime variables plus `CODEX_HOME` pinned to the validated designated home,
 * excluding all ambient `OPENAI_*` and `CODEX_*` overrides.
 */
import { accessSync, constants, statSync } from 'node:fs'

const ALLOWED_CHILD_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TMPDIR',
  'TEMP',
  'TMP',
  'XDG_RUNTIME_DIR',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
]

/** Returns true iff `dirPath` exists, is a directory, and is readable by the current process. */
export function isReadableDirectory(dirPath) {
  try {
    if (!statSync(dirPath).isDirectory()) return false
    accessSync(dirPath, constants.R_OK)
    return true
  } catch {
    return false
  }
}

/** Builds a minimal allowlisted child environment pinned to `testCodexHome` with zero ambient `OPENAI_*`/`CODEX_*` keys. */
export function buildIsolatedCodexEnv(testCodexHome, sourceEnv = process.env) {
  /** @type {NodeJS.ProcessEnv} */
  const env = {}
  for (const key of ALLOWED_CHILD_ENV_KEYS) {
    const val = sourceEnv[key]
    if (val !== undefined) env[key] = val
  }
  env['CODEX_HOME'] = testCodexHome
  return env
}
