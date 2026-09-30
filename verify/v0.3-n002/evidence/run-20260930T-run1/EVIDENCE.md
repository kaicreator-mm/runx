# N002 F3 repair re-validation — run-20260930T-run1

First of two complete exact-HEAD executions after the #78 (P1x5/P2x5) repairs.

- Executed from clean committed HEAD `46edaaa2f9e49632f0b6bd55cafc2ad0a03d5442`
  (tree `bdba3bf2870998bcd9e70e3fec6251e4421bcfaf`), `dirtyTrackedFiles: 0`
  (run-start record; the probe refuses a dirty tracked tree).
- Result: **87/87 checks PASS, 0 FAIL** (machine-counted `check()` events;
  run-end record `passEvents:87 failEvents:0 totalCheckEvents:87`).
- `PROBE_RESULT=ALL_CHECKS_PASS TOTAL=87`, TS cross-verification (N2-XVER) green.
- Host: Docker Desktop Linux kernel (real netns/veth/nftables/squid/dnsmasq,
  privileged Alpine worker) — see `evidence.jsonl` `host-tuple`.

## #78 finding closure evidenced in this run

- **P1-1** metadata non-overridable: `metadata_deny_class_*` PASS for all five
  classes; `metadata_deny_hostile_topology_override` PASS (000 under
  `metadataEndpoints: []` + metadata IP inside `internalCidrs`);
  `hostile_compile_still_carries_mandatory_metadata_drops` = 8 live drops
  (4 frozen endpoints x 2 directions).
- **P1-2** exact readback + currentness: every `install_ready_*` PASS with
  `ruleset-installed PASS "exact ordered readback equals the compiled spec"`;
  `exact_readback_verify_untouched_passes` / `same_comment_altered_rule_detected`
  (live malicious same-comment proxy rule -> verify FAIL) / `tampered_gate_fails_closed`
  / `tampered_gate_admission_refused` all PASS; raw diff `raw/verify-p-tamper.diff`.
- **P1-3** watchdog bound: `watchdog_death_to_cut_measured_within_3000ms` PASS
  (direct same-clock kill->cut measurement) and
  `watchdog_lasthb_to_cut_plus_cycle_within_3000ms` PASS (staleness 2500ms +
  400ms cycle cap); `stale_heartbeat_install_not_ready` PASS (install refused
  with a stale heartbeat, namespace destroyed). `raw/watchdog-events.jsonl`.
- **P1-4** meter/action failures: counter-read failure injection ->
  `counter_read_failure_*` PASS (job failed closed, veth cut, ledgered, no
  durable action); install-failure injection -> `install_failure_*` PASS;
  both recoveries re-apply exactly once. `raw/enforcement-failures.jsonl`.
- **P1-5** installer cost precondition: `cost_policy_direct_install_refused` +
  `cost_policy_zero_namespaces_ever_created` / `zero_veths_ever_created`
  (whole-list before/after comparison) + `cost_policy_installer_refusal_ledgered`
  PASS. `raw/install-refusals.jsonl`.
- **P2-1** root `.gitattributes` removed / `.gitignore` restored at HEAD_A.
- **P2-2** deterministic accounting: 87 = emitted check events = bash counter
  (mismatch would abort the run).
- **P2-3** exact-HEAD binding: `raw/source-tree.txt`, `raw/probe-source.sha256`
  (executed probe sources hashed from HEAD), `dist-configs/` +
  `dist-configs.sha256`, `SHA256SUMS` over all 112 run artifacts incl. primary
  captures.
- **P2-4** all-class metadata negatives: see P1-1 (five classes + hostile).
- **P2-5** real throttle: `throttle_rule_installed_both_directions` = 2,
  `throttle_single_action` = 1, `throttle_postwindow_within_token_bucket_bound`
  PASS — postWindow 909 KiB / 3s against the declared 256 kbytes/s kernel cap
  (limit rate over + explicit burst, bidirectional); pre-window 197 KiB sample
  stayed under the 256 KiB threshold. max_mbps compiles a kernel token bucket
  on the only external path (p-internet gate, `dist-configs/p-internet/`).

Sanitization: status-only probes, no response bodies, TEST-NET/VPC emulation
addresses only; no credentials or secrets.
