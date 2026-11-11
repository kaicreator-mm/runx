i85x-hk host-key subleg — extracted evidence notes

worker-ssh-info-reissue-conflict.json: the LAST worker_ssh_info MCP call in the
run re-issued while the first grant was still ACTIVE, and the frozen grant
service correctly DENIED it ("SSH key already assigned or grant identity
conflict" — the one-key->one-target unique slot doing its job). That call
overwrote the file that previously held the AVAILABLE result. The AVAILABLE
receipt is preserved in:
  - ../events.ndjson  event "worker-ssh-info-available" (WROTE_PROFILE host=…,
    fp=SHA256:tcPYN9AmdWHe8ZZtY44qkGwoXbf2rhIp/kFhGz2Dfoo, status=AVAILABLE,
    lease=lease-f46aa452…, ip=172.30.0.198, no_pub=true)
  - ../serve-journal-tail.log + the live serve journal (bridge/grant flow)
  - ../strict-ssh-gate.json (the rendered pin proven equal to the actual worker
    host key over the strict channel — the strongest form of the receipt)

strict-ssh-gate.json: consolidated gate record. pin_key_sha256 == actual_key_sha256
(08048b1f41fc94a089870f21a47d32263201b40bd3a78252f1ede46743aadde7), strict_login_ok=true,
worker_hostname=iZt4n5wx5i92lpz3vagosjZ.

No secrets in this extraction (scanned): public host keys, digests, unit names, journal lines.
