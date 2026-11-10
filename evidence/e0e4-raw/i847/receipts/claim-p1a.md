<!-- ads:github -->
```yaml
schema: ai-dev/event-v2
event: CLAIM_ACCEPTED
actor_role: builder
operator_kind: other
operator_id: zcode-local:runx-v063-i847-final-close-r2
repository: kaicreator-mm/runx
task: "#847"
claim_id: runx-v063-i847-final-close-r2
claim_generation: 2
claim_state: ACCEPTED
execution_profile: LOCAL_BUILDER_REPAIRER
execution_environment: LOCAL
branch: task/v0.6.3-zcode-ubuntu-deb-image-r1
base_sha: 13b4843c2728fb0b1964231d60b513b9177a0e6b
write_set:
  - scripts/image/agent-zcode-build.mjs
  - packages/cli/src/agent-image-recipe.ts
  - packages/cli/test/agent-image-recipe.test.ts
  - scripts/image/trust/ubuntu-cloud-image-signing-key.asc
writer: zcode-local:runx-v063-i847-final-close-r2
repairer: SAME_WRITER_UNTIL_EXPLICIT_HANDOFF
native_dag_changes: FORBIDDEN
cloud_effect: FORBIDDEN_UNTIL_BILL_READBACK
version_merge: AFTER_GATES
main_merge: FORBIDDEN
```

## P1-A scope freeze (Ubuntu 24.04 + official DEB + systemd entry) — #848 lane closed first

PR #848 qualification per handoff step 1, all gates green, no repair needed:
- Node v24.21.0 `corepack pnpm -r typecheck` EXIT=0; focused `@ecf/control-plane` agent-boot vitest 24/24 EXIT=0
- Standalone POSIX gates (win32 early-return bypassed via direct driver): `sh -n` all 3 pinned handlers PASS; probe smoke broken→`no`, functional→`yes`, hung→`no` (timeout-bound at 15.1s wall)
- Independent exact-SHA review at a70fd8e2/tree 38347c32: **APPROVE**, no blocking findings (PROXY three-state tightening confirmed; cell-runtime/woodpecker gates untouched)
- Version-only merge performed: version/v0.6.3 = **13b4843c** (PR base version/v0.6.3; main NOT touched; CI deferred to one final Woodpecker regression per handoff)

## P1-A pins collected BEFORE edits (per #847 route A: no guessed URLs)

- ZCode DEB 3.16.3: `https://cdn-zcode.z.ai/zcode/electron/releases/3.16.3/linux-x64/ZCode-3.16.3-linux-x64.deb`, 173,383,784 bytes, sha256 `128132b195977fd0a8c8a6c295cf42fe159222d7a5c5efefd8b5f00ef88ab8b6` (measured at verified download; publisher publishes no sidecar checksums)
- Node 24.21.0 linux-x64 glibc tarball sha256 `fd8e59d5a511510f6a298afb548f18c7d2b1be404d8b4a27d94fbe49f56cb2d6` cross-checked against nodejs.org SHASUMS256.txt
- Ubuntu minimal cloud image (dated, immutable): `https://cloud-images.ubuntu.com/minimal/releases/noble/release-20261105/ubuntu-24.04-minimal-cloudimg-amd64.img`, 259,981,312 bytes, sha256 `406630c08b5e545fcc7209854b129d47e3af822db128c9f19336593b5a2d3fe0`; SHA256SUMS GPG-verified `Good signature` from UEC Image Automatic Signing Key `D2EB44626FDDC30B513D5BB71A5D6C4C7DB87C81` (key to be pinned under scripts/image/trust/)

## P1-A local glibc guest validation (Docker ubuntu:24.04, offline, zero cloud spend)

1. Official DEB installs on Ubuntu 24.04 (only extra runtime dep: libasound2t64)
2. Headless CLI = `node /opt/ZCode/resources/glm/zcode.cjs` (bundled agent CLI `0.17.0`, exit 0); `/usr/bin/zcode` is the Electron main and is NOT the headless surface (root/--no-sandbox guard)
3. Real headless DeepSeek run (anthropic-messages @ api.deepseek.com/anthropic, model deepseek-flash, key from env): `17*3` → `51`, sessionId `sess_03c2bf8d-b241-4c40-aa46-915b20da75ec`, in=17753/out=2
4. `--resume` same session: "What multiplication..." → `17*3=51` — session continuity proven
5. Builtin provider config needs a link at `<entry>/provider/zcode-builtin.json` (DEB ships it under `resources/config/provider/`); personal provider config effective at `$HOME/.zcode/v2/provider_config.json`

**No P1 incompatibility: the official DEB supports headless CLI on glibc — no source-build substitute needed.**

Next (this Builder, serial lanes): P1-A source (this write set) → P1-B gateway identity → P1-C CP runner → billing readback → only-missing #637 E3 legs. No main merge, no tag, no release.
