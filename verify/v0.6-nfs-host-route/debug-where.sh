#!/usr/bin/env bash
# Debug step 4: is the trace chain functional? Where exactly do frames die?
set -x
PID=$(docker inspect -f '{{.State.Pid}}' q03r-dbgholder)

# sanity: count-everything rules (no match filter)
nft delete table inet q03rdbg2 2>/dev/null
nft add table inet q03rdbg2
nft add chain inet q03rdbg2 pre '{ type filter hook prerouting priority -300; }'
nft add chain inet q03rdbg2 fwdc '{ type filter hook forward priority -300; }'
nft add chain inet q03rdbg2 in '{ type filter hook input priority -300; }'
nft add rule inet q03rdbg2 pre counter meta nftrace set 1
nft add rule inet q03rdbg2 fwdc counter meta nftrace set 1
nft add rule inet q03rdbg2 in counter

echo "== A: netns -> host LOCAL addr (10.221.249.1) =="
nsenter -t "$PID" -n ping -c 1 -W 2 10.221.249.1 | tail -2
nft list chain inet q03rdbg2 pre | sed -n '3,5p'
nft list chain inet q03rdbg2 in | sed -n '3,5p'

echo "== B: netns -> forwarded dst (172.31.79.11) =="
nsenter -t "$PID" -n ping -c 1 -W 2 172.31.79.11 | tail -2
nft list chain inet q03rdbg2 pre | sed -n '3,5p'
nft list chain inet q03rdbg2 fwdc | sed -n '3,5p'

echo "== C: host -> netns (10.221.249.2) =="
ping -c 1 -W 2 10.221.249.1 >/dev/null 2>&1
ip neigh del 10.221.249.2 dev vethdbg 2>/dev/null
ping -c 1 -W 2 10.221.249.2 | tail -2

echo "== D: raw/mangle prerouting tables =="
iptables -t raw -S 2>/dev/null | head -8
iptables -t mangle -S PREROUTING 2>/dev/null | head -8

echo "== E: tc filters on vethdbg / vethdbgj =="
tc filter show dev vethdbg ingress 2>/dev/null
tc filter show dev vethdbg egress 2>/dev/null
nsenter -t "$PID" -n tc filter show dev vethdbgj egress 2>/dev/null

echo "== F: netdev/egress hooks in host nftables =="
nft list ruleset | grep -E "hook (ingress|egress)" || echo "no ingress/egress hooks"

echo "== G: all forwarding sysctls for vethdbg =="
sysctl net.ipv4.conf.vethdbg.forwarding net.ipv4.conf.vethdbg.rp_filter net.ipv4.conf.vethdbg.proxy_arp net.ipv4.conf.vethdbg.arp_ignore net.ipv4.conf.vethdbg.accept_local 2>/dev/null
echo DEBUG4_DONE
