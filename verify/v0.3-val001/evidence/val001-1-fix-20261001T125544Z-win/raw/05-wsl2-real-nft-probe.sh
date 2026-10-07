#!/bin/sh
# VAL001-1 real-nft probe (LOCAL Windows WSL2 — NOT the I001 worker image).
# Runs the EXACT product argv shapes: base 794e6e1 (bare comment token) vs the
# repair (token carrying literal double quotes), then verifies the live
# `nft -j` readback stores the UNQUOTED comment the detector matches.
echo "nft_version=$(nft --version 2>&1)"
echo "kernel=$(uname -r)"
cleanup() { nft delete table ip ecf_nat >/dev/null 2>&1; }
cleanup
# 1. table skeleton — byte-identical to host-provision.ts NAT_TABLE_RULESET
nft -f - <<'EOF'
table ip ecf_nat {
	chain postrouting {
		type nat hook postrouting priority srcnat; policy accept;
	}
}
EOF
echo "CREATE_TABLE_RC=$?"
# 2. OLD (defective) argv — bare comment token (base 794e6e1 shape)
nft add rule ip ecf_nat postrouting ip saddr 10.221.0.0/16 oifname '!=' lo masquerade comment ecf:job-nat 2>&1
echo "OLD_ARGV_RC=$?"
# 3. NEW (fixed) argv — comment token IS "ecf:job-nat" (literal quote chars)
nft add rule ip ecf_nat postrouting ip saddr 10.221.0.0/16 oifname '!=' lo masquerade comment '"ecf:job-nat"' 2>&1
echo "NEW_ARGV_RC=$?"
# 4. live readback: rule listed, stored comment unquoted
nft -j list table ip ecf_nat >/tmp/val001-readback.json 2>&1
echo "LIST_RC=$?"
cat /tmp/val001-readback.json
echo ""
echo "STORED_COMMENT_FIELD=$(grep -o '"comment":[^,]*' /tmp/val001-readback.json | head -1)"
# 5. cleanup (only ever touched table ip ecf_nat)
cleanup
echo "CLEANUP_RC=$?"
