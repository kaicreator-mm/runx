#!/usr/bin/env bash
# Focused debug: gated-route subnet -> docker bridge connectivity WITHOUT the
# gate (isolates host routing/FORWARD from the GateRuntime ruleset).
set -x
BUSYBOX=busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e

docker rm -f q03r-dbgholder q03r-dbglisten 2>/dev/null
docker network create q03r-dbgnet --subnet 172.31.79.0/24 2>/dev/null || true
docker run -d --name q03r-dbglisten --network q03r-dbgnet --ip 172.31.79.11 "$BUSYBOX" nc -l -p 9999
sleep 1
docker ps --filter name=q03r-dbglisten --format '{{.Names}} {{.Status}}'
docker run -d --name q03r-dbgholder --network none "$BUSYBOX" sleep 300
sleep 1
docker ps --filter name=q03r-dbgholder --format '{{.Names}} {{.Status}}'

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
sleep 1

echo "== holder view =="
docker exec q03r-dbgholder sh -c 'ip addr show vethdbgj; ip route'
echo "== ping bridge ip =="
docker exec q03r-dbgholder sh -c 'ping -c 2 -W 3 172.31.79.11 2>&1 | tail -2; echo PING_RC=$?'
echo "== nc 9999 =="
docker exec q03r-dbgholder sh -c 'nc -z -w 5 172.31.79.11 9999 2>&1; echo NC_RC=$?'
echo "== DOCKER-USER counters =="
iptables -vL DOCKER-USER -x | head -5
echo "== host route to dbgnet =="
ip route | grep 172.31.79
echo "== reverse: listener ping back =="
docker exec q03r-dbglisten sh -c 'ping -c 1 -W 3 10.221.249.2 2>&1 | tail -1; echo RPING_RC=$?'
echo DEBUG_DONE
