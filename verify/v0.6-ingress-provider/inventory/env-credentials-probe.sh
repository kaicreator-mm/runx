#!/usr/bin/env bash
# Q06P inventory probe: exact provider credential env-name check (Linux/WSL side).
# Values are NEVER printed — only FOUND/ABSENT per exact variable name.
set -x
echo "# WSL-side exact credential env-name probe (values NEVER printed)"
echo "# date: $(date -u +%FT%TZ)"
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
  /root/.bashrc /root/.profile /root/.bash_profile 2>/dev/null || echo '(none)'
