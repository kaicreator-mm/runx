# N002 F3 repair re-validation — run-20260930T-run2

Second complete exact-HEAD execution (independent fresh environment: worker +
egress containers and network recreated) after the #78 repairs. Reproduces
run-20260930T-run1 from the same committed source.

- Executed from clean committed HEAD `46edaaa2f9e49632f0b6bd55cafc2ad0a03d5442`
  (tree `bdba3bf2870998bcd9e70e3fec6251e4421bcfaf`), `dirtyTrackedFiles: 0`.
- Result: **87/87 checks PASS, 0 FAIL** (run-end `passEvents:87 failEvents:0
  totalCheckEvents:87`); `PROBE_RESULT=ALL_CHECKS_PASS TOTAL=87`;
  TS cross-verification (N2-XVER) green.
- Watchdog: staleness 2530ms + 400ms cycle cap = 2930 <= 3000ms budget;
  direct same-clock kill->cut measurement PASS.
- Throttle: postWindow 906 KiB / 3s against the declared 256 kbytes/s kernel
  cap (bidirectional `limit rate over` + explicit burst); single action.
- Enforcement-failure ledger: exactly the three designed injection negatives
  (p-tamper verify-failure, p-meter meter-failure, p-instfail
  action-install-failure) plus one p-cost installer refusal — no spurious
  fail-closes.
- All 112 run artifacts covered by SHA256SUMS (incl. dist-configs copy/digests,
  source-tree binding, primary raw captures).

See run-20260930T-run1/EVIDENCE.md for the per-finding closure map (same
87-check matrix). Sanitization: status-only probes, no response bodies, no
credentials or secrets.
