# runx v0.6.3 — ADS v4.18.0 Adoption R0 (PROPOSED)

Baseline: main@`b9e0c953d9bfd5834315012426fd8e10c21bdd7c`. Integration: `version/v0.6.3`. Scope owner #631; planning PR #638 is separate.

Current effective project pin is ADS `4.14.0@584512e8566408bed479192753c12a036309d277`. This proposal pins ADS `4.18.0@2c395c55569fe2edf3f4135f12d3d069e526d0b7`. The selected qualified integrated ADS main commit has VERSION=4.18.0, tree `cdf032f629668008a940993713a2bfaa219f5653`, and merges release-qualified candidate `ac7e7e51de3a7ac27343f16a96568c0b0f2c5349` (tree `cdf032f629668008a940993713a2bfaa219f5653`). Qualified source and repository-integration evidence: [ADS #1327 RQ READY](https://github.com/kaicreator-mm/ai-development-standard/issues/1327#issuecomment-6401840670) and [repository integration](https://github.com/kaicreator-mm/ai-development-standard/issues/1327#issuecomment-6402104246). New v4.19 Issues remain prospective. The sole declared adoption level stays A1_MANUAL_PROTOCOL. The project is not claiming A2/A4 automation or any live CAS service.

## Exact qualified source binding

| Field | Value |
|---|---|
| old_revision | `584512e8566408bed479192753c12a036309d277` (ADS 4.14.0) |
| proposed_revision | `2c395c55569fe2edf3f4135f12d3d069e526d0b7` (ADS 4.18.0 qualified main) |
| qualified_candidate_sha | `ac7e7e51de3a7ac27343f16a96568c0b0f2c5349` |
| qualified_candidate_tree | `cdf032f629668008a940993713a2bfaa219f5653` |
| integrated_main_tree | `cdf032f629668008a940993713a2bfaa219f5653` |
| release_qualification_ref | [ADS #1327 RQ](https://github.com/kaicreator-mm/ai-development-standard/issues/1327#issuecomment-6401840670) |
| repository_integration_ref | [ADS #1327 main merge](https://github.com/kaicreator-mm/ai-development-standard/issues/1327#issuecomment-6402104246) |

**Wire compatibility:** new ADS 4.18 `work_item|intent|event` use v3 envelope; new `report` uses v4 schema with §16.5 admission. Historical ADS 4.14 v3 reports remain immutable and must not be rewritten.

## Required admission checks (NOT_RUN)

1. Independently compare applicable ADS 4.14→4.18 protocol deltas and preserve in-flight older-standard Task identities.
2. Check exact ADS Git commit and VERSION; execute `scripts/verify_project_standard.py` against an actual runx Git root and immutable ADS checkout, not synthetic fixtures. For the superseded R1 SHA, an independent reviewer executed real-root verification with Python 3.14.7, EXIT=0, on Windows. **For this new qualified successor source and new PR HEAD, real-root verification is NOT_RUN** and must be repeated by an independent validator.
3. Independently review exact adoption PR HEAD including AGENTS / overrides effective-vs-historical behavior; no duplicate adoption key or conflicting current instructions.
4. Merge only into `version/v0.6.3` after review and checks, reread the pinned SHA; Task dispatch remains separately controlled by Frozen Product/L2/DAG + current native Issue Claim.

No source tests, independent review, Linux/cloud/NFS E3 or release PASS is implied. No main merge/tag.
