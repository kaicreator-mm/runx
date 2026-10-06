#!/usr/bin/env bash
# COMPG P3 re-run (Composition-Completion #220) — the WIR001-P3 scenario with
# PRODUCTION composition on the WSL tuple, per the BINDING retry guidance
# (#110 6006895116): revision fixture carries `requirements`; agent env carries
# ECF_GATE_DNS_PROBE_* matching resolverIps+fixture; the driver prints
# result.message; agent logs are captured POST-submit; docker filter
# ecf.net001.managed. G1 is exercised LIVE: the revision is registered through
# the composed production verifier against a throwaway local registry:2.
set -u
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/home/cc/.local/opt/node/bin:/home/cc/.local/opt/node-24.21.0/bin
export PATH
RUNX="${P3_WSL_RUNX:-$HOME/runx}"
CANDIDATE="${P3_CANDIDATE:-d9c6c5614d13b239b1955e82a30abf92036890a7}"
HARNESS="$(cd "$(dirname "$0")" && pwd)"
cd "$RUNX"
echo "host: $(uname -a)"
echo "node: $(node --version)"
echo "commit under test: $(git rev-parse HEAD) ($(git log --oneline -1 | head -c 60))"
echo "harness: $HARNESS"

echo "== preflight =="
if docker image inspect busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e >/dev/null 2>&1; then
  echo "holder image OK (digest-pinned busybox present)"
else
  echo "holder image MISSING"; exit 4
fi
docker rm -f compg-p3-registry >/dev/null 2>&1 || true
if ! docker image inspect registry:2 >/dev/null 2>&1; then
  echo "pulling registry:2 ..." ; docker pull registry:2 || { echo "registry:2 unavailable"; exit 5; }
fi
docker run -d --name compg-p3-registry -p 127.0.0.1:5000:5000 registry:2 >/dev/null
sleep 2
curl -s http://127.0.0.1:5000/v2/ >/dev/null || { echo "registry:2 not reachable"; docker rm -f compg-p3-registry; exit 6; }
echo "registry:2 OK on 127.0.0.1:5000"

echo "== push busybox (amd64) into the local registry =="
docker tag busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e 127.0.0.1:5000/compg/p3-busybox
PUSH_OUT="$(docker push 127.0.0.1:5000/compg/p3-busybox 2>&1)"
echo "$PUSH_OUT" | tail -3
DIGEST="$(printf '%s\n' "$PUSH_OUT" | grep -o 'sha256:[0-9a-f]\{64\}' | tail -1)"
if [ -z "$DIGEST" ]; then echo "could not parse pushed digest"; docker rm -f compg-p3-registry; exit 7; fi
# Read the served media type straight from the registry API (what the
# production verifier will observe).
MEDIA="$(curl -s -o /dev/null -D - -H 'Accept: application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json' \
  "http://127.0.0.1:5000/v2/compg/p3-busybox/manifests/$DIGEST" | tr -d '\r' | grep -i '^content-type:' | cut -d' ' -f2 | cut -d';' -f1)"
[ -n "$MEDIA" ] || MEDIA="application/vnd.docker.distribution.manifest.v2+json"
echo "pushed digest: $DIGEST"
echo "served media type: $MEDIA"

echo "== DNS fixture (dedicated /32 on lo) =="
ip addr add 10.220.53.1/32 dev lo 2>/dev/null || echo "(address already present)"
node "$HARNESS/p3-tuple/p3-dns.mjs" > /root/compg-p3/dns.log 2>&1 &
DNS_PID=$!
sleep 1
cat /root/compg-p3/dns.log

echo "== CP (real buildSystem; build group + gate + principal channel) =="
P3_ROOT="$RUNX" P3_AGENT_SECRET=compg-p3-agent-secret P3_ASSERTION_SECRET=compg-p3-assertion-secret-value \
P3_REVISION_DIGEST="$DIGEST" P3_REVISION_MEDIA="$MEDIA" \
  node "$HARNESS/p3-tuple/p3-cp.mjs" > /root/compg-p3/cp.json 2>/root/compg-p3/cp.err &
CP_PID=$!
for i in $(seq 1 60); do [ -s /root/compg-p3/cp.json ] && break; sleep 0.5; done
cat /root/compg-p3/cp.err >&2
CPURL=$(tail -1 /root/compg-p3/cp.json | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).url))")
echo "CP=$CPURL (pid $CP_PID)"
TOKEN=$(node -e "import('$RUNX/packages/contracts/src/index.ts').then(m=>console.log(m.signAgentToken({agent_id:'compg-p3-agent',lease_id:'compg-p3-node',epoch:1},'compg-p3-agent-secret')))")
curl -s -X POST "$CPURL/v1/pool/nodes" -H "authorization: Bearer p3-admin-token" -H "content-type: application/json" \
  -d '{"node_id":"compg-p3-node","name":"compg p3 node","arch":"x86_64","isolation":"trusted_pool","cpu_total":4,"memory_gib_total":8,"region":"fake-east"}' | head -c 150; echo

echo "== agent (REAL main(); gated lane + DNS probe + designated checkpoint storage) =="
ECF_CONTROL_PLANE_URL="$CPURL" ECF_AGENT_TOKEN="$TOKEN" \
ECF_GATED_OCI_HOLDER_IMAGE=busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e \
ECF_GATE_DNS_PROBE_NAME=probe.ecf.internal ECF_GATE_DNS_PROBE_EXPECT_A=198.51.100.10 \
ECF_CHECKPOINT_STORAGE_DIR=/root/compg-p3/checkpoint-storage \
ECF_AGENT_ID=compg-p3-agent ECF_ROLE=pool ECF_LEASE_ID=compg-p3-node ECF_EPOCH=1 ECF_RUNTIME_BACKEND=process \
  node packages/node-agent/src/main.ts > /root/compg-p3/agent.log 2>&1 &
AGENT_PID=$!
sleep 15
echo "== agent log tail (post-boot, PRE-submit) =="; tail -8 /root/compg-p3/agent.log

echo "== driver =="
# Binding guidance: docker filter ecf.net001.managed — capture the LIVE lane
# containers while the 6s workload lingers post-submit.
( for i in $(seq 1 14); do docker ps -a --filter "label=ecf.net001.managed" --format "{{.Names}} {{.Status}}" >> /root/compg-p3-docker-capture.txt 2>&1; sleep 1; done ) &
CAPTURE_PID=$!
node "$HARNESS/p3-tuple/p3-drive.mjs" "$CPURL" p3-admin-token "127.0.0.1:5000/compg/p3-busybox" "$DIGEST"
EXIT=$?
kill "$CAPTURE_PID" 2>/dev/null || true

echo "== agent log tail (POST-submit; binding guidance) =="; tail -12 /root/compg-p3/agent.log
echo "== disabled-capability lines in agent log (expect NONE) =="
grep -c "capability disabled" /root/compg-p3/agent.log || true
echo "== holder/workload containers (docker filter ecf.net001.managed; live capture) =="
sort -u /root/compg-p3-docker-capture.txt | head -6
echo "== final docker filter (post-teardown; expect empty) =="
docker ps -a --filter "label=ecf.net001.managed" --format "{{.Names}} {{.Status}}" | head -5

kill "$AGENT_PID" "$CP_PID" "$DNS_PID" 2>/dev/null || true
docker rm -f compg-p3-registry >/dev/null 2>&1 || true
ip addr del 10.220.53.1/32 dev lo 2>/dev/null || true
exit $EXIT
