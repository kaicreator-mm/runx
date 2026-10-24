# runx v0.6.2 — Product Scope and Acceptance Baseline

Status: CONTROLLER_FROZEN_FOR_IMPLEMENTATION
Baseline: `main@9b4328d76751d56bf54dc964034b34f816bd61a8`
Integration: `version/v0.6.2`
Version tracker: [#603](https://github.com/kaicreator-mm/runx/issues/603) (milestone 3)
Product authority: the user's explicit request to move both v0.6.1 review reports into v0.6.2 and drive them to completion.
Standard: ADS 4.14.0 at `584512e8566408bed479192753c12a036309d277`.
Findings register: [REVIEW-FINDINGS.md](REVIEW-FINDINGS.md) (the persistent inventory for both review reports and the T12 defect→regression map).

## 1. Purpose

v0.6.2 is a correctness, security, reliability and maintainability release candidate. It addresses the concrete code-review findings produced against v0.6.1, preserves the existing package responsibilities and public behavior except where a finding requires a fail-closed correction, and leaves final main integration/tag/publication to a separate release decision.

This version does not claim that v0.6.1's restricted source-only qualification or historical E3 evidence proves any changed v0.6.2 source. Real cloud, privileged systemd, public ingress, multi-host and production deployment gates remain separate and must be honestly reported as PASS, FAIL, BLOCKED or NOT_RUN.

## 2. Required outcomes

### A. Admin and tenant security

- API token roles are runtime-validated at every trust boundary; unknown roles fail closed at mint, persistence readback and authorization. Existing invalid tokens are refused.
- Login redirects allow local absolute paths only and reject protocol-relative/external targets.
- `/api/v1/summary` distinguishes CP failure from an actually empty job set; the UI cannot clear failure indicators on unknown data.
- Login has bounded abuse protection and no unbounded synchronous password-hash work in the event loop. Preserve successful authentication and username/password failure semantics.
- Agent-facing runtime-revision reads enforce authenticated lease/tenant/visibility/READY authority rather than direct unrestricted Store reads.

### B. Application protocol

- Admin→CP invoke envelopes have one shared canonical schema, including a bounded canonical query representation.
- Query is authenticated with the same assertion as method/path/body/tenant/role/operation; no unsigned query side channel exists.
- Valid list/filter/pagination requests work end to end; malformed, oversized and ambiguous queries fail closed.
- Assertion validity has a bounded maximum window and nonce retention cannot be extended by an unbounded caller-selected expiry.

### C. Acquire, lease and provider recovery

- Generic Job acquire retries and CP restarts resume the same durable effect/lease/token; transient unknown outcomes never mint a second effect.
- `Requested`/`Acquiring` leases have explicit recovery and GC semantics. Sweeper/reaper coverage includes previously abandoned states.
- Tencent duplicate-token recovery never binds a missing resource ID. Recovery performs ownership/currentness reconciliation and deadman installation before success.
- Provider response-loss paths are classified as indeterminate, not definitive failure. No resource-ID-less success is representable at the adapter boundary.
- Aliyun GC coverage follows the provider's configured regions rather than silently collapsing to one default region.
- Spotpick does not cache a total-provider-outage empty result as healthy capacity, and cached warnings/degraded state remain visible. Cache growth is bounded.
- Related lease state writes preserve terminal-state and cancellation invariants under observe/release/cancel races. Environment leases retain their real tenant.

### D. Worker execution, network and artifacts

- Job and Environment execution share one lifecycle authority for prepare, launch, monitor, abort/drain, verified teardown, collection and terminal reporting.
- Every gated Environment execution receives budget/counter/heartbeat monitoring equivalent to the Job lane. Monitor/heartbeat failures fail closed.
- The independent gate watchdog is actually composed and supervised in production, not merely exported for tests. Startup and shutdown ownership are explicit.
- Process timeout/abort handles descendant processes; Environment stop/release/deadman drains or aborts in-flight work. Restart cleanup handles only exact owned leftovers.
- Artifact collection and storage writes have explicit object/count/total-byte limits and streaming hashing/upload where supported. Oversize data fails with a typed error, not OOM or silent truncation.
- Docker/containerd cleanup is scoped to the current execution identity; it cannot delete another job's containers.

### E. Woodpecker and relay

- Whole-request deadlines include response headers and body; a stalled body cannot permanently stop the scaler loop.
- Retry policy distinguishes idempotent reads from non-idempotent mutations. `createAgent` has deterministic identity/reconciliation and cannot accumulate duplicate agents through blind POST retries.
- Bootstrap env keys are validated; reserved values cannot be overridden through newline, shell or EnvironmentFile injection.
- Npm/PyPI shared-store outage, origin fallback, tenant binding and path normalization follow one explicit fail-closed/verified-fallback policy. Integrity is always rechecked before serving.

### F. Existing Service and SSH findings

- Integrate and revalidate the reusable Service RUNNING intent-binding, STOP retry and bounded RUNNING proof retry changes (#536/#537/#538).
- Integrate the CP-side SSH revoke fence callback and duplicate-read reduction (#535/#539 partials), then complete trusted composition for auth socket, peer verification, startup reconciliation, bounded periodic sweep and independent watchdog.
- No public SSH/EIP exposure is enabled by these tasks. Real systemd/live-session evidence remains a separate required environment gate for any production qualification claim.
- Replace cross-package `../../contracts/src/...` deep imports with the public `@ecf/contracts` entrypoint and prevent recurrence.

### G. Admin, storage and read-side bounds

- Cache eviction accepts an explicit tenant scope and cannot erase all tenants when asked to evict one tenant. Preserve shared immutable entries unless explicitly targeted.
- Admin log/read endpoints use bounded incremental reads/pagination rather than repeated whole-history transfer/rendering.
- Signed URL TTL and storage read/write modes have bounded contracts.

### H. Structural quality and architecture

- Introduce a shared execution supervisor rather than adding more parallel lifecycle copies.
- Split `createAdminServer` by composition, authentication/policy, domain routes and views while preserving its public facade.
- Split `SqliteStore` by aggregate repositories behind a compatibility facade, with one database handle and one Unit of Work/transaction authority. Do not split atomic cross-aggregate operations across connections.
- Reduce `EnvironmentAgentRegistry` to coherent command/presence/bridge responsibilities; break runtime import cycles by depending on neutral types/ports.
- Extract whole-request HTTP policy and shared wire schemas; do not create catch-all utility modules or deep BaseProvider/BaseRuntime inheritance.
- `ReuseObjectStore` and `GateRuntime` receive bounded internal extraction where it improves lifecycle ownership without changing their proven algorithms or public contracts.

### I. Tests, CI, documentation and release metadata

- Main and version-branch changes have a deterministic Woodpecker regression path with real exit codes.
- Default test commands include quality scripts and restricted launcher tests through explicit profiles; `.test.mjs` blind spots are removed.
- Linux-only tests run in their proper profile; Windows development tests no longer fail merely because POSIX-only fixtures ran unguarded. No required Linux coverage is deleted.
- Add cross-package import guards and risk-focused contract/fault-injection tests for every corrected defect.
- Current README/support matrix distinguishes v0.6.2 source completion, qualification and full-capability release. Historical frozen documents are not rewritten as current status.
- No tag, GitHub Release or main merge is implied by this scope.

## 3. Non-goals and constraints

- No broad product redesign, microservice migration, language rewrite, new cloud provider or new public API feature unrelated to the review findings.
- No real cloud resource creation, public ingress exposure, production deployment or host-wide configuration change without a separately authorized environment task.
- No secrets, private keys, signed URLs or production data in source, Issues or evidence.
- No catch-all `common/utils` package, no BaseProvider hierarchy, no split that breaks SQLite atomicity or duplicates domain state machines.
- No test weakening, deletion of required Linux coverage, false PASS, or reuse of old-SHA evidence as new-SHA PASS.

## 4. Version completion definition

v0.6.2 implementation is complete only when all Task Packs are integrated and independently reviewed as required, every reported defect has a regression or an explicitly documented environment blocker, typecheck and all applicable deterministic profiles pass on the final integrated SHA, and current documentation records any remaining NOT_RUN/BLOCKED real-environment qualifications.

Version RELEASE remains BLOCKED until the owning release authority evaluates the final candidate and all applicable real-environment/release gates. Source completion must not be advertised as full production qualification.
