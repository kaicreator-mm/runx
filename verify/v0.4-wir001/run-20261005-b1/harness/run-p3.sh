#!/usr/bin/env bash
# WIR001-P3 (job-lane leg) — assembled CP + REAL gated agent on the WSL tuple.
# Run as: wsl -d Ubuntu -u root bash /mnt/c/<repo>/verify/v0.4-wir001/run-20261005-b1/harness/run-p3.sh
set -u
RUNX="${WIR001_WSL_RUNX:-$HOME/runx}"
cd "$RUNX"
export PATH="/home/cc/.local/opt/node/bin:/home/cc/.local/opt/node-24.21.0/bin:$PATH"
echo "host: $(uname -a)"
echo "node: $(node --version)"
if docker image inspect busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e >/dev/null 2>&1; then
  echo "holder image OK (digest-pinned busybox present)"
else
  echo "holder image MISSING"; exit 4
fi
echo "commit: $(git log --oneline -1)"

P3_ROOT="$RUNX" P3_AGENT_SECRET=p3-agent-secret-value P3_ASSERTION_SECRET=p3-shared-assertion-secret-value \
  node p3-tuple/p3-cp.mjs > /tmp/p3-cp.json 2>/tmp/p3-cp.err &
CP_PID=$!
for i in $(seq 1 60); do [ -s /tmp/p3-cp.json ] && break; sleep 0.5; done
cat /tmp/p3-cp.err >&2
CPURL=$(tail -1 /tmp/p3-cp.json | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).url))")
echo "CP=$CPURL (pid $CP_PID)"
TOKEN=$(node -e "import('$RUNX/packages/contracts/src/index.ts').then(m=>console.log(m.signAgentToken({agent_id:'p3-agent',lease_id:'p3-node',epoch:1},'p3-agent-secret-value')))")
curl -s -X POST "$CPURL/v1/pool/nodes" -H "authorization: Bearer p3-admin-token" -H "content-type: application/json" \
  -d '{"node_id":"p3-node","name":"p3 node","arch":"x86_64","isolation":"trusted_pool","cpu_total":4,"memory_gib_total":8,"region":"fake-east"}' | head -c 150; echo

ECF_CONTROL_PLANE_URL="$CPURL" ECF_AGENT_TOKEN="$TOKEN" \
ECF_GATED_OCI_HOLDER_IMAGE=busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e \
ECF_AGENT_ID=p3-agent ECF_ROLE=pool ECF_LEASE_ID=p3-node ECF_EPOCH=1 ECF_RUNTIME_BACKEND=process \
  node packages/node-agent/src/main.ts > /tmp/p3-agent.log 2>&1 &
AGENT_PID=$!
sleep 15
echo "== agent log tail =="; tail -6 /tmp/p3-agent.log
echo "== driver =="
node p3-tuple/p3-drive.mjs "$CPURL" p3-admin-token
EXIT=$?
echo "== holder/workload containers (lane artifacts) =="
docker ps -a --filter "label=ecf.owner" --format "{{.Names}} {{.Status}}" | head -5
kill "$AGENT_PID" "$CP_PID" 2>/dev/null
exit $EXIT
