#!/usr/bin/env bash
# Q06P inventory probes, WSL side: credentials (exact names), tunnel tools, configs.
# Values are NEVER printed — only FOUND/ABSENT / PRESENT/ABSENT.
{
  echo "# WSL-side identity"
  id -un
  echo "# date: $(date -u +%FT%TZ)"

  echo "=== credentials (exact names, values never printed) ==="
  for name in CLOUDFLARE_API_TOKEN CLOUDFLARE_API_KEY CLOUDFLARE_ACCOUNT_ID \
              CLOUDFLARE_EMAIL CLOUDFLARE_TUNNEL_TOKEN CF_API_TOKEN CF_API_KEY \
              CF_ACCOUNT_ID CF_TUNNEL_TOKEN NGROK_AUTHTOKEN NGROK_API_KEY \
              NGROK_TOKEN TUNNEL_TOKEN TUNNEL_AUTHTOKEN TAILSCALE_AUTHKEY \
              FRP_TOKEN FRPS_TOKEN CLOUDFLARE_ORIGIN_CERT; do
    val="$(printenv "$name" || true)"
    if [ -n "$val" ]; then
      echo "FOUND $name (value withheld)"
    else
      echo "ABSENT $name"
    fi
  done
  echo "--- any env var whose NAME matches provider pattern (names only):"
  printenv | cut -d= -f1 | grep -iE 'cloudflare|^cf_|ngrok|tunnel|tailscale|frp' || echo '(none)'
  echo "--- rc/profile files mentioning provider tokens (file names only):"
  grep -lE 'CLOUDFLARE|NGROK_AUTHTOKEN|TUNNEL_TOKEN|TAILSCALE_AUTHKEY' \
    ~/.bashrc ~/.profile ~/.bash_profile 2>/dev/null || echo '(none)'

  echo "=== tunnel tools on PATH ==="
  for t in cloudflared ngrok frpc frps tailscaled tailscale; do
    p="$(command -v "$t" 2>/dev/null || true)"
    if [ -n "$p" ]; then
      echo "PRESENT $t at $p"
      "$t" --version 2>&1 | head -2 || true
    else
      echo "ABSENT $t (not on PATH)"
    fi
  done

  echo "=== common tunnel config locations ==="
  ls -d /etc/cloudflared ~/.cloudflared /etc/ngrok ~/.ngrok2 /etc/frp ~/.frp /var/lib/tailscale /run/tailscale 2>/dev/null || echo '(none of the standard config dirs exist)'

  echo "=== tunnel-related processes (names only) ==="
  ps -eo comm 2>/dev/null | grep -iE 'cloudflared|ngrok|frpc|frps|tailscale' | sort -u || echo '(none running)'

  echo "=== systemd units for tunnels (names only) ==="
  systemctl list-units --all 2>/dev/null | grep -iE 'cloudflared|ngrok|frp|tailscale' || echo '(no tunnel units)'
} > /mnt/c/xDev/kAiCreator/runx/runx-i362-q06prov/verify/v0.6-ingress-provider/inventory/wsl-tools.txt 2>&1
echo "wsl-probes rc=$?"
