# V02 standard MCP / Worker / SSH E3 evidence preparation

Original native Task: [#664](https://github.com/kaicreator-mm/runx/issues/664). This source-only preparation stays entirely under `verify/v0.6.3/mcp/`, independently of V01 #659, M06, #815, Admin and CI workflow sources. All five native predecessors (#657, #658, #660, #662, #654) are CLOSED, and the starting version `2f105c2f` has Woodpecker #363 SUCCESS.

**These files perform no MCP calls, cloud acquisition, SSH, gateway operation or payment.** The checker only parses caller-provided local JSON, and a green result says `STRUCTURALLY_COMPLETE_NOT_E3_ATTESTED` — never live E3 PASS.

## Deterministic source gates

On Node >=24, from a clean exact-SHA checkout:

```sh
node --check verify/v0.6.3/mcp/check-mcp-evidence.mjs
node --check verify/v0.6.3/mcp/check-mcp-evidence.test.mjs
node --test verify/v0.6.3/mcp/check-mcp-evidence.test.mjs
node verify/v0.6.3/mcp/check-mcp-evidence.mjs /path/to/APPROVED-PLAN.json /path/to/REAL-RECEIPTS.json
```

The synthetic negative tests have no provider calls or credentials. They are not E3 evidence and must be clearly distinguished from live execution.

## Plan and evidence contract

The strict plan `runx/v0.6.3/v02-mcp-plan/v1` identifies the exact `version_sha`, `approval_ref` (GitHub Issue comment), tenant, provider, **account/profile reference, region and zone, private VPC, subnet/vSwitch and security group**, pinned `worker_image_revision`, durable `registered_image_id`, **private registry endpoint, instance type, billing mode and a bounded distinct `approved_egress` list**, loopback `mcp_endpoint` (HTTP on 127.0.0.1/localhost/[::1] with path `/mcp`), *independently trusted* Gateway and Worker SSH `SHA256:` Host Key fingerprints, three-letter `currency`, positive `max_cost_minor` and `max_duration_minutes`; `no_public_worker`, `no_public_ssh`, `production_scaler_disabled` must all be true.

**An `approval_ref` string alone does not grant authority.** Before any live work, read back the specific Owner-approved nonproduction cloud account/profile, zone/vSwitch/subnet/SG, image and private registry, billing, numeric currency cost ceiling, allowed egress, max duration and cleanup/retention; stop if missing. Never store credentials or API tokens in the plan/receipt/GitHub.

Evidence `runx/v0.6.3/v02-mcp-evidence/v1` binds its original plan file bytes using `plan_sha256`, the same exact version SHA and tenant. `transcript` is ten **ordered** real standard MCP request/response pairs, each `{at, request, response, proof}` with matching JSON-RPC 2.0 IDs, strictly increasing timestamps and bounded elapsed duration:

| Step | Actual JSON-RPC method | Expected result |
|---:|---|---|
| 1 | `initialize` | Standard MCP protocol version, serverInfo and capabilities |
| 2 | `tools/list` | Includes image_build_create/status, worker_create/status/list/release, worker_ssh_info |
| 3 | `tools/call image_build_create` | CP journal operation ID and claim |
| 4 | `tools/call image_build_status` | Same operation ID, `SUCCEEDED` state |
| 5 | `tools/call worker_create` | Tenant-bound Worker lease with pinned NodeImageRevision and `KNOWN` certainty |
| 6 | `tools/call worker_status` | Same lease, known outcome |
| 7 | `tools/call worker_ssh_info` | Trusted Gateway/Worker pins and known_hosts references, private target only |
| 8 | `tools/call worker_release` | Same lease, `KNOWN` release status |
| 9 | `tools/call worker_status` | Lease terminal `Released` |
| 10 | `tools/call worker_list` | No active copy of that released lease |

The `tools/call` `structuredContent` is extracted from the official SDK MCP tool result; explicit protocol errors or `isError` are forbidden. A lost response or `UNKNOWN` cannot be interpreted as a failed-to-execute request, nor can a release response establish physical cleanup.

Additional receipts require a **later real provider readback** confirming absence of Worker instance, temporary SSH grant, SG rule and EIP, with exact durable registered image still retained. `orphan_sweep` independently proves an actual expired orphan was released and subsequently observed absent; `secret_audit` attests no private keys/credentials in results or logs. Every proof has a `ref` and SHA256. The checker rejects evidence fields named `authorization`, `password`, `token`, `secret`, `ssh_private_key`, etc. Evidence must not include secrets.

Each receipt's `proof.ref` is only a **pointer** prefixed `ci:`, `local:` or `github:`. The script cannot authenticate the pointed-to artifact, discover actual costs, inspect provider state, or independently prove Host Key origin. A separate exact-SHA auditor must independently resolve and hash every receipt, compare against real provider/MCP/SSH/session records and verify no public exposure or leftovers. It is not acceptable to promote synthetic fixtures into `E3_PASS`.

## Remaining blockers

- Genuine Owner-bounded private cloud/SSH account, network, runtime, registry, costs and cleanup scope: **NOT PROVIDED**.
- Real `initialize → tools/list → tools/call` against a live, authenticated MCP service: **NOT_RUN**.
- Actual Worker/image lifecycle, private SSH and provider-verified zero leaked objects, durable-image retention and orphan cleanup: **NOT_RUN**.
- Physical E3 and independent exact-SHA evidence review: **NOT_RUN**.

This branch is for **Draft/source preparation only**. Before any version integration, require Node24 syntax/negative tests on the exact committed HEAD, a fresh independent review and no frozen write-set violation. Never merge main, release/tag, deploy production, enable production scaler or acquire cloud resources by implication.
