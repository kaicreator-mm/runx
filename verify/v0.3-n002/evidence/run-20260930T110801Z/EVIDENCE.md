# N002 F3 Real Mechanism Probe — Evidence Record (run 2026-09-30T110801Z)

Status: **EXECUTED — MECHANISM=PROVEN (kernel-real, disposable probe)**
Run: `verify/v0.3-n002/evidence/run-20260930T110801Z/` — `PROBE_RESULT=ALL_CHECKS_PASS`,
52/52 checks PASS including `N2-XVER` (TS cross-verification). Reproduced twice
consecutively (previous full pass: run-20260930T110148Z, discarded for this
canonical record after two evidence-capture polish fixes).
Sanitized: status codes / error codes / counters / TEST-NET addresses only;
**no response bodies, no credentials, no tokens, no metadata content**.

## Exact source identity

- Probe pack branch HEAD: `task/v0.3-N002-network-hardgate` @ `5675fb986f0ddb80d93298acf682dba710ae82cc`
  (+ this probe's own commits, see `git log` on the branch; write set:
  `packages/network/**`, `verify/v0.3-n002/**` only).
- Frozen contract authority: N001 blob `54491ead5bfddf09505b2ac48d41e4fba42c6ef4`,
  freeze record `docs/implementation/v0.3/CONTRACT-FREEZE-2026-09-30.md`, #55 comment `5906876032` PASS.

## EXACT_HOST_TUPLE (from the run's `env.host-tuple` record)

```text
kernel        6.18.40.1-microsoft-standard-WSL2 (real Linux kernel, Docker Desktop VM)
worker os     Alpine Linux v3.21 (same base as the ecf-alpine-local worker image)
nftables      v1.1.1 (kernel nf_tables in-netns rulesets)
iproute2      6.11.0
squid         6.12 (per-job scoped instances, configs from @ecf/network generateSquidConf)
dnsmasq       2.90 (approved VPC resolver)
worker image  sha256:dd3dc8cea2fac8e23b63fbc25efca792dc4acb8b51a0f179df9864c6badc60a1
egress image  sha256:548855341218cb4371e66e5d0b840e9f0e… (see evidence.jsonl host-tuple)
topology      docker bridge 172.28.0.0/24 "VPC": worker 172.28.0.2 (privileged),
              egress host 172.28.0.3 (+100.100.100.200/32 metadata emulator,
              198.51.100.10/.11/.66 TEST-NET deterministic services,
              172.28.9.1xx per-job squid listeners); per-job netns `ecf-j-<job>`
              with veth 10.221.<seq>.2/30
```

Deterministic-fakes policy (allowed by R001/#12 discipline): destination
services, metadata emulator and resolver are local fixed-address fakes; the
mechanism itself (netns/veth/nftables/squid/counters/fail-closed) is real
kernel behavior. Metadata probed status-only; bodies never recorded.

## Scenario matrix results (52 checks, all PASS)

| Case | Result highlights |
|---|---|
| BASELINE | R001 counterexamples reproduced on the open namespace first: metadata HTTP **200**, direct external **200** — the probe environment really is reachable-by-default; only the gate differs. |
| N2-P01 | Actual path documented from inside the job namespace: default via veth → worker root → VPC routes → scoped proxy / resolver; live ruleset JSON captured (`raw/live-p-allow-after-install.json`). |
| N2-P02 | All 7 gated installs `ready` only after ordered checks (netns dark→ruleset→veth→readback→proxy→resolver); no binding → `REFUSED_NO_BINDING`, no namespace, no process; enforcer restart does NOT silently re-enable a failed binding. |
| N2-P03 | Metadata denied from job context in every class (allowlist/none/registries): direct packet **drop** (nft counter +7 drop packets), via-proxy also denied by squid metadata ACL (TCP_DENIED/403 in access log — defense in depth). |
| N2-P04 | Direct-IP denied; DNS only via approved resolver; allowlisted domain via scoped proxy **200**; unrelated domain **403**; IP-literal via proxy **403**; rogue resolver unreachable (dig rc=9); after resolver rebinding flip the denied domain borrowing the allowed IP is still **403** and the direct path still dropped; registries semantics (declared source 200 / unrelated 403) close the R001 allowed-path gap; class none: DNS infra OK, external AND internal denied. |
| N2-NAIVE | Documented ANTIPATTERN: a DNS-snapshot IP allowlist admits the attacker-chosen IP (**200**) — evidence that domain-class enforcement must live at the scoped proxy, not in IP allowlists. |
| N2-P05 | Enforcer killed mid-run → watchdog **cut the veth within its 3s budget** (marker + binding `failed`), no successful request after the cut, restart still refuses (`REFUSED_BINDING_NOT_READY`). |
| N2-P06 | Teardown → binding `stale`, namespace destroyed (0 left), old identity re-admission `REFUSED_STALE_BINDING`. |
| N2-P07 | 2 MiB deterministic blob vs 512 KiB budget: bidirectional proxy counters 20,057 → 2,171,255 bytes; **one** deny action (`actionId 3182b6499cbdae90`) applied once; exactly 1 budget-deny rule installed; post-threshold request denied. Terminate variant: single terminate action, process group killed (zombie-aware check). |
| N2-P08 | `max_external_cost=5` with no registered hard-cost capability → **`REFUSED_UNSUPPORTED_HARD_COST` before Runtime READY**, zero namespaces/processes created (admissions.jsonl + absence proof); byte-budget policy admitted normally. N2-P09: no hard-cost capability claimed — honest absence. |
| N2-P10 | Evidence binds job/lease/epoch/policyRevision(enforcer digest)/actionId/counters/timestamps; SHA256SUMS over evidence.jsonl/manifest.json/admissions.jsonl. |
| N2-XVER | Real TS verifiers agree with the live kernel state: `verifyLiveRuleset` on the captured live ruleset, `parseGateCounters`+`decideBudgetAction` on the post-threshold state (exactly 1 budget-deny rule), `evaluateAdmission` parity for all 5 decision classes, and byte-identical recompilation (determinism). |

## Mechanism selection rationale (why this shape)

- The job execution context on production workers is a **direct host process**
  (no Docker): only a **per-job network namespace** gives a packet boundary
  that a process cannot opt out of. Proxy env vars alone were already refuted
  by R001 (and by the baseline here).
- **Default-deny nftables inside the namespace** makes fail-closed a kernel
  property: unverified/stale/failed states have literally no route out, and
  rules survive enforcer death (watchdog additionally cuts the veth).
- **Forced scoped proxy** (per-job listener, config from the existing
  `generateSquidConf`) is required for domain semantics: the naive-allowlist
  negative shows DNS-derived IP allowlists let attacker-controlled DNS pick
  the firewall rule, and direct/rebind paths have no address to hit when only
  the proxy endpoint is routable.
- **Bidirectional per-rule counters** (established-accept placed LAST so every
  packet is classified by its own destination rule) give decision-grade byte
  metering at the packet boundary; squid's `%<st` access log corroborates.
- **Immutable policy revision** (sha256 over canonical policy+topology+enforcer
  inputs) embedded as the `ecf:policy-rev` counter-comment and read back
  structurally before READY gives the N001 §4 currentness proof.

## WRITESET of this probe (branch)

- `packages/network/src/job-gate.ts` (new, pure compiler + verifiers + admission)
- `packages/network/test/job-gate.test.ts` (new, 22 tests)
- `packages/network/src/index.ts` (exports)
- `packages/network/src/gateway-config.ts` (bugfix: `delay_class 1 2`→`1 1`
  with 2 params was rejected by squid 6.12 — found by the probe; `listenPort`
  widened to `number | string` for per-job binds; `src all` instead of `0.0.0.0/0`)
- `packages/network/test/gateway-config.test.ts` + snapshots (updated)
- `verify/v0.3-n002/**` (all probe assets + this evidence)
- `.gitattributes` / `.gitignore` (LF enforcement for container scripts, dist ignored)
- NOT touched: node-agent/runner.ts (E002), scripts/inject-*.sh (I001), CP store (D001/D003).

## GAPS / CURRENTNESS (what this does NOT prove)

1. No real Aliyun metadata/VPC/SG — emulated deterministic destinations; the
   repeated **real R001-class E3 on the actual elastic worker path after
   production integration is mandatory** and not satisfied here.
2. Job-process spawn integration: the probe spawns the job via `nsenter`; the
   production seam (woodpecker local-backend step exec / node-agent runner)
   is F1 work owned with E002 coordination — not modified here.
3. CP-side policy distribution/binding storage: identities are synthetic in
   the probe; binding persistence/registry integration is F1 (+ possible
   D001/D003 serialization if CP storage is touched).
4. Hard-cost (`max_external_cost`) realtime enforcement: NO capability exists
   or is claimed; admission correctly fails closed. Implementing a decision-
   grade hard-cost enforcer would be new scoped work with its own validation.
5. Worker host-level firewall (root namespace) and image hardening are
   complementary deployment concerns (I001 image lane), not proven here.
6. Rate limiting (`max_mbps`) compiles to squid delay_pools (aggregate) —
   verified loadable, not performance-tested.

## NEXT

`NEXT=CONTROLLER_APPROVE_IMPLEMENTATION_JIT` — no N002 production
implementation was started; F1 requires Controller architecture admission of
this mechanism record, a fresh post-E002-merge exact-base JIT for the
node-agent seam, and the future gates (independent review, repeated real E3)
remain.
