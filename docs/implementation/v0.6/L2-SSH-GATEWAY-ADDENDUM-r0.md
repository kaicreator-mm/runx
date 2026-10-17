# runx v0.6 · Gateway SSH L2 successor R0 (additive)

```ini
SOURCE_PRODUCT=docs/product/PRD-v0.6-SSH-GATEWAY-amendment-r0.md
SOURCE_PRODUCT_PR=#497 MERGED eb6e32e5136ff646de908f1de59efac471a99629
PROGRAM=#318
PRODUCT_AMENDMENT=#496
BASE_L2_BLOB=b614628c4c2f5bc336fab13283d439fe98bc5fdb
ORIGINAL_DAG_BLOB=f7b9b417b46a13d9f417351b4bcc7281f75ef9e1
STATUS=R0_CANDIDATE_NOT_FROZEN
```

## Decision and minimum topology

External OpenSSH client → **operator-provided public Cell Gateway sshd** → `direct-tcpip`/ProxyJump → **private** VM/Worker:sshd. Independently, HTTP(S) → approved public Cell Gateway front door → local Cell Ingress Guard → currently admitted private Worker service. No direct public Worker endpoint/EIP on normal delivery. Control Plane↔Node Agent command/control remains unchanged. Only the Gateway public reachability is an operator requirement; runx does not install frp/Cloudflare/ZeroTier or manage ISP reachability.

Reuse OS OpenSSH (server and client). No new SSH protocol stack, cloud public EIP allocation, job scheduler, process-runtime or dependency on Woodpecker.

## Security-authority and data flow

```text
User → existing authenticated CP CommandQueryPort (effective tenant pin)
       → requestSshGrant(instance logical id, client Gateway public key, optional client source policy)
       → CP derives live owned Instance/Environment, allocation/Lease/epoch, operator-pinned IP:sshd,
         instance ssh host public key, Gateway identity and expiry
       → durable bounded Grant CAS / audit / one-key-one-target uniqueness
       → generate standard ssh_config/known_hosts (NEVER a private key)
External ssh client → Gateway :SSH (operator-managed SSH daemon)
       → sshd AuthorizedKeysCommand (read-only, trusted CP grant check at auth)
       → restricted key options for exact fixed private IP:22, expiry and authenticated client
       → direct-tcpip only; target sshd verifies user's target-login key and HOST key
       → supervised SSH connection per grant; terminate on grant revoke / lease change
```

**Authority:** runx CP derives current tenant/instance ownership from its immutable deployment security-domain config and committed live execution/allocation records. It does not trust client-supplied `private_ip`, port, owner/Lease/epoch or unverified provider annotations. Instance target discovery and ssh host-key pin come from a trusted provider/Agent enrollment read, not an external SSH probe at first user connection. If absent, deny instead of host-key bypass.

**Grant fields** (typed and strict, never store private keys): `grant_id`, `effective_tenant`, `deployment_id`, `principal_ref`, `instance_id`, `owner_id`, `generation`, `lease_id`, `epoch`, `agent_incarnation_id`, `gateway_id`, `gateway_key_fingerprint`, `client_gateway_public_key_fingerprint`, `target_private_ip`, `target_ssh_port` (P0 fixed 22), `target_host_key_fingerprint`, `issued_at`, `expires_at`, `state = ACTIVE | REVOKED | EXPIRED`, `revision` and bounded audit. `grant_id` is stable for a single grant only, and **not** reused across replacement. A Gateway SSH key can refer to exactly one active target/grant on that Gateway; reject a request which would permit a key to reach multiple instances. Caller has no arbitrary port selector.

**Admission is separate from raw transport authentication.** `AuthorizedKeysCommand` is invoked on SSH authentication only. The gateway SSH listener returns **one specific authorized key** with `restrict,port-forwarding,permitopen="PRIVATE_IP:22",expiry-time="UTC..."`; `AllowTcpForwarding local`, disable shell/PTY/X11/agent forwarding and remote TCP forwarding, disable tunnel and dynamic SOCKS forwarding and require an unprivileged gateway account without interactive shell. Distinguish `ForceCommand` behavior from direct-tcpip — it does not act as a per-channel authorization callback. Gateway's host key and target instance host key remain independently pinned; `ProxyJump` is a TCP forwarding hop, not an instance SSH MITM.

**Fail closed at Gateway:** CP unavailable, grant expired/revoked, owner or allocation changed, Gateway identity/target fingerprint drift, or peer policy mismatch → **zero authorized key lines** and no socket open. No success cache beyond a version/currentness-safe bounded check. Every new SSH session must re-query current CP. Incoming arbitrary `-L` / `-D` / `-R` / `-W` to another target, shell, SCP to gateway, remote exec and X11 must fail. Allowed `-W TARGET:22` to the uniquely admitted instance remains functional.

**Established connection revocation:** OpenSSH does NOT re-execute `AuthorizedKeysCommand` when a `direct-tcpip` stream stays open. S3 MUST choose and prove a bounded trustworthy mechanism to identify a session under a grant (e.g. Linux process/cgroup supervised isolated sshd session, or an equivalent binding with OS-level proof), audit termination, and kill only that grant's established streams on revoke/expiry/Lease loss. Merely expiring keys, a user/account-wide `pkill`, or closing the CP Store is NOT proof. If no safe per-grant isolation can be proven, reject the P0 release claim rather than silently leave stale sessions active. Tests use two clients concurrently to prove no collateral disconnection.

**Shutdown/replace:** revoke SSH grants before release/reallocation of target. Existing break-glass EIP handler v0.3 #34 remains a separately authenticated emergency/operator-only exception while compatibility is decided; it is forbidden in normal user SSH path, disabled for new ordinary access. At provider acquire always use `LaunchNetwork.public_ip=false` for ordinary delivered instances (any exceptional bootstrap must have explicit separate operator authorization). Never allocate EIP merely because Gateway/CP is down.

## Interfaces (suggested narrow TS contracts)

```ts
interface SshGatewayAccessPort {
  requestGrant(input: { instance_id: string; client_public_key: string; source_policy_ref?: string },
               principal: VerifiedPrincipal): Promise<SshGrantOrRefusal>;
  currentGrant(grant_id: string, gateway_id: string): Promise<SshGrantOrRefusal>;
  revokeGrant(grant_id: string, principal: VerifiedPrincipal): Promise<RevocationReceipt>;
}
interface TrustedInstanceSshTargetResolver {
  currentTarget(instance_id: string): Promise<{
    instance_id: string; private_ip: string; port: 22; ssh_host_public_key: string;
    owner_id: string; generation: number; lease_id: string; epoch: number;
    agent_incarnation_id: string;
  } | null>;
}
interface GatewaySessionTerminator {
  revokeBoundSession(input: { grant_id: string; gateway_id: string; session_ref: string }):
    Promise<{ outcome: "TERMINATED" | "ALREADY_GONE" | "UNKNOWN" }>;
}
```

Reuse CP/Store tenant pin and CAS rather than opening separate auth server. CLI generation must use safe OpenSSH `HostKeyAlias`, `UserKnownHostsFile`, `StrictHostKeyChecking yes`, `ProxyJump`, no untrusted hostname override or `ProxyCommand` shells. Service Exposure's F01/F04 operator ingress provider remains a **separate** HTTP(S) concern #460.

## Tests / E3 qualification

S1 tests contract/admission: owner/epoch drift, changing private IP, wrong tenant, missing host key, key reuse across targets, no normal EIP fallback. S2 tests exact sshd restricted options and Gateway helper zero-output fail closed, generated configuration with real `ssh -J`/SFTP. S3 tests two concurrent clients, established session teardown on revoke/release/rollover, **no collateral** session kill, host-key replacement, Gateway/CP outages, no direct Worker public access.

Real E3 requires a **publicly reachable Gateway provided by operator** and independently reachable external SSH client plus two private targets (two OS processes may model different instances only for initial bounded mechanism test; final acceptance must prove the actual supported release deployment tuple). Record exact source SHA/tree, OS/OpenSSH version, target identifiers with secrets redacted, command/exit and both positive/negative observations. No need to deploy frp/Tunnel/ZeroTier as part of runx. CI is executor-neutral: focused Node24 tests per PR and one final real full regression on trusted Build Host; Woodpecker optional, Q07 owns final CI-channel waiver if required. Private Hidden, packaging and independent Release decision remain mandatory.

## Release/task boundary

This is an **additive successor** to the frozen v0.6 L2, not an edit of it. New S1→S2→S3 work packages are governed by companion `TASK-DAG-SSH-GATEWAY-ADDENDUM-r0.md`; old 22/23 frozen DAG count remains historical until addendum admitted. No additional Release Gate; #362 remains release authority. PR/source code acceptance never equals qualified SSH public E3 or overall v0.6 Release PASS.
