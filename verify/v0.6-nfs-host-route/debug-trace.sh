#!/usr/bin/env bash
# Debug step 3b: fresh long-lived env + full packet-path trace.
set -x
BUSYBOX=busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e

docker rm -f q03r-dbgholder q03r-dbglisten 2>/dev/null
sleep 1
docker run -d --name q03r-dbglisten --network q03r-dbgnet --ip 172.31.79.11 "$BUSYBOX" sh -c 'nc -l -p 2049; sleep infinity'
sleep 1
docker run -d --name q03r-dbgholder --network none "$BUSYBOX" sh -c 'sleep infinity'
sleep 1
docker ps --filter name=q03r-dbg --format '{{.Names}} {{.Status}}'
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

nsenter -t "$PID" -n nft -f /root/runx-q03r/verify/v0.6-nfs-host-route/q03r-ruleset.nft
echo "NFT_RC=$?"

echo "== netns view before nc =="
nsenter -t "$PID" -n ip route
nsenter -t "$PID" -n ip neigh

nft delete table inet q03rdbg 2>/dev/null
nft add table inet q03rdbg
nft add chain inet q03rdbg pre '{ type filter hook prerouting priority -150; }'
nft add chain inet q03rdbg fwdc '{ type filter hook forward priority -150; }'
nft add chain inet q03rdbg post '{ type filter hook postrouting priority 150; }'
nft add rule inet q03rdbg pre ip saddr 10.221.249.0/30 counter meta nftrace set 1
nft add rule inet q03rdbg fwdc ip saddr 10.221.249.0/30 counter meta nftrace set 1
nft add rule inet q03rdbg post ip saddr 10.221.249.0/30 counter meta nftrace set 1

( timeout 10 nft monitor trace > /root/q03r-trace.log 2>&1 ) &
sleep 1
docker exec q03r-dbgholder sh -c 'nc -z -w 6 172.31.79.11 2049 2>&1; echo NC_TRACE_RC=$?'
sleep 10
echo "== trace counters =="
nft list chain inet q03rdbg pre
nft list chain inet q03rdbg fwdc
nft list chain inet q03rdbg post
echo "== netns neigh after nc =="
nsenter -t "$PID" -n ip neigh
echo "== host neigh =="
ip neigh | grep -E "172.31.79.11|10.221.249" || echo none
echo "== gate internal counter =="
nsenter -t "$PID" -n nft list chain inet ecf_job output | grep "172.31.79.11"
echo "== DOCKER-USER =="
iptables -vL DOCKER-USER -x | sed -n '2,3p'
echo "== trace drops =="
grep -cE "nftrace" /root/q03r-trace.log
grep -E "drop|policy drop|verdict" /root/q03r-trace.log | head -30
echo DEBUG3B_DONE
