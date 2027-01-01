// CLI for one gate suite: wires real I/O into scripts/lib/suite-runner.mjs (see its header for rules).
import { spawnSync } from 'node:child_process'
import { existsSync, globSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { EXIT, runSuite, spawnPnpm } from './lib/suite-runner.mjs'

const readJson = path => JSON.parse(readFileSync(path, 'utf8'))

function spawnVitest(suite, reportPath) {
  const args = [
    'exec', 'vitest', 'run',
    '--project', suite,
    '--reporter=default',
    '--reporter=json',
    `--outputFile.json=${reportPath}`,
    ...process.argv.slice(3),
  ]
  return spawnPnpm(args, {
    env: process.env,
    nodeExecPath: process.execPath,
    fileExists: existsSync,
    spawnSync: (command, commandArgs) => spawnSync(command, commandArgs, { stdio: 'inherit' }),
    log: message => console.error(message),
  })
}

const suite = process.argv[2]
if (!suite) {
  console.error('usage: run-suite.mjs <suite> [vitest args]')
  process.exit(EXIT.USAGE)
}
mkdirSync('artifacts/tmp', { recursive: true })
const exitCode = runSuite(suite, {
  suites: readJson(new URL('../tests/suites.json', import.meta.url)),
  pending: readJson(new URL('../tests/pending-gates.json', import.meta.url)),
  glob: pattern => globSync(pattern),
  spawn: spawnVitest,
  readReport: path => readJson(path),
  removeFile: path => rmSync(path, { force: true }),
  writeMarker: path => writeFileSync(path, `${new Date().toISOString()}\n`),
  log: message => console.error(message),
})
process.exit(exitCode)
