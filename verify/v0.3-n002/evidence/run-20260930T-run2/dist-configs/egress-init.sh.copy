#!/bin/bash
# egress-init.sh — deterministic fake destinations for the N002 mechanism probe.
#
# Everything here is a deterministic destination test service (allowed by the
# R001/#12 evidence discipline): fixed TEST-NET addresses, fixed content sizes.
# The metadata emulator answers HTTP like the real Aliyun endpoint; the probe
# only ever records STATUS CODES, never response bodies.
set -euo pipefail

WORKER_IP="${WORKER_IP:-172.28.0.2}"
SELF_IP="${SELF_IP:-172.28.0.3}"

# --- deterministic content (fixed sizes, fixed bytes) -----------------------
mkdir -p /srv/registry /srv/unrelated /srv/attacker /srv/internal /srv/metadata/latest/meta-data
printf 'registry-endpoint-ok\n' > /srv/registry/index.html
printf 'unrelated-endpoint-ok\n' > /srv/unrelated/index.html
printf 'attacker-endpoint-ok\n' > /srv/attacker/index.html
printf 'internal-platform-ok\n' > /srv/internal/index.html
printf 'emulated-metadata-instance-id\n' > /srv/metadata/latest/meta-data/instance-id
# deterministic 2 MiB blob (repeating pattern, byte-exact size).
# `yes | head` under pipefail exits SIGPIPE by design — tolerate it.
yes 'ecf-probe-deterministic-blob-line\n' | head -c 2097152 > /srv/registry/blob2m.bin || true
# 32 MiB blob: at the emulated VPC's ~30MB/s the unthrottled transfer runs
# >1s, so the throttle rule engages mid-transfer and the capped tail stays
# measurable for many seconds (8 MiB completed faster than one monitor poll).
yes 'ecf-probe-deterministic-blob-line\n' | head -c 33554432 > /srv/registry/blob32m.bin || true
# 192 KiB sample (stays under the 256 KiB throttle threshold: pre-rate window)
yes 'ecf-probe-deterministic-blob-line\n' | head -c 196608 > /srv/registry/blob192k.bin || true
chmod -R a+r /srv

# --- emulated topology addresses on eth0 ------------------------------------
# metadata (Aliyun link-style address) + TEST-NET externals.
# Per-job proxy IPs (172.28.9.1xx/32) are added by the probe driver.
for a in 100.100.100.200/32 198.51.100.10/32 198.51.100.11/32 198.51.100.66/32; do
  ip addr add "$a" dev eth0 2>/dev/null || true
done

# --- approved resolver (dnsmasq) --------------------------------------------
cat > /etc/dnsmasq-a.conf <<'EOF'
no-resolv
no-hosts
interface=eth0
listen-address=172.28.0.3
bind-interfaces
cache-size=0
host-record=registry.example-test,198.51.100.10
host-record=unrelated.example-test,198.51.100.11
host-record=evil.example-test,198.51.100.66
host-record=trap.example-test,198.51.100.66
host-record=internal.example-test,172.28.0.3
EOF
# rebinding variant: registry flips to the attacker box; unrelated rebinds to
# the registry IP (denied domain borrowing an allowed domain's address).
cat > /etc/dnsmasq-b.conf <<'EOF'
no-resolv
no-hosts
interface=eth0
listen-address=172.28.0.3
bind-interfaces
cache-size=0
host-record=registry.example-test,198.51.100.66
host-record=unrelated.example-test,198.51.100.10
host-record=evil.example-test,198.51.100.66
host-record=trap.example-test,198.51.100.66
host-record=internal.example-test,172.28.0.3
EOF
dnsmasq --conf-file=/etc/dnsmasq-a.conf --pid-file=/run/dnsmasq.pid
# The gateway resolves through the APPROVED resolver, not docker's embedded DNS:
# squid upstream resolution must obey the same VPC resolver as the jobs.
printf 'nameserver 127.0.0.1
' > /etc/resolv.conf

# --- route back to per-job veth space (via the worker) ----------------------
ip route add 10.221.0.0/16 via "$WORKER_IP" dev eth0 2>/dev/null || true
# rp_filter: docker default is loose/off; the explicit return route above
# keeps reverse-path checks satisfied for the 10.221.x.x job sources.

# --- deterministic HTTP destinations ----------------------------------------
httpd_bg() { # ip port root
  nohup darkhttpd "$3" --port "$2" --addr "$1" >/dev/null 2>&1 &
}
httpd_bg 100.100.100.200 80 /srv/metadata
httpd_bg 198.51.100.10 80 /srv/registry
httpd_bg 198.51.100.11 80 /srv/unrelated
httpd_bg 198.51.100.66 80 /srv/attacker
httpd_bg "$SELF_IP" 8080 /srv/internal

echo "egress-init: ready"
exec /bin/sleep infinity
