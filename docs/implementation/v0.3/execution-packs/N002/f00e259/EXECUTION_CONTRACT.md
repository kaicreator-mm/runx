# N002 production F1 — Execution Contract (exact base f00e259)

Builder is bound to this contract. Any deviation outside the write set or
semantics below requires returning to the Controller.

## Goal

Wire the F3-PROVEN per-job netns hard gate (dual 130/130 real-kernel runs,
review 5926409632) into the REAL production execution path so that every
v0.3 job runs only inside an installed, exact-attachment-verified, admitted
network namespace — fail-closed at every boundary, exactly per frozen N001
(blob 54491ead…). No pseudo-gate, no config-only enforcement.

## Mandatory production constraints (admission record 5926450800)

1. REAL direct-host path: `packages/node-agent/src/runner.ts::executeOne`
   must not start the job process until the gate for THIS job is compiled,
   installed (netns + veth + nft ruleset), EXACT-readback-verified
   (incl. chain type/hook/priority) and ADMITTED
   (evaluateAdmission with fresh live evidence + heartbeat). Refusal paths
   fail the assignment BEFORE any process/scratch side effect beyond the
   Preparing state itself.
2. CP-side persistence: the enforcement binding (policy_revision, enforcer
   identity, gate addresses, status) persists through the REAL CP store
   (D003 single-active SQLite) tied to lease/assignment state — no parallel
   ad-hoc state store. Assignment carries the compiled gate intent or the
   spec + topology the agent compiles identically (deterministic compiler).
3. Node-local enforcement processes: monitor (heartbeat + byte counters +
   idempotent budget actions) and an INDEPENDENT watchdog (verified cuts,
   kill-switch fallback) run as real node-local processes on the worker
   (I001 Alpine image seam: OpenRC service units where applicable). The
   agent's own death must still fail jobs closed.
4. Frozen N001 semantics preserved EXACTLY: unsupported max_external_cost
   refuses before resources; metadata deny set non-overridable; scoped
   proxy the only external path; fail-closed on stale/missing enforcer
   within the declared heartbeat budget.
5. Real-environment validation: after wiring, repeated real R001-class E3
   on real Aliyun (real metadata/VPC/SG paths), TEST-NET evidence never
   substitutes. E3 owns its own dispatch/issue; the build gate here is
   deterministic + mechanism tests.
6. Review: fresh isolated subagent exact-HEAD review, then Controller
   currentness + expected-head CAS merge.

## Write set (exact)

- packages/node-agent/src/** (runner integration, gate runtime client)
- packages/network/src/** (production wrappers around the F3 compiler —
  install/verify/admit/monitor orchestration usable from node-agent)
- packages/control-plane/src/** (binding persistence + gate intent in
  assignment delivery; reserved-env invariants intact)
- packages/contracts/src/** ONLY if a wire type is strictly required
  (additive, zod schema; no semantic change to NetworkSpec/N001)
- tests mirroring every touched package (packages/*/test/**)
- verify/v0.3-n002/evidence/f1-*/** (raw gate logs, SHA256SUMS)
- docs/implementation/v0.3/execution-packs/N002/f00e259/** (pack upkeep)

Forbidden: weakening any F3 verifier/admission semantics; the frozen N001
contract text; .gitattributes/.gitignore root changes; unrelated packages;
credential material in evidence.

## Deterministic gates (all must pass, raw logs committed)

pnpm install --frozen-lockfile; pnpm typecheck; focused suites for every
touched package; full pnpm test. Evidence bundle under
verify/v0.3-n002/evidence/f1-<runid>/ with identity.md (exact head/tree),
commands.tsv, raw logs, SHA256SUMS covering every artifact.

## Honesty rules

Disclose every deviation and environment fact. A mechanism infeasible in
the real worker context is reported BLOCKED with evidence — never a
workaround that silently drops enforcement. PR PASS is not Release PASS.
