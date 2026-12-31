// Records the actual local upstream versions into artifacts/p0/versions.json (spec p.21).
// Values are observations of this machine, not compatibility claims.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { platform, arch, release } from 'node:os'

const run = (cmd, args) => {
  try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return null }
}
const dshApp = process.env.DSH_APP ?? '/Applications/DeepSeek Harness.app'
const dshCli = process.env.DSH_CLI ?? `${dshApp}/Contents/Resources/runtime/cli/bin/dsh`
const runtimeVersions = `${dshApp}/Contents/Resources/runtime/versions.json`
const upstream = process.env.DSH_UPSTREAM ?? '../upstream/deepseek-harness'

const data = {
  recordedAt: new Date().toISOString(),
  machine: { os: platform(), osRelease: release(), arch: arch() },
  conductableToolchain: { node: process.version, pnpm: run('pnpm', ['--version']) },
  dsh: {
    desktopApp: existsSync(dshApp) ? dshApp : null,
    cliVersion: existsSync(dshCli) ? run(dshCli, ['--version']) : null,
    bundledRuntime: existsSync(runtimeVersions) ? JSON.parse(readFileSync(runtimeVersions, 'utf8')) : null,
    upstreamCheckout: existsSync(upstream)
      ? { path: upstream, commit: run('git', ['-C', upstream, 'rev-parse', 'HEAD']), describe: run('git', ['-C', upstream, 'describe', '--tags', '--always']) }
      : null,
  },
  codex: { cliVersion: run('codex', ['--version']) },
  claude: { cliVersion: run('claude', ['--version']) },
}
writeFileSync('artifacts/p0/versions.json', JSON.stringify(data, null, 2) + '\n')
console.log(JSON.stringify(data, null, 2))
