#!/usr/bin/env bash
# Debug step 5: validate the raw-PREROUTING ACCEPT fix — nc must work
# IMMEDIATELY after veth setup (no minutes-long blackhole).
set -x
BUSYBOX=busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e

docker rm -f q03r-dbgholder q03r-dbglisten 2>/dev/null
sleep 1
docker network create q03r-dbgnet --subnet 172.31.79.0/24 2>/dev/null || true
docker run -d --name q03r-dbglisten --network q03r-dbgnet --ip 172.31.79.11 "$BUSYBOX" sh -c 'nc -l -p 2049; sleep infinity'
sleep 1
docker run -d --name q03r-dbgholder --network none "$BUSYBOX" sh -c 'sleep infinity'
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

echo "== docker raw DROP rule present? =="
iptables -t raw -S PREROUTING | grep "172.31.79.11" || echo "no raw drop for .11"

echo "== nc BEFORE provision (expect fail) =="
docker exec q03r-dbgholder sh -c 'nc -z -w 4 172.31.79.11 2049 2>&1; echo NC_BEFORE=$?'

iptables -t raw -C PREROUTING -s 10.221.249.0/30 -d 172.31.79.11/32 -j ACCEPT 2>/dev/null || \
  iptables -t raw -I PREROUTING 1 -s 10.221.249.0/30 -d 172.31.79.11/32 -j ACCEPT
iptables -C DOCKER-USER -s 10.221.249.0/30 -d 172.31.79.0/24 -j ACCEPT 2>/dev/null || \
  iptables -I DOCKER-USER 1 -s 10.221.249.0/30 -d 172.31.79.0/24 -j ACCEPT

echo "== nc IMMEDIATELY after provision (expect success) =="
docker exec q03r-dbgholder sh -c 'nc -z -w 4 172.31.79.11 2049 2>&1; echo NC_AFTER=$?'
iptables -vL DOCKER-USER -x | sed -n '2,3p'
echo DEBUG5_DONE
