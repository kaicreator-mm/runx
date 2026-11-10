#!/bin/sh
# ecf-agent-entry (v2) — Cell worker bootstrap entry (#825).
# Rendezvous: the Cell's central runx instance ONLY (star topology).
# No vendor-injected boot channel dependency; task kinds come from the manifest.
# NOTE: every retry/test uses `if` — NEVER `[ ... ] && cmd` — because this
# script runs under `set -eu` and a false test as the last command of a
# compound would exit the whole entry silently (found live in the Cell E3).
set -eu
LOG=/var/log/ecf-agent-entry.log
log(){ echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*" >>"$LOG" 2>&1 || true; echo "[ecf-agent-entry] $*" >/dev/console 2>&1 || true; }
fatal(){ log "FATAL $*"; exit 1; }

CELL_NFS='172.30.0.10:/export/cell'
BOOT_BUDGET=180
deadline=$(( $(date +%s) + BOOT_BUDGET ))

# 1. identity — the one read-only vendor primitive (metadata service).
IID=""
i=0
while [ -z "$IID" ]; do
  if [ "$i" -ge 15 ]; then break; fi
  IID=$(curl -fsS --max-time 5 http://100.100.100.200/latest/meta-data/instance-id 2>/dev/null || true)
  i=$((i + 1))
  if [ -z "$IID" ]; then sleep 2; fi
done
if [ -z "$IID" ]; then fatal "no instance id from metadata service after $i tries"; fi
log "instance id: $IID"

# 2. mount the Cell NFS export (the central runx instance).
mkdir -p /cell
mounted=no
while [ "$mounted" = "no" ]; do
  if [ "$(date +%s)" -ge "$deadline" ]; then fatal "cell nfs mount failed within budget: $CELL_NFS"; fi
  if mount -t nfs4 -o rw,soft,timeo=50,retrans=2 "$CELL_NFS" /cell 2>>"$LOG"; then
    mounted=yes
  else
    sleep 2
  fi
done
log "cell nfs mounted: $CELL_NFS"

# 3. read THIS worker's manifest — wait out the writer race, then fail closed.
MANIFEST=/cell/agent-boot/$IID.json
while [ ! -f "$MANIFEST" ]; do
  if [ "$(date +%s)" -ge "$deadline" ]; then fatal "no bootstrap manifest at $MANIFEST"; fi
  sleep 2
done
node /usr/local/lib/ecf/manifest-check.mjs "$MANIFEST" "$IID" || fatal "manifest invalid (identity/kind/lease fields)"
KIND=$(node /usr/local/lib/ecf/manifest-kind.mjs "$MANIFEST")
log "manifest ok, kind: $KIND"

# 4. dispatch — handlers are staged on the Cell NFS by the runx control side.
HANDLER=/cell/agent-boot/handlers/$KIND.sh
[ -x "$HANDLER" ] || fatal "handler missing: $HANDLER"
log "exec $HANDLER"
exec "$HANDLER" "$MANIFEST"
