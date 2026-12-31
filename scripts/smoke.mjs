// Real-environment smoke entry point (spec p.37). W0: no smoke scenario is implemented, so every
// target records NOT_VERIFIED evidence and exits 3. Replace per target with real host/provider runs;
// never turn this into a mock pass.
import { writeEvidence } from './lib/evidence.mjs'

const targets = {
  dsh: { requirement: 'R01', test: 'PROV-01' },
  codex: { requirement: 'R01', test: 'PROV-02' },
  claude: { requirement: 'R01', test: 'PROV-03' },
  channels: { requirement: 'R06', test: 'E04-channels' },
}
const target = process.argv[2]
const t = targets[target]
if (!t) {
  console.error(`unknown smoke target: ${target} (expected one of ${Object.keys(targets).join(', ')})`)
  process.exit(2)
}
const { dir } = writeEvidence({ ...t, status: 'NOT_VERIFIED', mode: 'real', notes: 'W0 scaffold: smoke not implemented' })
console.error(`[smoke:${target}] NOT_VERIFIED (no real smoke implemented). Evidence: ${dir}`)
process.exit(3)
