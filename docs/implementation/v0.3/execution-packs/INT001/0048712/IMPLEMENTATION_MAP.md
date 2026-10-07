# INT001 — Implementation Map (exact base 0048712)

1. E3-2 provisioning: study the worker bootstrap seam — scripts/inject-alpine-local.sh
   (I001) and packages/node-agent/src/main.ts/config.ts (startup). Choose the
   authoritative point (image injection OR first-boot node-agent startup) and
   implement idempotent provisioning (sysctl net.ipv4.ip_forward=1; nftables
   or iptables MASQUERADE for 10.221.0.0/16 on the host egress — reuse the
   repo's nftables idiom). Detection seam: the gate runtime (or agent) verifies
   host provisioning before accepting gate-dependent assignments; fail-closed.
2. Authority matrix: walk the live packages — produce the concern->owner table
   (lease/assignment, image/provenance, network gate, store, admin bootstrap,
   woodpecker env, autoscaler, delivery) with exact file paths; verify no
   duplicates; record in BUILD-RECORD.md.
3. Critical Journey fixtures: CP start -> admin bootstrap -> node-agent
   registration -> assignment with gate intent -> job completion -> restart
   cycle; failure variants per FAILURE_MATRIX.
4. Docs: one authoritative configuration path (config keys -> consumer ->
   authority) in the integration docs.

Non-goals: contract redesign; reimplementation of accepted semantics; E3
re-run unless gate-path bytes changed (then INT-E3R via the e3 harness).
