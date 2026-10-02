# NET001 local-agent prompt — DRAFT / NOT EXECUTABLE

Do **not** execute this file while the pack directory is `DRAFT/` or any `2e2720caeb6832b0292382dbb2b94709490afd0c` placeholder remains. Wait for the Controller's bound Execution Pack and explicit Builder dispatch on Issue #119.

After binding, the assigned local Builder must:

1. Re-read the latest non-superseded Builder dispatch, bound MANIFEST and Issue #119; perform ADS claim-time currentness checks before claiming.
2. Work only on `task/v0.4-NET001-gated-oci-runtime` and only inside the bound allowed write set.
3. Implement in order: focused L3 + kernel-named tests -> namespace-target contract/seam -> gated OCI adapter -> failure/teardown handling -> additive revision-backed Job branch -> minimal S3 composition authorized by the pack.
4. Preserve the existing N001 compiler/readback/proxy/budget/watchdog semantics and every legacy prebuilt Job behavior. Never add ProcessRuntime, bridge, host or ungated fallback for the revision-backed lane.
5. Run the package/workspace gates on final code commit C. Run all required real tuple oracles on WSL Ubuntu with Docker 29.1.3 + nft 1.1.6; privileged netns/nft operations use the Controller-authorized `wsl -u root` path. A missing tuple is BLOCKED, not PASS.
6. Commit evidence only under `verify/v0.4-net001/**` in following commit E, with exact C/tree, host/toolchain identities, raw `.txt` outputs and `SHA256SUMS`.
7. Open/update one NET001 PR to `version/v0.4.0`, post `IMPLEMENTATION_READY`, and stop for the required fresh independent exact-SHA review. Never self-review, merge or rewrite the bound base.

Stop immediately and report to #110 + #119 if ENV001/RT001 contracts need edits, S3 is occupied, material paths drift, a new package/dependency/root manifest edit is needed, or holder-target installation cannot preserve the full existing N001 gate.
