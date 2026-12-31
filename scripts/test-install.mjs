// Clean-install gate (AGENTS.md "Fresh user install"; W6). Not implemented in W0.
//
// Intended procedure (to be implemented by W6):
//   1. Take a frozen artifacts/packages/<stamp>/ set (pack:all output; never rebuild).
//   2. Publish it to a disposable local staging registry (packed tarballs reference each other by
//      version, so plain tarball paths cannot satisfy inter-package dependencies).
//   3. With an isolated DSH_HOME under artifacts/tmp/, use the unmodified official host CLI:
//        dsh plugin --profile conductable-install add @conductable/bundle@<version>
//        dsh --profile conductable-install --dump-config     # bundle layer present
//      then boot, restart, remove and re-add; repeat for an independent example plugin.
//   4. Record evidence with scripts/lib/evidence.mjs.
import { writeEvidence } from './lib/evidence.mjs'

const { dir } = writeEvidence({ requirement: 'R08', test: 'INSTALL-01', status: 'NOT_VERIFIED', mode: 'real', notes: 'W0 scaffold: install gate not implemented' })
console.error(`[test:install] NOT_VERIFIED. Evidence: ${dir}`)
process.exit(3)
