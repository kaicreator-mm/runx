# runx v0.6.1 — restricted source-only operator launcher

**Candidate, not qualified / not the default ecf CLI.** Issue [#601](https://github.com/kaicreator-mm/runx/issues/601); the only supported delivery proposal is a controlled **nonroot Linux**, localhost-only Store/SQLite/Admin/CP source-only profile, pending independent review and actual negative tests. This is not a full Service/SSH, cloud provider, ingress, root/Docker/CRIU/browser qualification.

The source-only Git archive's existing allowlist contains `packages/`, so it can carry `packages/cli/restricted-source-only.mjs` without an external, unpublished wrapper. **Do not treat the wrapper as qualified before its exact source SHA, checkout hash, runtime tests and source archive delivery are re-pinned.**

## Fixed operator profile

Use a dedicated operator OS user with protected home, installed and trusted Node v24.21+ and the immutable source archive with frozen pnpm dependencies. With that user's own effective UID, provision:

```sh
# Run as the nonroot intended release operator, never sudo.
install -d -m 700 "$HOME/.config/runx-v061-limited"
# Use your protected secret provisioning mechanism: the three files below
# must be regular files owned by the operator with mode 0600; no symlinks.
# Avoid writing actual secret values to shell history, Git or validation logs.
# Profile's "tenant" file: ASCII name, no terminal newline, e.g. a valid
# deployment owner-specified tenant. No slash/dot-dot/control characters.
# "cp-token": unique >=32 characters, no newline.
# "admin-bootstrap-password": independent >=32 characters, no newline.
```

Required exact files under `~/.config/runx-v061-limited/`: `tenant`, `cp-token`, `admin-bootstrap-password`. All must be owned by the current nonroot UID, 0600 with no newline; the parent directory must be 0700. The launcher reads **no** caller-selected profile filename and accepts **no** argv passthrough.

Launch **only** using the controlled operator's process supervisor (for example an owner-reviewed systemd `User=` unit) with `ExecStart=<absolute node path> <absolute source-archive>/packages/cli/restricted-source-only.mjs`. Pin unit contents, script SHA256, source Git/tree and operator home at release qualification. Restrict writable unit/launcher paths; do not permit user-controlled `EnvironmentFile`, `ExecStartPre`, `WorkingDirectory`, sudo switches or other processes with the same deployment UID to rewrite the trusted home/profile. A malicious privileged operator remains outside this bounded threat model. Confirm the real process argv/env/cwd with a sanitized, secret-free audit.

Launcher behavior:
- Rejects root/non-Linux, extra flags, missing/insecure/symlink secret files, weak/newline credentials, malformed tenant and protected directory permission drift **before listening**.
- Generates two atomically replaced 0600 fixed configs under the protected profile: the real CP owns `state/ecf.sqlite` at loopback :8787; the standalone Admin's otherwise-inert provider-composition CP gets a distinct `state/admin-inert-cp.sqlite`, never contending for the real CP single-active lock. The Admin UI owns `state/admin.sqlite` at :8788 and calls the real CP using the pinned loopback URL. Both configs retain isolated SQLite and local FS; all 4 v06 conditional capabilities disabled, no providers, no SSH public key, no external exposure, no `--dev`.
- Spawns **two** fixed CLI entrypoints with `shell:false`, only six allowlisted child environment keys (including strong CP token and Admin bootstrap secret); inherited cloud, `ECF_LISTEN_HOST`, `NODE_OPTIONS`, proxy and provider overrides never reach children.
- Stops the other child if one exits and signals both isolated process groups on shutdown. A 10-second hard deadline kills child groups if graceful drain fails. Check sockets/PIDs and all three SQLite single-active fences before any operator restart. Does not modify product source files.
- Unsupported legacy direct `ecf serve --host 0.0.0.0`, `admin --dev`, public Exposure, Service/SSH active E3, cloud provider, remote registry, Docker/nft/CRIU/browser modes **still exist in the full source tree**; this launcher qualifies only a non-public startup tuple. Source-level global denial is **not claimed**.

## Minimal verification before eligible version/main merge

Run in an **isolated nonroot Ubuntu Node24.21/pnpm10.15.1** build environment, no real cloud keys/production data. The Node built-in tests deliberately use a `.node-tests.mjs` suffix to prevent Vitest treating them as a test suite:

```sh
node --test packages/cli/restricted-source-only.node-tests.mjs
node --check packages/cli/restricted-source-only.mjs
```

Then repeat ONLY the [#559 R1 focused release gates](https://github.com/kaicreator-mm/runx/issues/559#issuecomment-6366896089) on the **new PR SHA**: exact source+file SHA/ownership, frozen install/typecheck scope, protected profile positive start, direct authenticated and unauthenticated CP mutating route (401), fixed listener audit, fake external arg/env/provider/secret injection, missing-secret refusal/no listener, process group cleanup, no writes outside protected `state/`. Verify source archive allowlist and exact digest updated for this new file; evaluate whether the new product Git SHA requires restricted hidden-pack repin; do not reuse old hidden exact SHA as a new direct execution claim.

**STOP and BLOCK** if a trusted config path or process entrypoint can be changed by the untrusted side, if bootstrap auth is absent or overridden, if provider/SSH/Exposure is reachable, or if old Node child survives supervision. Repair under #601 and repeat affected tests only. Independent exact-HEAD source/security Reviewer + separate release-scope R2 on PR #600 required. `main`, Tag, Release remain HOLD until signed final qualification.
