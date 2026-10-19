# runx v0.6 Q07 — Release Qualification evidence audit / HOLD

**Status: RELEASE_HOLD — NOT a release, tag or grant of qualification.**

```ini
PROGRAM=#318
GATE=#362
BASE_HEAD=ca4d2ebcd5052fb77f9ea9e2fef8bba601729890
BASE_TREE=977e61ebfa38e5421b543f72684db181976d0c17
FROZEN_PRD_BLOB=c389060c964b038c63281e7621a1badefbefe9b9
FROZEN_L1_BLOB=c613ac8e03e56b873caeb0a947471b72092b34d8
FROZEN_L2_BLOB=b614628c4c2f5bc336fab13283d439fe98bc5fdb
FROZEN_DAG_BLOB=f7b9b417b46a13d9f417351b4bcc7281f75ef9e1
Q_PREDECESSORS=#356;#357;#358;#359;#360;#361_ALL_TERMINAL_AND_CLOSED
RELEASE_QUALIFIED=NO
TAG_AUTHORIZED=NO
```

The one newer PR #410 is **evidence only**; it did not change product source. The qualified capability set is bounded; a local-real test is not a cross-host/provider qualification. The Q05 raw `ALL_ORACLES_PASS` means the *selected diagnostic harness assertions* passed, not that the frozen four-cell Product matrix passed.

## Latest Q07 successor — real physical NFS and managed ingress provider (ea8a27924580)

**Authoritative latest evidence-only integration**: `planning/v0.6-task-dag@ea8a27924580500bb58549c0ee9f1c7d7616d882` (tree `117a57141b41093d5e0781adf465e4e851deba94`). Two newly reviewed and merged source-read-only E3 PRs add real external topology. This section supersedes *earlier descriptions of these exact two evidence gaps*, not the frozen PRD or all release gates.

| Frozen PRD journey | New actual real-environment proof | Qualification limit after independent evidence review |
|---|---|---|
| **CJ2** Workspace replacement/physical fence | #419: two independently booted kernels (WSL2 + Aliyun KVM) with NFSv4.1 across the real network; seven positive/negative oracle groups PASS, server-side stale-writer fence, checkpoint/RO/rejoin and cleanup | **PHYSICAL_TWO_HOST_FENCE_E3_PASS_BOUNDED**. This closes the former "both Workers share WSL2 kernel" test gap for its declared disposable tuple. The test's public NFS `sec=sys` + NAT-/24 SG is *not* a production security-default qualification. Full cross-host service/product rollout and release remain separately gated |
| **CJ6** Stable private-worker authorized Service exposure | #420: real operator-managed frp 0.61.2 on independent cloud host, public `sslip.io` hostname and external client, fresh guard/CP, epoch rollover, real provider-side withdraw/outage/restore and stream closure; 10/10 oracle groups PASS | **REAL_PROVIDER_EXTERNAL_ROUTE_E3_PASS_BOUNDED**. The E3 uses magic DNS and IP-lifecycle control, not a program-owned DNS zone CRUD or verified TLS/custom domain; provider frp client is harness-injected through a Cloudflare-named seam, not a shipped general frp adapter. Final CJ6 Product endpoint/production integration still requires source/qualification review |

Both PRs reported a Windows-local posture regression failure in a known SQLite T02 family; this is not represented as CI PASS. Cloud VM/keypair/VPC/SG teardown evidence in #419 `teardown.json.finalState.zeroMyResidual=true` supersedes its earlier intermediate `zeroResidual=false`. No real provider credential/token has been deliberately deposited in the evidence artifacts, but secrets must still be independently controlled outside the repo.

### Remaining release closure requirements

- **CJ1 #421**: authoritative MCP/HTTP build→run→logs→terminate remains **UNSUPPORTED/PARTIAL** for high-level build and execution; implement an owner-safe positive path using existing Build/Runtime/Lease owners; no mock/facade-only promotion.
- **CJ3/CJ5**: Q03 local host-route is positive; Q05 matrix still has only Docker+Local formally admitted. Docker+NFS/Native require an explicit declared compatibility + current physical gate and end-to-end equivalence before opt-in, or remain `NOT_QUALIFIED_DISABLED` in release's supported-capability matrix; do not silently reinterpret all four cells as tested.
- **CJ6**: Verify whether the frozen stable HTTP(S) Service endpoint can accept the frp/magic-DNS tuple as a supported production provider; if managed DNS ownership/TLS are required, obtain the tuple and retest. Do not call #420 Cloudflare/owned-zone evidence.
- **Release**: Hidden Validation, install/upgrade/rollback (beyond local signed Alpine build), cloud-side packaging, release CI/authorized waiver, critical journeys on the declared supported set, and independent exact-SHA Release Qualification have **NOT PASSED**.
- **Security**: `sec=sys` NFS over a public subnet was a disposable test path with teardown, not approval to enable public NFS production traffic.

```ini
LATEST_SOURCE_HEAD=ea8a27924580500bb58549c0ee9f1c7d7616d882
LATEST_SOURCE_TREE=117a57141b41093d5e0781adf465e4e851deba94
CJ2_PHYSICAL_HOST_FENCE_E3=BOUNDED_PASS
CJ6_EXTERNAL_FRP_PROVIDER_E3=BOUNDED_PASS
CJ1_POSITIVE_BUILD_RUN=UNSUPPORTED_SOURCE_BLOCKER_#421
CJ5_FOUR_CELL_PARITY=NOT_QUALIFIED
HIDDEN_VALIDATION=NOT_OBSERVED
RELEASE_CI=NOT_PASS
INDEPENDENT_RELEASE_REVIEW=NOT_RUN
RELEASE_VERDICT=HOLD
RELEASE_TAG=FORBIDDEN
```

## Q07 successor evidence — 2026-10-13 (current integrated checkpoint)

Evidence-only PRs #413/#414/#415/#416 are integrated after the original negative audit; PR #417 reconciles the Q05 reproducibility lessons. No product source or frozen PRD/L1/L2/DAG artifact was changed in this successor series. Current reviewed reporting base: `planning/v0.6-task-dag@60b77eaeea213152ce739eeb0ab190b9ddfd5e28` (tree `de60dd6bc4b10a96597df33fc86a1d00d00e3c5c`). The earlier BASE_HEAD above identifies the *historical original audit*, not the current source head.

| Gate | Successor evidence | Qualification consequence |
|---|---|---|
| Q02 / CJ2 | #413: 7/7 two-engine cross-engine NFS diagnostics, same WSL2 utility VM kernel | **BLOCKED_MISSING_EVIDENCE** for independent booted physical/VM Workers; no release RW promotion |
| Q03 / CJ3 | #414: 6/6 separately policy-pinned local Cell/NFS host route, source integrity/metadata/proxy fail-closed/bytes | **QUALIFIED_LOCAL_NFS_HOST_ROUTE**, *not* a complete multi-protocol/cross-host/default assertion; operator enforcer glue not a built-in generic factory |
| Q06 / CJ6 | #415: 8/8 Windows-host→WSL guard TCP diagnostics, truthful credential/domain inventory | **BLOCKED_MISSING_EVIDENCE**; external provider tunnel/domain + provider withdraw/outage cleanup not tested |
| Release regression | #416: clean Linux uid1001 frozen install + full 168-file suite, **2208 passed / 0 failed**; uid0 T08 reproduced separately | **PASS for supported Linux nonroot posture**. Root/Windows permission-dependent T08/T02 remains an explicit test-design concern, *not* a blanket release CI pass |
| Packaging | #416: signed Alpine local build + pinned digest checks, manifest build mode, rollback/cleanup PASS | **LOCAL PACKAGING PARTIAL**. Cloud injection/fresh cloud boot packaging, installable CLI distribution, Hidden Validation and independent Release Review still missing |

The earlier row `Full regression = NOT PASS / 2196+1` below is the **original Q05 root-posture observation**; it is superseded for the supported **Linux nonroot** posture by #416's exact-source 2208/0 PASS, not by an invented CI or release waiver. Likewise `Packaging = NOT OBSERVED` in the original table is superseded only for the proven local Alpine-image build/rollback segment. Historical evidence is preserved for provenance; the current qualified release posture remains **RELEASE_HOLD** due CJ1/CJ2/CJ3/CJ5/CJ6/CJ7/CJ8 and closure dependencies.

## Frozen PRD critical journeys: exact normative numbering

**Frozen Product authority** is `docs/product/PRD-v0.6-review-candidate-r1.md` (blob above). Program/DAG comments sometimes use older numbers; below is the binding mapping.

| Frozen PRD journey | Evidence received | Release assessment |
|---|---|---|
| **CJ1** MCP/HTTP build→run→logs→terminate, same principal/tenant | #356 real CP/Admin security/HTTP/MCP checks plus X01 source review | **PARTIAL / HOLD** — source owner-safe unimplemented high-level build/service actions remain `UNSUPPORTED`; no end-to-end complete CJ1 proof |
| **CJ2** Workspace survives replacing Worker with correct writer fence | #357 real NFS within one WSL2 kernel using separated client containers; #361 local NFS diagnostic | **HOLD** — independent physical Worker A/B host replacement and fenced stale writer proof missing |
| **CJ3** npm/PyPI/OCI/BuildKit locality, distinct routes, integrity | #358 real builder/job namespaces + bounded proxy/metadata deny/bytes | **HOLD** — separate Cell/NFS host-route E3 and full protocol/origin proof not qualified |
| **CJ4** prepared Cloud Runtime Image, distinct fresh boot | #359 Aliyun `cn-wulanchabu` Q04 observed image, boot, ABI, deps, secret absence | **QUALIFIED for pinned image production tuple only** — not a claim about Native execution parity or future image defaults |
| **CJ5** Docker/Native × Local/NFS equivalence | #361 Docker+Local executed; Docker+NFS raw local diagnostic; Native C/D typed unsupported | **HOLD** — formal B=NFS unsupported due Q02/Q03; Native C/D `NOT_RUN_UNSUPPORTED`; no four-cell PASS |
| **CJ6** stable private-Worker authorized Service HTTP(S) through IngressProvider | #360 guard/currentness local E3, no real external provider/domain | **HOLD** — real tunnel/provider, DNS/domain control, public/auth policy, epoch replacement and outage external requests missing |
| **CJ7** total cost of proposed defaults | #361 local workload bytes/latency and referenced #359 cloud image cost | **PARTIAL / HOLD for optimization-default promotion** — NFS cross-host, provider ingress, measured external origin and full operational spend not comparable; no default promotion |
| **CJ8** disabled/provider-failure isolation | Source tests, #358 relay-off and #360 CP/route fail-closed subset | **PARTIAL / HOLD** — real provider outage/host recovery + release-level restart/upgrade/migration not exercised |

### Conditional status register

- Docker+Local: **QUALIFIED within the pinned local tested tuple**, not a full v0.6 release claim.
- Docker+NFS: **local-real A/B diagnostics executed**, but **NOT_RUN_UNSUPPORTED for formal qualification** pending Q02 independent hosts + Q03 Cell/NFS host path. No prod opt-in/default.
- Native+Local / Native+NFS: **NOT_RUN_UNSUPPORTED**, runtime admission/dispatch rejects as designed; Q04 image-only proof does not override this.
- External Service exposure: **BLOCKED_MISSING_EVIDENCE**; never infer HEALTHY from provider config or local guard.
- Squid/BuildKit bounded egress: qualified only for verified builder/job-netns isolated route, not for a distinct NFS/Cell-host route.
- Cloud provider image: qualified for recorded Q04 tuple only, NOT generalized to an arbitrary provider account/VM.

## Version release gates — factual status

| Release gate | Present evidence | Q07 disposition |
|---|---|---|
| Exact Product/L2/DAG source currentness | Frozen blob identities pinned above | **PRESERVED** at this integration HEAD |
| Independent source reviews | Predecessor scoped PASS and exact-head merge/waiver records | **SOURCE PASS only** — not Release PASS |
| Affected suites | X01 R1 @#403 all selected suites passed; Q05 named 19/19 passed | **Scoped PASS**, not a full release test |
| Full regression | Q05 reports **2196 passed, 1 failed** `store-single-active T08 READONLY` in Linux-root posture, non-root positive only | **NOT PASS**; must reproduce/repair or establish independent exact-host gate posture per ADS |
| Real NFS two-host/physical fence | One-kernel container topology only | **BLOCKED_MISSING_EVIDENCE** |
| Host/Builder/NFS network policy | Builder+Job isolation, no separate NFS host path | **BLOCKED_MISSING_EVIDENCE** |
| Real IngressProvider external path | None; guard-only E3 | **BLOCKED_MISSING_EVIDENCE** |
| Full four-cell equivalence | Only Docker+Local formally admitted | **NOT QUALIFIED** |
| Confidential Hidden Validation | No current version-closure result supplied | **NOT RUN / NOT OBSERVED** |
| Complete packaging/install/upgrade/rollback | No exact version-closure evidence supplied | **NOT RUN / NOT OBSERVED** |
| Provider/host restart, migration, outage journeys | Only some bounded negative probes | **PARTIAL, not Release PASS** |
| CI | Development-only CI-unavailable waivers at predecessor exact SHAs | **NOT RELEASE CI PASS**; release waiver ungranted |
| Independent Release Qualification review | Not yet performed on a closing exact SHA | **NOT RUN** |
| Tag/baseline | Not authorized | **NO RELEASE TAG** |

## Minimum remediation / admission order

1. **Q02 real two independent hosts:** prove A is physically fenced, B does not gain RW before fence, old A stays unable to write across partition/rejoin, checkpoint and RO app readback. Attach original provider/host IDs, exact commands, negative outputs and cleanup; do not copy local container PASS.
2. **Q03 separate Cell/NFS host route:** real host-path enforcement, source integrity, metadata deny, bounded origin/proxy, proxy-down no direct fallback, bytes; distinct from BuildKit/Job netns.
3. **Q06 real ingress-provider/domain:** provide approved temporary domain/provider profile; Worker has no public IP, stable Cell guard endpoint, authenticated/public policy, old-route denial after epoch/replacement when provider withdraw fails, CP outage, live-stream revalidation, cleanup. Without provider/domain credentials no external E3 can be executed by GitHub/Web.
4. **CJ1/CJ5 product scope decision:** complete owner-safe build/service positive path and qualified Native if part of frozen P0, OR obtain a formal Product/L2/DAG amendment narrowing P0 (not an implicit Q waiver). Docker+NFS cannot be default in the present qualification state.
5. **Full release validation:** clean Node24/pnpm install and full regression in supported user/permissions posture; handle `store-single-active T08` READONLY failure; full critical journeys, confidential Hidden Validation, packaging/install/upgrade/rollback and independent Release Review.
6. **Only after all blockers close:** new exact integration SHA/tree and qualification PASS, separate release CI/waiver determination, tag/baseline. Never reuse development PR waivers as Release PASS.

## Controller disposition

```ini
DECISION=RELEASE_HOLD
FROZEN_P0_GAPS=CJ1;CJ2;CJ3;CJ5;CJ6;CJ7;CJ8
CI=NOT_RELEASE_PASS
FULL_REGRESSION=NOT_PASS
HIDDEN_VALIDATION=NOT_OBSERVED
PACKAGING=NOT_OBSERVED
INDEPENDENT_RELEASE_REVIEW=NOT_RUN
Q07_TASK_STATE=OPEN_PENDING_REMEDIATION
RELEASE_TAG=FORBIDDEN
```

This report is a **negative qualification evidence checkpoint** only, meant to avoid spending on a false-positive release. It is NOT a reviewed successful closure. Q07 stays open until missing real evidence and release-level gates are resolved or an authorized Product amendment changes the frozen promise.
