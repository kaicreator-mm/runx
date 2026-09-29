#!/usr/bin/env bash
# Obtain a Woodpecker admin API token (3.x):
#   1. gitea session login (form + csrf)
#   2. woodpecker /authorize → gitea oauth authorize (consent auto-handled)
#   3. callback establishes the woodpecker session (creates the user row)
#   4. woodpecker 3.x has no token API → extract users.hash from the server's
#      sqlite db via docker cp + node:sqlite, verify it works as Bearer.
# Usage: get-wp-token.sh [output-file]   (default /tmp/wp-token)
set -euo pipefail
cd "$(dirname "$0")"
export no_proxy="${no_proxy:-},gitea,woodpecker-server"
export NO_PROXY="$no_proxy"
OUT=${1:-/tmp/wp-token}
GITEA_USER=ecf
GITEA_PASS=$(cat .gitea-pass)
JAR=$(mktemp)
trap 'rm -f "$JAR" /tmp/wp-extract.sqlite /tmp/extract-hash.mjs' EXIT

WP=http://woodpecker-server:${WP_HTTP_PORT:-8000}
GT=http://gitea:3000

# 1. gitea login
curl -sf -c "$JAR" -o /tmp/login.html "$GT/user/login"
CSRF=$(grep -oE 'name="_csrf" value="[^"]+"' /tmp/login.html | head -1 | sed 's/.*value="//; s/"$//')
[ -n "$CSRF" ] || { echo "no csrf token found"; exit 1; }
CODE=$(curl -sf -b "$JAR" -c "$JAR" -X POST "$GT/user/login" \
  --data-urlencode "user_name=$GITEA_USER" --data-urlencode "password=$GITEA_PASS" --data-urlencode "_csrf=$CSRF" \
  -o /dev/null -w '%{http_code}')
echo "gitea login: $CODE"

# 2. woodpecker authorize → gitea oauth
LOC1=$(curl -sf -b "$JAR" -c "$JAR" -o /dev/null -w '%{redirect_url}' "$WP/authorize")
[ -n "$LOC1" ] || { echo "woodpecker /authorize gave no redirect"; exit 1; }
CODE2=$(curl -s -b "$JAR" -c "$JAR" -o /tmp/consent.html -w '%{http_code}' "$LOC1")
if [ "$CODE2" = "200" ]; then
  echo "consent page — granting"
  FIELD() { grep -oE "name=\"$1\" value=\"[^\"]*\"" /tmp/consent.html | head -1 | sed 's/.*value="//; s/"$//'; }
  LOC2=$(curl -sf -b "$JAR" -c "$JAR" -o /dev/null -w '%{redirect_url}' -X POST "$GT/login/oauth/grant" \
    --data-urlencode "_csrf=$(FIELD _csrf)" --data-urlencode "client_id=$(FIELD client_id)" \
    --data-urlencode "state=$(FIELD state)" --data-urlencode "scope=$(FIELD scope)" \
    --data-urlencode "nonce=$(FIELD nonce)" --data-urlencode "redirect_uri=$(FIELD redirect_uri)" \
    --data-urlencode "granted=true")
elif [ "$CODE2" = "302" ] || [ "$CODE2" = "303" ]; then
  LOC2=$(curl -sf -b "$JAR" -c "$JAR" -o /dev/null -w '%{redirect_url}' "$LOC1")
else
  echo "unexpected authorize response: $CODE2"; exit 1
fi
[ -n "$LOC2" ] || { echo "grant produced no redirect"; exit 1; }

# 3. callback → woodpecker session. The OAuth app's registered redirect_uri
# uses the container-internal URL (http://woodpecker-server:8000/authorize);
# when the host port is overridden (WP_HTTP_PORT) re-point the callback so
# curl can actually reach the published port on the Docker host.
CB_URL=$(echo "$LOC2" | sed "s|http://woodpecker-server:8000|$WP|")
CB=$(curl -sf -b "$JAR" -c "$JAR" -o /dev/null -w '%{http_code}' -L "$CB_URL")
echo "callback: $CB"
SESS_OK=$(curl -sf -b "$JAR" -o /dev/null -w '%{http_code}' "$WP/api/user" || true)
[ "$SESS_OK" = "200" ] || { echo "session not established ($SESS_OK)"; exit 1; }
echo "woodpecker session established"

# 4. Woodpecker 3.x: POST /api/user/token is session+CSRF gated; instead mint
#    the UserToken JWT locally — same algorithm as the server (HS256 signed
#    with users.hash from the server db). The OAuth login above guarantees the
#    user row exists.
docker cp ecf-wp-woodpecker-server-1:/var/lib/woodpecker/woodpecker.sqlite /tmp/wp-extract.sqlite
WP_TOKEN=$(GITEA_USER="$GITEA_USER" node "$(dirname "$0")/sign-wp-token.mjs" /tmp/wp-extract.sqlite)
rm -f /tmp/wp-extract.sqlite
[ -n "$WP_TOKEN" ] || { echo "TOKEN-FAIL (could not sign token from db)"; exit 1; }

CHK=$(curl -sf -H "Authorization: Bearer $WP_TOKEN" -o /dev/null -w '%{http_code}' "$WP/api/user" || true)
[ "$CHK" = "200" ] || { echo "TOKEN-FAIL (bearer check $CHK)"; exit 1; }
echo -n "$WP_TOKEN" > "$OUT"
chmod 600 "$OUT"
echo "TOKEN-OK len=${#WP_TOKEN} saved=$OUT"
