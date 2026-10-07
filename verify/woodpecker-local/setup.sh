#!/usr/bin/env bash
# Provisions the local Woodpecker verification stack on an authorized Docker host:
#   gitea (forge) + woodpecker-server, OAuth wiring, admin token, demo repo
#   with a .woodpecker.yaml pipeline, and repo activation.
# Outputs state.json (secrets! gitignored) consumed by run-ac9.sh.
set -euo pipefail
cd "$(dirname "$0")"
export no_proxy="${no_proxy:-},gitea,woodpecker-server"
export NO_PROXY="$no_proxy"

log() { echo "[setup $(date +%H:%M:%S)] $*"; }

# 0. host aliases so container DNS names also resolve on the Docker host
if ! grep -q "woodpecker-server" /etc/hosts; then
  echo "127.0.0.1 gitea woodpecker-server" >> /etc/hosts
  log "added /etc/hosts aliases: gitea, woodpecker-server"
fi

# 1. agent secret (compose needs it via .env)
touch .env
if ! grep -q '^WP_AGENT_SECRET=' .env; then
  echo "WP_AGENT_SECRET=$(openssl rand -hex 24)" >> .env
fi
# shellcheck disable=SC1091
source .env

# 2. gitea up + healthy
docker compose up -d gitea
log "waiting for gitea..."
for _ in $(seq 1 90); do
  curl -sf http://localhost:3000/api/healthz >/dev/null 2>&1 && break
  sleep 1
done
curl -sf http://localhost:3000/api/healthz >/dev/null || { log "gitea not healthy"; exit 1; }
log "gitea healthy"

# 3. gitea admin user (idempotent; must run as the git user inside the container)
GITEA_USER=ecf
if [ -f .gitea-pass ]; then GITEA_PASS=$(cat .gitea-pass); else GITEA_PASS=$(openssl rand -hex 16); echo -n "$GITEA_PASS" > .gitea-pass; chmod 600 .gitea-pass; fi
CREATE_OUT=$(docker compose exec -T -u git gitea gitea admin user create --admin --username "$GITEA_USER" --email ecf@local --password "$GITEA_PASS" --must-change-password=false 2>&1) \
  && log "gitea admin user created" \
  || { if echo "$CREATE_OUT" | grep -qi "exist"; then log "gitea user exists (ok)"; else log "gitea user create FAILED: $CREATE_OUT"; exit 1; fi; }

# 4. OAuth2 application for woodpecker (reuse from state.json if present;
#    gitea persists apps in its volume and the list API hides secrets, so a
#    lost secret means: delete same-named apps and recreate)
if jq -e '.gitea_client_id? and (.gitea_client_id|length>0)' state.json >/dev/null 2>&1; then
  WP_GITEA_CLIENT=$(jq -r .gitea_client_id state.json)
  WP_GITEA_SECRET=$(jq -r .gitea_client_secret state.json)
  log "reusing OAuth app from state.json"
else
  EXISTING=$(curl -sf -u "$GITEA_USER:$GITEA_PASS" http://localhost:3000/api/v1/user/applications/oauth2 || echo '[]')
  for ID in $(echo "$EXISTING" | jq -r '.[] | select(.name=="woodpecker-ecf") | .id'); do
    curl -sf -u "$GITEA_USER:$GITEA_PASS" -X DELETE "http://localhost:3000/api/v1/user/applications/oauth2/$ID" >/dev/null || true
    log "removed stale OAuth app id=$ID"
  done
  OAUTH=$(curl -sf -u "$GITEA_USER:$GITEA_PASS" -X POST http://localhost:3000/api/v1/user/applications/oauth2 \
    -H 'Content-Type: application/json' -d '{"name":"woodpecker-ecf","redirect_uris":["http://woodpecker-server:8000/authorize"],"confidential_client":true}') \
    || { log "OAuth app creation curl failed"; exit 1; }
  WP_GITEA_CLIENT=$(echo "$OAUTH" | jq -r .client_id)
  WP_GITEA_SECRET=$(echo "$OAUTH" | jq -r .client_secret)
  [ -n "$WP_GITEA_CLIENT" ] && [ "$WP_GITEA_CLIENT" != "null" ] || { log "OAuth app creation failed: $OAUTH"; exit 1; }
  log "created OAuth app"
fi
grep -v '^WP_GITEA_CLIENT=\|^WP_GITEA_SECRET=' .env > .env.tmp || true
{ echo "WP_GITEA_CLIENT=$WP_GITEA_CLIENT"; echo "WP_GITEA_SECRET=$WP_GITEA_SECRET"; } >> .env.tmp
mv .env.tmp .env
# shellcheck disable=SC1091
source .env

# 5. woodpecker-server up + healthy
docker compose up -d woodpecker-server
log "waiting for woodpecker-server..."
for _ in $(seq 1 90); do
  curl -sf http://localhost:${WP_HTTP_PORT:-8000}/healthz >/dev/null 2>&1 && break
  sleep 1
done
curl -sf http://localhost:${WP_HTTP_PORT:-8000}/healthz >/dev/null || { log "woodpecker not healthy; logs:"; docker compose logs --tail 30 woodpecker-server; exit 1; }
log "woodpecker-server healthy"

# 6. woodpecker admin token (OAuth session + locally signed UserToken JWT)
bash ./get-wp-token.sh /tmp/wp-token || { log "token flow failed"; exit 1; }
WP_TOKEN=$(cat /tmp/wp-token)
log "woodpecker admin token obtained"

# 7. W001 verification tuple: Woodpecker 3.18.1 agent, pinned by digest (G3).
#    WP_AGENT_TAG remains overridable for explicit comparison runs, but 3.18.1
#    is the default authority for this profile.
AGENT_TAG=${WP_AGENT_TAG:-v3.18.1}
docker pull "woodpeckerci/woodpecker-agent:$AGENT_TAG" >/dev/null
AGENT_IMAGE=$(docker inspect --format '{{index .RepoDigests 0}}' "woodpeckerci/woodpecker-agent:$AGENT_TAG")
docker pull alpine:3.20 >/dev/null
log "agent image pinned: $AGENT_IMAGE"

# 8. demo repo with a pipeline (idempotent)
if ! curl -sf -u "$GITEA_USER:$GITEA_PASS" http://localhost:3000/api/v1/repos/ecf/demo >/dev/null 2>&1; then
  curl -sf -u "$GITEA_USER:$GITEA_PASS" -X POST http://localhost:3000/api/v1/user/repos \
    -H 'Content-Type: application/json' -d '{"auto_init":true,"name":"demo","default_branch":"main"}' >/dev/null
  log "created gitea repo ecf/demo"
fi
rm -rf /tmp/demo
git clone -q "http://$GITEA_USER:$GITEA_PASS@localhost:3000/ecf/demo" /tmp/demo
cd /tmp/demo
git config user.email ecf@local; git config user.name ecf
cat > .woodpecker.yaml <<'YAML'
steps:
  - name: hello
    image: alpine:3.20
    commands:
      - echo "hello from an ECF-managed woodpecker agent"
      - hostname
      - date
YAML
git add .woodpecker.yaml
git commit -q -m "add pipeline" 2>/dev/null || log "pipeline file unchanged"
git push -q origin HEAD 2>/dev/null || git push -q origin master 2>/dev/null || true
cd - >/dev/null

# 9. activate the repo in woodpecker 3.x: POST /api/repos?forge_remote_id=<gitea id>
GITEA_REPO_ID=$(curl -sf -u "$GITEA_USER:$GITEA_PASS" http://localhost:3000/api/v1/repos/ecf/demo | jq .id)
ACT=$(curl -sf -X POST -H "Authorization: Bearer $WP_TOKEN" "http://localhost:${WP_HTTP_PORT:-8000}/api/repos?forge_remote_id=$GITEA_REPO_ID" || true)
WP_REPO_ID=$(echo "$ACT" | jq -r '.id // empty' 2>/dev/null || true)
if [ -z "$WP_REPO_ID" ]; then
  WP_REPO_ID=$(curl -sf -H "Authorization: Bearer $WP_TOKEN" http://localhost:${WP_HTTP_PORT:-8000}/api/repos | jq -r '[.[] | select(.owner=="ecf" and .name=="demo")][0].id // empty')
  log "repo already active (id=$WP_REPO_ID)"
else
  log "repo activated in woodpecker (id=$WP_REPO_ID)"
fi
[ -n "$WP_REPO_ID" ] || { log "repo activation failed: $(echo "$ACT" | head -c 200)"; exit 1; }

# 10. state.json
umask 077
WP_LOCAL_URL="http://localhost:${WP_HTTP_PORT:-8000}"
jq -n \
  --arg gitea_user "$GITEA_USER" --arg gitea_pass "$GITEA_PASS" \
  --arg client "$WP_GITEA_CLIENT" --arg client_secret "$WP_GITEA_SECRET" \
  --arg wp_token "$WP_TOKEN" --arg agent_image "$AGENT_IMAGE" --arg wp_repo_id "$WP_REPO_ID" \
  --arg wp_url "$WP_LOCAL_URL" \
  '{gitea_user:$gitea_user, gitea_pass:$gitea_pass, gitea_client_id:$client, gitea_client_secret:$client_secret, wp_token:$wp_token, agent_image:$agent_image, repo:"ecf/demo", wp_repo_id:($wp_repo_id|tonumber), woodpecker_url:$wp_url, gitea_url:"http://localhost:3000"}' \
  > state.json
chmod 600 state.json .env
log "SETUP-OK — state.json written (queue: $(curl -sf -H "Authorization: Bearer $WP_TOKEN" http://localhost:${WP_HTTP_PORT:-8000}/api/queue/info | jq -c .))"
