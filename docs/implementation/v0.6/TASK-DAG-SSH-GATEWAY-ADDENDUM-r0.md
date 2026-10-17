# runx v0.6 · SSH Gateway Task DAG Addendum R0

```ini
PRODUCT=docs/product/PRD-v0.6-SSH-GATEWAY-amendment-r0.md
L2=docs/implementation/v0.6/L2-SSH-GATEWAY-ADDENDUM-r0.md
PROGRAM=#318
ADMISSION_SOURCE=#496
ORIGINAL_DAG_FROZEN_BLOB=f7b9b417b46a13d9f417351b4bcc7281f75ef9e1
STATUS=DRAFT_PENDING_L2_AND_DAG_REVIEW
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
