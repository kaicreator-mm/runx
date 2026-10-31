# runx v0.6.3 — ADS v4.18.0 Adoption R0 (PROPOSED)

Baseline: main@`b9e0c953d9bfd5834315012426fd8e10c21bdd7c`. Integration: `version/v0.6.3`. Scope owner #631; planning PR #638 is separate.

Current effective project pin is ADS `4.14.0@584512e8566408bed479192753c12a036309d277`. This proposal pins ADS `4.18.0@326aaf5b0188b53cb0ed5c38752a9e299e3f9efd`. Both VERSION and standard AGENTS were read at the proposed exact commit; v4.19 Issues remain prospective. The sole declared adoption level stays A1_MANUAL_PROTOCOL. The project is not claiming A2/A4 automation or any live CAS service.

## Required admission checks (NOT_RUN)

1. Independently compare applicable ADS 4.14→4.18 protocol deltas and preserve in-flight older-standard Task identities.
2. Check exact ADS Git commit and VERSION; execute `scripts/verify_project_standard.py` against an actual runx Git root and immutable ADS checkout, not synthetic fixtures. This has **NOT_RUN** with connector-only access.
3. Independently review exact adoption PR HEAD including AGENTS / overrides effective-vs-historical behavior; no duplicate adoption key or conflicting current instructions.
4. Merge only into `version/v0.6.3` after review and checks, reread the pinned SHA; Task dispatch remains separately controlled by Frozen Product/L2/DAG + current native Issue Claim.

No source tests, independent review, Linux/cloud/NFS E3 or release PASS is implied. No main merge/tag.
