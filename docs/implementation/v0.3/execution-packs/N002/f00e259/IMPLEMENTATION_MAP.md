# N002 production F1 — Implementation Map (exact base f00e259)

## Production seams (all verified available at this base)

1. **Job spawn path** `packages/node-agent/src/runner.ts::executeOne`
   (E002-merged): Preparing → [GATE HERE] → Running → Collecting. The
   current spawn: sanitizeJobEnv → this.runtime.run({...}). F1 inserts the
   enforcement boundary between Preparing and Running and wraps the actual
   process launch to enter the per-job netns (nsenter on the process
   backend; equivalent seam on docker/containerd backends — the gate
   precedes the backend and the backend's container must join the netns).
2. **Gate runtime** `packages/network/src/job-gate.ts` (F3-proven compiler +
   verifiers, 5689ec7): compileJobGate / verifyLiveRuleset / parseGateCounters
   / decideBudgetAction / evaluateAdmission / installPrecondition. F1 adds a
   production orchestrator module (install → verify → admit → monitor →
   teardown) around them — no semantic changes to the F3 core.
3. **Enforcer + watchdog as real processes**: F3's enforcer.sh/watchdog.sh
   logic ports to a node-local daemon (monitor loop, heartbeat on
   /proc/uptime, byte counters, idempotent actions, verified cuts,
   kill-switch fallback). I001 Alpine image seam: OpenRC units
   (ecf-enforcer, ecf-watchdog) or supervised children with independent
   liveness — the watchdog must survive the agent's death.
4. **CP persistence** `packages/control-plane/src/store/sqlite.ts` (D003):
   new enforcement_bindings table (job_id, lease_id, epoch, policy_revision,
   enforcer_id/revision, netns/veth/addr, status, timestamps) transitioned
   with lease lifecycle; assignment delivery carries the gate intent
   (spec.network + worker topology + enforcer identity) so the agent's
   deterministic compile reproduces the same policy_revision.
5. **Worker topology**: per-worker resolver/proxy/internal-CIDR config +
   metadata endpoint set (frozen union), delivered via the agent config
   seam (packages/node-agent/src/config.ts).

## Suggested build order (one-concern commits)

1. packages/network production orchestrator + unit tests (F1-U2/U5).
2. runner integration + node-agent tests with a fake gate runtime (F1-U3).
3. CP persistence + assignment intent + store tests (F1-U4/U6).
4. real-kernel local integration evidence (F1-I1) + gates bundle.
5. Post-merge: E3 dispatch (real Aliyun) — separate authority.

## Non-goals

N001 text changes; E002 assignment semantics; I001 image rebuilds (the
image seam is consumed, not rebuilt); W001/#97 reserved-env scope; auth.
