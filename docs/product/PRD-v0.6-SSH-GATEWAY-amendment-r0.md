# runx v0.6 — Gateway SSH Access · Product Amendment R0

```ini
SOURCE_PROGRAM=kaicreator-mm/runx#318
SOURCE_CHANGE_REQUEST=kaicreator-mm/runx#496
PREDECESSOR_PRODUCT_BLOB=c389060c964b038c63281e7621a1badefbefe9b9
PREDECESSOR_L2_BLOB=b614628c4c2f5bc336fab13283d439fe98bc5fdb
FROZEN_TASK_DAG_BLOB=f7b9b417b46a13d9f417351b4bcc7281f75ef9e1
AMENDMENT_STATUS=R0_PRODUCT_CANDIDATE_NOT_FROZEN
CURRENT_FROZEN_Q_DAG=22/23_TERMINAL_ONLY
CURRENT_RELEASE_GATE=Q07_#362_HOLD
```

## 1. User need and boundary

Users receiving managed runx compute instances need standard SSH, SCP/SFTP and IDE Remote SSH access without paying for or exposing a public IP on each instance. The **Cell Gateway is publicly reachable** (an IP or an equivalent Internet-reachable ingress furnished by the operator), while delivered instances/Workers remain **private IP only**. There are TWO separate externally reachable services:

1. **Gateway SSH Access** → bounded OpenSSH direct-tcpip forwarding → **private instance sshd:22**.
2. **Gateway HTTP(S) Service Exposure** → v0.6 CJ6 Ingress Guard → **private Worker Service**.

SSH and HTTP(S) do **not** share admission protocols or listener. Control Plane↔Node Agent is the existing Control Plane transport, never repurposed into SSH or an alternate Scheduler.

The operator, not runx, supplies/maintains public Gateway reachability. Without it, report `PUBLIC_GATEWAY_UNAVAILABLE`; don't provision frp, Cloudflare Tunnel or ZeroTier. A ZeroTier overlay may be an operator-supplied private segment but does not by itself provide Internet reachability.

## 1A. Shared external-access boundary: public Cell Gateway, private delivered instances

**User-approved deployment baseline (inbound access, NOT Worker outbound egress):** One or more operator-designated Cell Gateway host(s) provide **Internet-reachable** SSH and HTTP(S) entry for a Cell. An ordinary delivered Worker / VM has ONLY an admitted private address, with **no instance-level public IP, EIP, public SSH port, or direct published Service port**. Gateway may have a real public IP or an operator-supplied functionally equivalent reachable front door. A `127.0.0.1` Ingress Guard on the **same Gateway host** is permitted behind that host's approved public HTTP(S) listener; the Guard itself must not bind a public interface. External edge in a distinct operator-managed host is allowed only when its authenticated private hop to the approved Cell Guard is positively verified; no direct routing to Worker.

```text
Internet SSH client -- public IP/approved entry --> Gateway restricted sshd
                                      -- authorized direct-tcpip --> private instance:sshd
Internet HTTP(S) client -- public IP/approved entry --> Gateway HTTP(S) listener
                                      --> loopback Cell Ingress Guard --> private Worker:Service
Control Plane authority <--> Node Agent (existing authenticated control channel)
```

| Boundary | runx responsibility | Operator/user responsibility |
|---|---|---|
| Internet reachability | Validate bound public endpoint identity, actual reachable listener/route, applicable auth/transport health before claiming qualified Service or SSH access; report typed unavailable | Provide Gateway public IP or equivalent public entry; DNS, edge routing, certificates when HTTPS is claimed; firewall/security group and any optional frp/Cloudflare/ZeroTier infrastructure |
| SSH listener | Ship auditable OpenSSH admission integration/config, one-target grant, CP currentness, session supervision/revocation, and standard client config; do not implement SSH protocol | Install and operate approved OpenSSH daemon on Gateway, keep its host keys and network policy, allow designated TCP port |
| HTTP(S) listener | Ship integrated Gateway→Ingress Guard route authority and currentness, stable Exposure identity across Worker replacement, truthful external reachability/health result | Supply necessary external listener/TLS termination/cert and any reverse-proxy/tunnel arrangement; **do not** directly proxy to Worker or bypass Guard |
| Delivered instance | Keep public IP allocation OFF for ordinary user access; pin current private IP and SSH host key; no direct public SSH/Service port | Allow only controlled Gateway/Agent private traffic and approved internal routes |
| Control APIs and internal services | Preserve existing authenticated Control Plane/Agent authority; never treat Gateway SSH as CP control channel | Do not expose SQLite, CP management-only listeners, Agent control, NFS/BuildKit/registry/private backend ports as new public endpoints |

**Public listener scope.** Dedicated hardened SSH Gateway listener (e.g. operator-approved TCP/22 or /2222) and explicitly admitted HTTP(S) Exposure listener (normally TCP/443) are independent. HTTP API/Admin/MCP management listeners must not be made Internet-public merely by opening a Service Exposure; any intentional external management access requires their pre-existing independent authentication and exposure policy. Gateway SSH account has **no shell** and allows **only** one authorized direct-tcpip target per admitted grant; HTTP Guard never interprets SSH data, and SSH admission never bypasses the Guard's HTTP policy.

**Security and health contract.** For Internet-facing authenticated HTTP(S) with user credentials, deploy HTTPS with a valid hostname/trust chain at the operator edge; plain HTTP is not an acceptable credential-bearing public-production posture. The frozen Product's HTTP(S) grammar still permits an explicitly scoped, non-credentialed HTTP-only development/test profile; never silently upgrade it to qualified production HTTPS. SSH transport has its own cryptographic security and host-key checks, not a TLS requirement. Runx must distinguish an externally verified endpoint from a local bound socket or a tunnel process being alive. Failure to reach the user-provided public endpoint returns `PUBLIC_GATEWAY_UNAVAILABLE` / `EXPOSURE_UNAVAILABLE` for that access method; it cannot trigger automatic EIP allocation, a new tunnel installer or a fake `HEALTHY` receipt.

**Identity across replacement.** A Service keeps the same logical `Exposure ID` and its operator-approved advertised endpoint identity while a private Worker A→B backend changes; provider physical route, instance private IP and SSH host key MAY change. A newly delivered/replaced SSH instance requires current owner/Lease/epoch admission and fresh host-key validation; an old SSH grant does **not** silently follow a replaced VM to a new physical target. Gateway and external edge must never grant a stale Worker authority merely because the public socket remains open.

**Independent qualification.** Product CI uses simulated provider seams for repeatable authorization/route tests; one bounded final E3 must use an actual externally reachable public Gateway and a separate external client to observe SSH authorization and HTTP(S) 200/403/503, A→B switching, stale/foreign access denial, owner/CP outage, streaming revocation and no Worker public endpoint. Runx qualifies **its** end-to-end behavior under the **operator-provided** network: it does not certify frp/Cloudflare/ZeroTier infrastructure or require building those platforms. If public Gateway environment is unavailable, report `BLOCKED_PUBLIC_GATEWAY_ENV` with exact missing prerequisite and do not claim external E3 PASS or ship a claimed P0 journey without proper qualification.

**Change-control boundary.** This shared contract interprets the user's Gateway deployment requirement and the frozen HTTP(S) CJ6; it does NOT silently modify frozen Product/L2, create a general public TCP Exposure product, or merge SSH protocol into CJ6. New Gateway SSH delivery requires focused Product/L2/DAG admission under #496. Current CJ6 source gaps remain handled in #460, and existing release qualification stays in #362.

## 2. In-scope P0 product outcomes

**P0-SSH-01 — Private delivery.** New normally delivered instances keep `public_ip=false`; SSH provisioning must not silently invoke provider EIP allocation. An operator-restricted legacy Break-glass action with temporary EIP is a **separate compatibility exception** with auditable warning, not an ordinary user route. No downgrade to Worker-public inbound when Gateway is unhealthy.

**P0-SSH-02 — Native SSH clients.** On a publicly reachable Gateway, an authorized user can connect from Windows Terminal/Linux/OpenSSH/VS Code Remote SSH using a generated `ssh_config` stanza and `ProxyJump`. The user's final SSH handshake, target login and host-key check terminate at the instance, not the Gateway. Gateway must not possess or mint the user's *target-instance private key*. SCP/SFTP work via the same forwarding channel if enabled by the target instance.

**P0-SSH-03 — Currentness-bound admission.** A runx-issued short-lived grant is scoped to one verified user/deployment/tenant/instance, exact current instance owner/allocation/Lease/epoch/incarnation and **literal operator-resolved private target IP:sshd port**, user-bound Gateway authentication key and expiry. No arbitrary client target IP, CIDR or port; no cross-instance reuse, wildcard destination, Gateway shell, unapproved TCP forwarding, agent forwarding, remote forwarding, X11 or PTY. Use separate restricted OpenSSH sshd identity/listener/config. The Gateway cannot be an unrestricted VPC bastion.

**P0-SSH-04 — Revocation and host identity.** Wrong/expired/foreign/stale grant or CP-unavailable denial occurs before the Gateway attempts a new instance connection. Revocation, release and owner/epoch replacement invalidate new grants; existing authorized SSH connections must be terminated within the expressly documented bounded revocation deadline if claimed. `AuthorizedKeysCommand` authorizes at authentication, **not per forwarded connection**. A mechanism with real connection/session inventory and observable termination is required for live-channel revocation; do not treat key expiration alone as proof. On Worker replacement, use a fresh access grant and verify the new SSH host-key identity (no `StrictHostKeyChecking no`).

**P0-SSH-05 — Fail closed and isolate.** Gateway unreachable or CP currentness uncertain means SSH Access UNAVAILABLE, never allocate a Worker EIP automatically. Other runx Job/Environment and HTTP(S) CJ6 behavior continues independently when SSH Gateway is disabled. Gateway SSH activity never grants Job/Environment lifecycle authority.

## 3. Chosen mechanism (not a new SSH server)

**Transport:** existing OpenSSH `sshd` as a hardened Gateway listener, and each Worker/instance's `sshd`. **Routing:** standard `ProxyJump`/OpenSSH direct-tcpip; no custom protocol parser. **Policy:** runx Control Plane short-lived SSH Access Grant and Gateway `AuthorizedKeysCommand` restricted output.

A narrowly bounded grant-scoped public key is associated with **one target**; the private key remains on the client. The Gateway's authorized-key entry may use `restrict,port-forwarding,permitopen="IP:22",expiry-time="YYYYMMDDHHMMSS"`, plus applicable client/IP restrictions. The issued grant must be unambiguous even when the same person owns several instances; **do not output multiple broad target permits for a shared key**. The L2 amendment must choose a correct per-grant identity binding (for example, unique locally generated Gateway-side client key per grant) and specify what is checked at login vs channel open.

Gateway `sshd` operates under a dedicated unprivileged account, no regular shell, no unrestricted Agent/X11/remote forwarding, no arbitrary `permitopen`, rate/session limits and minimal audit. `AuthorizedKeysCommand` runs as its own read-only least-privileged identity; the executable is protected as required by sshd, produces no authorized key if the authoritative Store/CP identity is unavailable or fails. **Do not set `DisableForwarding yes` for this listener**, because that would disable necessary direct-tcpip ProxyJump.

Runx remains the authority for the mapping logical instance → current owner → private network target. It never uses a user-supplied private IP as a connection authorization proof.

## 4. Explicit non-goals

- No custom SSH implementation, SSH multiplexed web-terminal UI or separate fortress/bastion management platform.
- No generic NAT/tunnel controller, domain provisioning, Gateway certificate/DNS ownership service, frp/Cloudflare/ZeroTier installer.
- No user-scoped Docker socket, raw Gateway shell or cross-VPC arbitrary port forwarding.
- No migration of Node Agent control, Environment scheduler, Job lifetime, or v0.3 Break-glass emergency code into the normal SSH Gateway.
- No universal no-network-disconnect promise. Gateway fault and network loss truthfully abort sessions; re-establishment always revalidates currentness.

## 5. Tests and acceptance

| Case | Required observed result |
|---|---|
| Delivery baseline | New normal instance acquired with private IP and **no per-instance public IP/EIP** |
| Normal SSH | External standard `ssh -J` client reaches authorized instance by Gateway; only target sshd verifies login+host key |
| Client tooling | Generated ssh_config functions with OpenSSH and at least one SCP/SFTP or IDE connection journey |
| Cross-instance / arbitrary TCP | Gateway authenticated key cannot be reused to reach a different private instance/IP:port or any arbitrary private network target |
| No Gateway shell | Shell/exec/PTY, agent/X11, remote-forward, unrelated local-forward are denied |
| Change of owner | Old grant + already-connected channel are rejected/terminated within documented deadline; new owner requires a new grant and host-key validation |
| Identity and health | Expired, foreign, wrong epoch/Lease, wrong target host key, unavailable CP/Gateway fail closed |
| Deployment dependency | Missing public Gateway gives `PUBLIC_GATEWAY_UNAVAILABLE`; no tunnel provisioning, EIP fallback or fictional PASS |
| Public entry policy | Only Gateway's explicitly admitted SSH/HTTP(S) listeners are public; no CP/Agent/Worker/NFS/BuildKit private control interface exposed |
| External HTTP(S) CJ6 boundary | Public client hits declared Gateway endpoint, Guard enforces current owner on every admitted request; 200/403/503 and A→B while same logical Exposure endpoint stays stable |
| Operator-supplied network | Reachability/certificate/proxy provided externally; runx validates actual endpoint but does not install or certify tunnel software |
| HTTPS scope | Public credential-bearing HTTPS validates cert/hostname and trust; any HTTP-only test profile is explicitly NOT public-production qualified |
| Isolation | Disabling SSH Gateway leaves HTTP(S) CJ6 and current Environment/Agent/Job execution unaffected |

Tests → Contract → Implementation → Failure Handling → Reference:
- **Tests:** scenario matrix above, one bounded real Linux Gateway with two private targets, grant/session expiry and security negatives.
- **Contract:** `SSHAccessGrant`, exact target identity, approved Gateway sshd mode, one-target key and revocation proofs; no new scheduler/tenancy authority.
- **Implementation:** standard OpenSSH + bounded CP/CLI/host-helper TypeScript scripts, no protocol rewrite.
- **Failure handling:** DENIED / STALE_OWNER / PUBLIC_GATEWAY_UNAVAILABLE / GATEWAY_UNAVAILABLE / ACCESS_REVOKED with zero EIP fallback.
- **Reference:** #496 and #318; old v0.3 Break-glass #34; current `packages/contracts/src/provider.ts` default `public_ip=false`; frozen Product §8/CJ6 covers **HTTP(S)** only.

## 6. Change and release order

This is a **new Product scope amendment candidate**, NOT a silently completed old Q task. Proceed only after one focused Product review of this R0, then L2 SSH access addendum (lease binding, exact sshd policy, session supervision and host-key design), then a minimal successor Task DAG with exactly three independent concerns:

- **S1:** CP/contract Grant + current owner/Lease/epoch/target proof + ordinary-flow EIP denial.
- **S2:** OpenSSH Gateway admission helper + generated ProxyJump config + isolated daemon constraints.
- **S3:** Revoke/kill session, negative SSH tests and actual public Gateway→private instance E3; final supported-scope notes.

These are *newly admitted tasks*, not retroactive changes to the frozen 23 Issue count. Reuse the existing #362 Q07 release gate and #462 CI (do not create another release gate). Previous private Hidden `704b0be5` is source-bound and must be re-pinned **once** to the eventual new release candidate. Keep Product/L2/Task DAG frozen blobs intact; no tag until release qualified.
