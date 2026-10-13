#!/usr/bin/env bash
# Q06P inventory: WSL-side public egress IP (fix of the mangled inline attempt).
{
  echo "# WSL-side public egress IP probe"
  echo "# date: $(date -u +%FT%TZ)"
  echo "## api.ipify.org:"
  timeout 8 curl -s --max-time 6 https://api.ipify.org; echo " (rc=$?)"
  echo "## members.3322.org:"
  timeout 8 curl -s --max-time 6 http://members.3322.org/dyndns/getip; echo " (rc=$?)"
} > /mnt/c/xDev/kAiCreator/runx/runx-i362-q06prov/verify/v0.6-ingress-provider/inventory/wsl-public-ip.txt 2>&1
echo "rc=$?"
