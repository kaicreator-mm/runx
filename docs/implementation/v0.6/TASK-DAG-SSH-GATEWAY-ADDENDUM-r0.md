# runx v0.6 · SSH Gateway Task DAG Addendum R0

```ini
PRODUCT=docs/product/PRD-v0.6-SSH-GATEWAY-amendment-r0.md
L2=docs/implementation/v0.6/L2-SSH-GATEWAY-ADDENDUM-r0.md
PROGRAM=#318
ADMISSION_SOURCE=#496
ORIGINAL_DAG_FROZEN_BLOB=f7b9b417b46a13d9f417351b4bcc7281f75ef9e1
STATUS=ADMITTED_SUCCESSOR_PR_500_MERGED
RELEASE_GATE=#362 (reuse, no new)
```

**Proposed successor DAG:** `S1 Contract/CP → S2 OpenSSH Gateway → S3 Active Revocation/Real E3 → Q07`. S1 and S2 may prepare strictly independent files in parallel after typed grant contract freezes, but S2 acceptance requires S1 API. #460 HTTP(S) and #496 SSH are separate lanes; #462 Woodpecker optional and not an S task predecessor. Old 22/23 = original frozen DAG terminal count, not total version readiness.

## S1 — Grant + currentness + no ordinary EIP

**Tests:** short grant; same Gateway client key cannot grant two targets; effective-tenant/actor/owner/lease/epoch/incarnation/current allocation; wrong/missing target host-key; CP down, retry idempotency, revoked/expired grant; no provider EIP calls in normal access.  
**Contract:** typed `SshAccessGrant` bound to one immutable target snapshot, short TTL, CAS and revocation events; use current CP authority.  
**Implementation:** contract under `packages/contracts/src`, focused CP module and existing Store adapter, existing authorized authenticated application gateway path and minimal CLI grant API. Reuse existing `LaunchNetwork.public_ip=false`, separately constrain legacy BreakGlass EIP to explicit operator-only path.  
**Failure:** no arbitrary target, new CP Store, actor-tenant override, unsafe replay or EIP fallback.  
**Reference:** #496 Product, SSH L2 §Authority, original runx v0.3 #34 Break-glass.

## S2 — Operator OpenSSH gateway adapter and client config

**Tests:** exact keyline with `restrict,port-forwarding,permitopen=...`, single-target and expiry, zero output when CP unavailable; CLI `ssh -J` generation pins BOTH host-key identities; Gateway no shell/PTY/-D/-R/unapproved -L; one allowed direct-tcpip to private target.  
**Contract:** admission-only `AuthorizedKeysCommand` runner uses per-grant key binding to CP; no private key on Gateway; verified, operator-provided SSHD; no raw SSH protocol parsing.  
**Implementation:** bounded TS helper in CLI/Host commands, protected OpenSSH config example and validated `ssh_config` export; no autossh/frp/cloud provisioning.  
**Failure:** deny if Gateway disabled, unknown target host key, stale grant or inconsistent sshd config; no public Worker bind.  
**Reference:** SSH L2 §Interfaces/Admission; standard OpenSSH.

## S3 — Session revocation and real public Gateway E3

**Tests:** grant revoked/release/epoch rollover terminates only bound active session within declared bounded deadline; second healthy connection unaffected; unauthorized client and arbitrary VPC forward denied; private Worker never public; CP/Gateway outages fail closed; SSH Host Key rollover prompts fresh validation; `ssh` and `scp` or `sftp` through Gateway work from distinct external client.  
**Contract:** session ID cryptographically or OS/process-bound to grant identity, bounded termination outcome `TERMINATED | ALREADY_GONE | UNKNOWN`; UNKNOWN means no falsely qualified revocation.  
**Implementation:** bounded verified OpenSSH session supervisor, targeted OS/process isolation only when required; use operator-provided public Gateway and existing Node24 build host.  
**Failure:** no owner-wide `pkill`, stale sessions, guessed PID, fabricated public reachability, permissive fallback or broadened tunnel platform.  
**Reference:** SSH L2 §Established connection revocation, Product #496 and Q07 #362.

## Admission / execution order

1. Approve focused additive L2 and DAG (do NOT refreeze entire v0.6), then move S1/S2/S3 Issue state from `PLANNED_NOT_ADMITTED` to `READY`.
2. Each scoped builder PR must include tests/negative oracle and exact SHA. Use existing reviewed baseline; merge one concern at a time on PASS (no full CI per PR).
3. Complete #460 F01/F04 HTTP(S) in parallel; final E3 independently qualifies SSH and HTTP(S).
4. Run **one exact final-source** full Node24/pnpm Build Host regression, current private Hidden validation, packaging/rollback and Q07 independent release qualification. Woodpecker optional; if its status remains failed, explicitly record CI-channel disposition/waiver, never fake green.

DAG-count policy: originally frozen 22/23; after *admitted* S1–S3 denominator = **26 tasks** (23 original + 3), all three initially pending; do not claim 25/26 unless Q07 closes and three complete. #496 Product issue and #460/#462 supplementary release issues are not extra DAG task nodes.

## R1 — Closure-focused execution clarification (2026-10-18)

This section refines **acceptance ownership**, not Product scope or original frozen files. Authorized by the user's explicit decision to avoid redundant review and over-verification. Reuse real, exact-HEAD targeted tests. **No new Task nodes, releases, owners, blanket waivers, or hidden status resets.**

| DAG node | Close immediately when the following is proven | Explicitly NOT a prerequisite for this node |
|---|---|---|
| **S1 #501** | Grant `requestGrant/issue`, `currentGrant`, `revoke`, immutable tenant/principal/instance/public-key/owner/Lease/epoch/HostKey binding, durable unique ACTIVE key & CAS, negative checks, provider/Agent trusted target with private `IP:22`, no normal EIP fallback. All scoped source PRs **merged with real Node24 PASS and exact SHA**. | Public SSH listener or public client E3 (owned by S3); final version-wide Hidden/full suite (Q07) |
| **S2 #502** | Bounded OpenSSH Gateway `AuthorizedKeysCommand`, protected local IPC, strict one-target `permitopen`/TTL/fail-closed, explicit restricted sshd/systemd profile and pinned `ProxyJump`/known_hosts generator; targeted tests + typecheck **real PASS** and code merged. Explicit operator installation assumptions recorded. | Running a public Linux Gateway, two real public SSH clients, live-channel revocation (S3); whole-version regression (Q07) |
| **S3 #503** | Actual kernel/systemd session attestation, crash/restart cleanup, current Grant→connected unit binding, bounded per-Grant live-channel cutoff without killing the second authorized connection, and **real independent public SSH/scp E3** including revocation/CP outage. Must observe OS and remote client effects on physical environment. | New generic SSH protocol, public tunnel provider installations |
| **Q07 #362** | One **final exact-SHA** full real Build Host regression, current Hidden Validation, all critical journeys including CJ6 real independent public HTTPS E3 and SSH S3 physical E3, packaging/rollback, explicit CI-channel disposition/waiver if Woodpecker unavailable, and release qualification. | A successful Woodpecker job as such; repeated full regression for every small PR |

**Do not double-block S1/S2 on S3 public E3.** Their acceptance remains *source/module qualification*, not a declaration that the SSH Gateway is operational or publicly qualified. S3 and Q07 cannot close on mocked socket/unit proofs. The physical operator's public Gateway, OpenSSH/systemd and private Worker are real environment prerequisites, not new runx product components.

**Fast finalization sequence**:
1. Merge #523/#524 on existing exact-head real targeted evidence; avoid repeating work.
2. For #525, check if its alternative native SO_PEERCRED helper adds a genuinely required property beyond #523's already-real kernel/cgroup/systemd adapter. If duplicate, close its PR as superseded, do **not** introduce a second mandatory runtime.
3. Validate #526 once; merge on PASS; perform **one S1/S2 gap checklist** against current merged files and close them independently if accepted. If a missing executable path is concrete, produce one sharply scoped fix instead of expanding the Task DAG.
4. Implement remaining S3 privileged OS wiring and perform **one actual end-to-end Linux SSH Gateway E3**; run CJ6 independent HTTPS E3 in parallel, with no synthetic PASS.
5. Run Q07's one full regression/Hidden/packaging at final source SHA; Woodpecker channel is optional, actual test evidence is not.

Progress reporting: count **terminal DAG Issues** (original frozen 23 + successor S1–S3 = 26). Also report separate source/physical evidence state so a long S3/Q07 duration is not mistaken for zero engineering progress. Keep release posture HOLD while E3/final gates remain open.
