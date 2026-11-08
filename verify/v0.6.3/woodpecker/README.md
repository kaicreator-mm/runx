# V01 Woodpecker private-clone E3 evidence — offline preparation

Native Task: [runx #659](https://github.com/kaicreator-mm/runx/issues/659). This entire source-preparation write set is restricted to `verify/v0.6.3/woodpecker/`, independent of #815 Linux regression repairs. Seven native predecessors are CLOSED, but **live E3 and Task acceptance remain blocked** by an exact, bounded non-production provider/network/image/cost authorization and a newly qualified version baseline.

**No cloud operations occur in this directory.** The checker reads local JSON files and uses only Node built-ins. It neither creates machines nor queries a provider, private registry or Woodpecker. An accepted envelope means **STRUCTURALLY_COMPLETE_NOT_E3_ATTESTED** and NEVER means an executed cloud E3 PASS.

## Local deterministic checks

On Node >=24, run after fetching the final exact branch SHA:

```sh
node --check verify/v0.6.3/woodpecker/check-evidence.mjs
node --check verify/v0.6.3/woodpecker/check-evidence.test.mjs
node --test verify/v0.6.3/woodpecker/check-evidence.test.mjs
node verify/v0.6.3/woodpecker/check-evidence.mjs /absolute/path/approved-plan.json /absolute/path/actual-receipts.json
```

The plan JSON requires **all** of the following named keys with no unknown fields:

- `schema: "runx/v0.6.3/v01-plan/v1"`, `version_sha` (exact 40-character lowercase Git SHA), `provider`, `account_ref`, `region`, `zone`, `vpc_id`, `private_subnet_id`, `security_group_id`, `worker_image_revision`, `private_registry_endpoint`, `instance_type`, `billing_mode`, `currency` (ISO-style 3 uppercase letters), `cost_ceiling_minor` (positive integer in currency minor units), `max_duration_minutes` (positive integer), `approved_egress` (nonempty distinct endpoint array), and `approval_ref` (specific GitHub Issue/approval-comment link).
- `worker_public_ip: false`, `inbound_ssh: false`, `auto_enable_production_scaler: false`.

**An approval_ref string is not itself authorization.** A future execution controller must independently read back that the linked GitHub authorization covers the exact provider/account/region/private network, pinned image, billing model, numeric limit, allowed egress, time window, pipeline and cleanup/retention disposition. Never add credentials, access keys, tokens or secrets to plan/evidence.

Evidence JSON requires exactly: `schema: "runx/v0.6.3/v01-evidence/v1"`, `version_sha`, `plan_sha256` (SHA-256 of the original plan file bytes), `source_repo: "kaicreator-mm/runx"`, `production_scaler_auto_enabled: false`, `protected_image_retained: true`, `cycles` (exactly two), `false_ready_guard`, `total_cost_minor`, `currency`.

Each `cycles[i]` contains a distinct `run_id`, `instance_id`, `agent_id`; the exact `cloned_sha` and `image_revision`; `private_network: true`, `public_ip: false`, `inbound_ssh: false`; `cost_minor`; and **nine ordered events**. Events have exactly `{kind, at, proof:{ref, sha256}}`. Refs begin with `github:`, `ci:` or `local:`; hashes are lowercase SHA-256. Dates are increasing and the cycle stays within the approved duration.

| Required order | Exact event |
|---:|---|
| 1 | `pending_observed` |
| 2 | `elastic_created` |
| 3 | `agent_matched` |
| 4 | `private_sha_clone_verified` |
| 5 | `private_registry_verified` |
| 6 | `idle_release_requested` |
| 7 | `agent_absence_observed` |
| 8 | `provider_absence_observed` |
| 9 | `cost_attributed` |

**A successful release request is not provider deletion evidence.** The later `provider_absence_observed` stage requires a real provider readback, and `agent_absence_observed` requires true Woodpecker agent reconciliation. The checker cannot establish the authenticity of references/hash strings or real billing; a separate independently executed exact-SHA E3 review must verify them.

`false_ready_guard` has `injected:true`, `proxy_failure_observed:true`, `ready_rejected:true`, `worker_created:false`, and `proof:{ref,sha256}`. The negative test must demonstrate the deliberately failed proxy/health path cannot produce false READY without enabling production scaling. Two independent cycle costs must sum to `total_cost_minor`, be in the plan currency and not exceed the approved maximum. The original durable image must remain preserved.

## Execution gates / limitations

`check-evidence.test.mjs` contains **synthetic offline negative fixtures** only. They do not prove live private clone, provider cleanup, actual cost, or a successful E3. To qualify #659, the one continuous authorized execution work unit must run two **real** pending → elastic create → private exact-SHA clone → registry access → idle release cycles, provider/agent absence confirmation, false-ready injection, billing readback and independent review; record immutable evidence hashes in GitHub. No user input beyond an exact resource/cost scope is needed for ordinary deterministic source preparation, but no physical cloud authorization is implied.

Qualification status: exact pushed HEAD passed Node>=24 syntax and the full committed negative suite (v24.21.0 and v26.13.0, 23/23) under local Claim `runx-v063-v01-source-qualify-r2`, and the integration base is `version/v0.6.3@2f105c2f` with Woodpecker #363 SUCCESS. This source is integrated into `version/v0.6.3` as OFFLINE EVIDENCE TOOLING ONLY. Do not close #659, mark E3 PASS, merge main, release/tag, deploy production or perform paid provider calls based on this checker.
