# R001 E3 — server-side / control-plane evidence and exact command profile

All commands executed read-only unless marked. Secrets were never printed;
the CP admin token and woodpecker admin JWT were used only inside transient
server-local shell variables and never echoed.

## Environment identities

- Source baseline: `main@a6e38788bc3dbbdce2534bb4bed0ca02bc9867b5`
- Research branch: `research/v0.3-network-hard-gate`
- Egress host / woodpecker server: `47.79.240.83` (intranet `172.17.0.62`), ap-southeast-1
- CP: systemd `ecf-serve` @ `127.0.0.1:8787`; scaler: `ecf-scale`; proxy: `ecf-proxy` — all active
- Egress service: gost `3.0.0-rc10` (go1.21.3), `ExecStart=/usr/local/bin/gost -L http://172.17.0.62:3128`
  — a plain HTTP forward proxy with **no ACL/auth/allowlist flags and no accounting**
- Server nftables: only the fail2ban sshd table (no egress enforcement ruleset); squid: absent

## Sanitized deployment config (`/etc/ecf/ecf.config.json`)

```json
{
  "deployment": "runx-prod",
  "network": { "publicIp": false },
  "woodpecker": {
    "serverUrl": "http://127.0.0.1:8000",
    "agentServerUrl": "172.17.0.62:9000",
    "env": {
      "WOODPECKER_AGENT_LABELS": "backend=local",
      "WOODPECKER_BACKEND": "local",
      "http_proxy": "http://172.17.0.62:3128",
      "https_proxy": "http://172.17.0.62:3128",
      "no_proxy": "172.16.0.0/12,localhost,127.0.0.1,100.100.100.200"
    }
  },
  "egressClass": null
}
```

Static, deployment-wide: one proxy for all workers, `egressClass` unset
(scaler bootstrap defaults to `registries`), metadata explicitly in `no_proxy`.

## Execution timeline (2026-09-29, UTC)

1. Pushed probe pipeline to `kaicreator-mm/ecf-smoke` branch `r001-e3-probe`
   (commit 9740215, then matrix version ff1fd9d).
2. Pipeline #4 (single task) was taken by the resident host agent `ext2`
   (agents.id=8, `custom_labels=NULL` → accepts every task) — invalid vantage, discarded
   as worker evidence (its log incidentally proves the shared proxy allows unrelated
   destinations: example.com/example.org → 200 from a platform job context).
3. Pipeline #5 (matrix ×5): 4 tasks on host agent, task step_id=1402 on the elastic
   worker (Alpine, agent `ecf-wp-4427b696`, lease `lease-6c8310b0-fc93-402d-8b5e-d8c48ef10ca7`,
   VM `i-t4n0faw77uvkkvlpjh92`, image `ecf-alpine-local-3g-v3`/`m-t4n8h0sutbxkv2upz05f`,
   ap-southeast-1d, worker ip 172.30.0.200). Worker step log: `R001-E3-worker-step-log.txt`.
4. Break-glass SSH re-test from the worker while still alive (port 35175, key
   `/etc/ecf/web-ssh-key` copied to a 0600 temp file server-side):

```text
$ ssh -p 35175 root@172.30.0.200   (from 47.79.240.83)
SSH_OK
nc -zv -w 4 172.17.0.62 3128  -> Operation timed out
nc -zv -w 4 172.17.0.62 9000  -> open
curl -x http://172.17.0.62:3128 https://registry.npmjs.org/  -> 000 Connection timed out
curl -x http://172.17.0.62:3128 https://example.com/         -> 000 Connection timed out
```

gRPC :9000 reachable, proxy :3128 filtered (timeout, not refused ⇒ security-group
drop, gost itself healthy — server-local probes through the same proxy return 200).
The exact SG rule could not be read without cloud credentials (none were touched).

## Byte/cost seam evidence

- `select count(*) from network_usage` (ecf.sqlite) = **0** — no network accounting
  rows exist at all; no node-agent runs on woodpecker-purpose workers.
- Worker probes: no enforcer process, no nft/iptables/tc even installed, no egress
  service on the worker. JobSpec `network.max_external_bytes/budget_action` fields
  are not compiled into any component on this path.

## Cleanup evidence

- `lease-6c8310b0…` Released 15:23:01Z (scaler idle path; agent record auto-deleted)
- `lease-d2f8fe54…` Released 15:23:02Z (scaler idle path)
- `lease-c668f799…` lingered Bound (scaler: "surplus 1 not force-released: only
  idle-expired leases are eligible"); released via the normal CP admin path
  `POST /v1/leases/:id/release` → `{"released":true}` (lease state Released =
  provider delete confirmed, see `packages/control-plane/src/leases.ts` release())
- Its woodpecker agent record (`ecf-wp-adb48605`, id 149) was not removed by that
  endpoint; deleted via the documented admin operation `DELETE /api/agents/149`
  (204). Pre-existing dead agent rows 126/131 (from releases before this research)
  were left untouched as foreign residue.
- Final state: leases Bound=0 (Lost 4 / Released 871 overall), no live elastic agents,
  no managed cloud instances remaining from this run.

## Read-only command shapes used (reproducibility)

```bash
# trigger: push .woodpecker/test.yaml (see R001-E3-probe-pipeline.yaml) to
# kaicreator-mm/ecf-smoke branch r001-e3-probe
ssh root@47.79.240.83 'systemctl is-active ecf-serve ecf-scale ecf-proxy'
ssh root@47.79.240.83 'systemctl cat ecf-proxy | grep ExecStart; gost -V; ss -lntp | grep 3128'
ssh root@47.79.240.83 'jq "{deployment, network, woodpecker: {env: .woodpecker.env}}" /etc/ecf/ecf.config.json'
ssh root@47.79.240.83 'nft list ruleset | head -20'
ssh root@47.79.240.83 'sqlite3 /var/lib/woodpecker/woodpecker.sqlite \
  "select line, cast(data as text) from log_entries where step_id=1402 and line>=36 order by line"'
ssh root@47.79.240.83 'sqlite3 /var/lib/ecf/ecf.sqlite \
  "select lease_id, state, resource_id, updated_at from leases order by created_at desc limit 3"'
ssh root@47.79.240.83 'sqlite3 /var/lib/ecf/ecf.sqlite "select node_image_json from leases where lease_id='"'"'<id>'"'"'"'
# cleanup (normal runx paths; tokens only in transient server-local variables):
ssh root@47.79.240.83 '. /etc/ecf/ecf.env; curl -X POST -H "Authorization: Bearer $ECF_ADMIN_TOKEN" \
  http://127.0.0.1:8787/v1/leases/<lease_id>/release'
```
