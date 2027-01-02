# Delivery Evidence Notes

## Compatibility Evidence ID Alignment (Wave 2)

Starting in Wave 2, compatibility evidence manifest IDs under `artifacts/evidence/` match the spec p.36 Integration Candidate row IDs 1:1:

- `COMP-01` — Host support matrix alignment (`tests/compat/host-support-matrix.test.ts`, previously emitted under `COMP-03` in M2 and `COMP-HOST` in early Wave 2).
- `COMP-02` — Frozen RC tarball compatibility without recompilation (`tests/compat/comp01-baseline-tarball.test.ts`, previously emitted under `COMP-01`).
- `COMP-03` — API-range negotiation rejects incompatible versions cleanly (`tests/compat/comp03-api-range.test.ts`).
- `COMP-02-SURFACE` — Supplementary (uncounted) packed-tarball browser safety, declaration portability, and deep-import rejection (`tests/compat/comp02-tarball-surface.test.ts`, previously emitted under `COMP-02`).

Historical M2 delivery artifacts (`docs/delivery/M2-evidence.md` and `docs/delivery/evidence-index.md`) predate this rename and are preserved unchanged as the committed M2 Integration Candidate record.
