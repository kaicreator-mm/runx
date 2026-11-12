# v0.6.3 — MCP NodeImage build support R1 (source candidate, not acceptance)

**Scope:** #631 version Product; #632 original standard MCP Product; #858 bounded repair; PR #859.
**Baseline:** `version/v0.6.3@d0981f0e1cdac247b82a0085fb0d85a2cf3c978c`.
**Source candidate observed 2026-11-12 before this receipt commit:** `dd6b209f30fa21157eed15a4cecaa84337c0800e`.
**Authority:** historical Product #632 and frozen 21-node/47-edge native Task DAG remain unchanged. This receipt does **not** amend Product, grant Owner/Reviewer approval or authorize release/cloud actions.

## Reused acceptance evidence (not rerun here)
- Native Task DAG #645–#665: 21/21 CLOSED, #666 edges 47/47.
- Physical #637 E0–E4: independent PASS and hash-verified evidence for the **previous** integrated physical workflow; original i637 campaign must not be represented as qualification of a newly captured image.
- `version/v0.6.3@d0981f0`: Woodpecker #400 SUCCESS for **Linux**, not Windows.
- PR #859 original candidate `e94e882fdf1cc05465cdadb0d6f2b083df6eb3d9`: local Windows Node v24.21.0 / pnpm 10.15.1 typecheck and `test:windows` PASS receipt; 3,888 Windows-profile tests reported. Detailed receipt #858 comment 6805337637 / PR #859 comment 6805324206.
- Subsequent source commits `99a7caac8b90e6bb6b58122b05321a58ead2c857` and `dd6b209f30fa21157eed15a4cecaa84337c0800e`: CAS loser fail-closed guard plus two-dispatcher unit regression; **no new Node/Windows execution receipt** at either SHA yet.
- 2026-11-12 GitHub state-label reconciliation: closed #637, #650, #655, #658–#665 normalized to `state:done`; no task history rewritten.

## Implemented candidate surface (not yet qualified)
1. MCP `image_build_create` schedules the existing durable journal through the serving CP facade; provider/region and tenant are derived from trusted effective Cell.
2. `instance_capture` checks a current Active Worker lease, exact source WorkerLaunchPlan, trusted provider/region and provider DescribeImages readback.
3. Provider CreateImage identity is journaled before polling; known image ID restart recovery never blindly repeats CreateImage; NodeImageOperations performs atomic immutable revision publication.
4. MCP caller provider/region are rejected, absent/null base-revision canonicalization is stable; Aliyun/Tencent adapters now surface typed provider OS/arch/disk evidence.
5. `qualified_build` fails closed rather than silently executing legacy timer-based bake; such failure is not an accepted productive image-build mode.
6. A defensive CAS-loser guard plus regression prevents a second in-memory dispatcher from incorrectly failing a winner's RUNNING row. Production file-backed StoreUnitOfWork uses a mandatory exclusive **single-active** lock (blob `5509bd71fbeb0465bc75877a786d2e23b04d3538`); the theoretical two-process same-DB race is not a normal admitted production topology.

## Remaining P1: do NOT silently qualify READY
- **Original #632 journey:** image-create→READY→worker requires a genuinely qualified, immutable and usable new NodeImage.
- **Policy mismatch:** `packages/cli/src/node-images.ts` rejects v0.6 AVAILABLE-only image publication without fresh boot; PR #859 `pollAndPublish` currently checks cloud image availability + provider OS/arch/disk and calls `publishImageReady` **without** a fresh-boot/agent/toolchain qualification receipt. `NodeImageRevisionSchema` allows empty kernel/agent-version/container-runtime and null digest defaults. An unverified image must not become an apparently qualified READY Worker image.
- **Not a drop-in fix:** `packages/control-plane/src/v06-qualified-build-owner.ts` composes N01 BuildKit/OCI qualification, **not** VM NodeImage fresh-boot proof. Do not use it to assert VM image qualification.
- A trusted VM-image qualification contract, bounded temporary builder/lease/release and failed-artifact cleanup/recovery are still needed, OR a separately frozen Product change defining a non-usable unqualified state with a strict worker launch gate. The original version Product cannot be narrowed by a source patch alone.
- No physical `MCP image_build_create → status → newly captured READY → worker` E3 at this candidate HEAD. Previously qualified #637 workers do not substitute for a new image's fresh boot.

## Next exact gates
1. Run Node >=24 syntax/AST/typecheck and targeted new CLI test at the **latest PR #859 HEAD**, including two-dispatcher replay. No historical test result transfers to a newer SHA.
2. Repair the READY/qualification Product P1 in the same bounded PR #859 writer; add negative tests for unverified fresh boot, corrupt metadata, ambiguous provider outcome, restart and intermediate cleanup.
3. Fresh **independent** Source-First Reviewer at final exact HEAD, separating P0/P1/P2, omitted physical gates and Product decisions; a review from the PR author's own GitHub account is not a formally independent GitHub APPROVE.
4. Version-only integration, verify final exact `version/v0.6.3` Linux Woodpecker and Windows profiles; a zero-cost code PASS does not replace required physical image-build acceptance. Respect the pre-existing shared cost cap and billing uncertainty (do not provision new cloud resources blindly).
5. Only after #632 Product closure and final independent #857 review can #631 be considered for `VERSION_SOURCE_AND_PRODUCT_QUALIFIED` and release eligibility. Main merge, tag, GitHub Release, production and autoscaler re-enable remain separate prohibited actions here.

**CURRENT STATUS:** `SOURCE_CANDIDATE=PARTIAL`, `INDEPENDENT_FINAL_REVIEW=NOT_DONE`, `NODE_IMAGE_FRESH_BOOT=NOT_PROVEN`, `RELEASE_ELIGIBLE=NO`.

References: [#631](https://github.com/kaicreator-mm/runx/issues/631), [#632](https://github.com/kaicreator-mm/runx/issues/632), [#637](https://github.com/kaicreator-mm/runx/issues/637), [#858](https://github.com/kaicreator-mm/runx/issues/858), [PR #859](https://github.com/kaicreator-mm/runx/pull/859), [PR #857](https://github.com/kaicreator-mm/runx/pull/857).
