# P1-A local glibc guest validation — official ZCode 3.16.3 DEB (2026-11-10)

Offline/local only (Docker Desktop ubuntu:24.04 container `i847-zcode-deb`); NO cloud spend.

## Artifact (collected, not guessed)
- URL: https://cdn-zcode.z.ai/zcode/electron/releases/3.16.3/linux-x64/ZCode-3.16.3-linux-x64.deb
- bytes: 173,383,784
- sha256: 128132b195977fd0a8c8a6c295cf42fe159222d7a5c5efefd8b5f00ef88ab8b6
- file magic: `!<arch>\ndebian-binary` (real Debian package)
- CDN HEAD 200 both direct and via local proxy; publisher docs page lists DEB among Linux packagings.

## Guest
- ubuntu:24.04 image (Ubuntu 24.04.5 LTS), glibc; Electron libs resolved after DEB install EXCEPT
  `libasound.so.2` → `apt-get install libasound2t64` (the only missing runtime dep).
- `/usr/bin/zcode` = Electron desktop main: refuses root without `--no-sandbox`; NOT the headless path.

## Headless CLI (the product surface)
- Entry: `node /opt/ZCode/resources/glm/zcode.cjs` (agent CLI bundled inside the DEB), version `0.17.0`, exit 0.
- Node: official node-v24.21.0-linux-x64 tarball (glibc build) at /opt/node-v24.21.0-linux-x64.
- Builtin provider config: CLI probes `<entry dir>/provider/zcode-builtin.json`; DEB ships it at
  `/opt/ZCode/resources/config/provider/zcode-builtin.json` → symlink required at
  `/opt/ZCode/resources/glm/provider/zcode-builtin.json`. After that the CLI self-provisions
  `~/.zcode/v2/runtime/provider/linux-x86_64/0.0.0-dev/endpoint-<hash>/zcode-builtin.json`.
- Personal provider config: effective at `$HOME/.zcode/v2/provider_config.json` (desktop-layout
  default path). DeepSeek rule: api.type=anthropic-messages, baseUrl=https://api.deepseek.com/anthropic,
  model deepseek-flash, apiKey injected from env at runtime (0600, never baked into an image or repo).

## Proofs
1. `--version` → `0.17.0` (exit 0).
2. Headless DeepSeek run A: `-p "What is 17*3? ..." --mode yolo --json`
   → response "51", sessionId `sess_03c2bf8d-b241-4c40-aa46-915b20da75ec`,
   usage in=17753 out=2 (real model request; provider source=provider).
3. `--resume sess_03c2bf8d-b241-4c40-aa46-915b20da75ec -p "What multiplication did I ask ..."`
   → response "17*3=51", SAME sessionId, in=17833 out=23 — session continuity proven.

## Verdict
The official 3.16.3 DEB DOES support headless CLI on glibc Ubuntu 24.04 — no P1 incompatibility,
no need for an official-source build substitute. Route per #847 comment A is viable:
Ubuntu 24.04 base + pinned DEB + Node 24 + systemd unit port of ecf-agent-entry.

## Billing readback attempt (2026-11-11, BEFORE any new paid work)

- BSS OpenAPI `business.aliyuncs.com` (2017-12-14):
  - `QueryAccountBalance` → 400 **NotAuthorized** ("This API is not authorized for caller")
  - `QueryAccountBill` / `QueryInstanceBill` → 400 **NotAuthorized** (same RAM wall)
  - `bssopenapi.aliyuncs.com` → ENOTFOUND (not a resolvable endpoint for this account)
  - `DescribeResourceCoverageTotal` passes auth but requires a parameter contract not
    satisfiable without docs; not usable as a balance/bill substitute
- Conclusion: the RAM key used by every prior E3 has NO billing-read permission —
  this is the concrete reason #637's receipt said "billing API not queried".
  Actual-spend readback will therefore be: region census (DescribeInstances, authorized)
  + instance-lifetime × recorded unit price derivation, plus the explicit NotAuthorized
  evidence above. Budget go/no-go for any paid leg is decided against that derivation
  vs the shared USD 3 (≈¥21) cap with the prior ≈¥13–16 carry — if the margin cannot
  bound the new spend, the paid legs are reported BLOCKED, not attempted.
