#!/usr/bin/env bash
# Debug step 2: EXACT product ruleset + listener, counters at every hop.
set -x
BUSYBOX=busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e

docker rm -f q03r-dbgholder q03r-dbglisten 2>/dev/null
docker network create q03r-dbgnet --subnet 172.31.79.0/24 2>/dev/null || true
docker run -d --name q03r-dbglisten --network q03r-dbgnet --ip 172.31.79.11 "$BUSYBOX" sh -c 'nc -l -p 2049; sleep 300'
sleep 1
docker run -d --name q03r-dbgholder --network none "$BUSYBOX" sleep 600
sleep 1
PID=$(docker inspect -f '{{.State.Pid}}' q03r-dbgholder)
echo "HOLDER_PID=$PID"

ip link add vethdbg type veth peer name vethdbgj
ip link set vethdbgj netns "$PID"
ip addr add 10.221.249.1/30 dev vethdbg
ip link set vethdbg up
nsenter -t "$PID" -n ip addr add 10.221.249.2/30 dev vethdbgj
nsenter -t "$PID" -n ip link set vethdbgj up
nsenter -t "$PID" -n ip link set lo up
nsenter -t "$PID" -n ip route add default via 10.221.249.1
iptables -C DOCKER-USER -s 10.221.249.0/30 -d 172.31.79.0/24 -j ACCEPT 2>/dev/null || \
  iptables -I DOCKER-USER 1 -s 10.221.249.0/30 -d 172.31.79.0/24 -j ACCEPT

echo "== install EXACT product ruleset =="
nsenter -t "$PID" -n nft -f /root/runx-q03r/verify/v0.6-nfs-host-route/q03r-ruleset.nft
echo "NFT_RC=$?"
echo "== live ruleset (text) =="
nsenter -t "$PID" -n nft list ruleset

echo "== probe 1: nc through gate =="
docker exec q03r-dbgholder sh -c 'nc -z -w 4 172.31.79.11 2049 2>&1; echo NC_RC=$?'
echo "== netns gate counters =="
nsenter -t "$PID" -n nft list chain inet ecf_job output 2>/dev/null | grep -A1 "172.31.79.11" | head -6
echo "== DOCKER-USER counters =="
iptables -vL DOCKER-USER -x | sed -n '2,3p'
echo "== DOCKER-FORWARD =="
iptables -vL DOCKER-FORWARD -x | head -12
echo "== br port / link state of vethdbg =="
ip link show vethdbg | head -1
bridge link 2>/dev/null | head -5
echo DEBUG2_DONE
