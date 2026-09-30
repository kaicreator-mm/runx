#!/bin/bash
# job-run.sh — spawn a probe "job step process" (woodpecker local-backend
# parity: a DIRECT process on the worker host, no container). NOT production
# code. The only confinement is the per-job network namespace entered via
# nsenter — exactly the mechanism seam a future runner integration must own.
#
# usage: job-run.sh <job> <outfile> <command...>
# Writes the process group id to /run/ecf/active/<job>.pgid so the enforcer's
# terminate action can signal it; stdout/stderr land in <outfile>.
set -uo pipefail
job=$1; shift
out=$1; shift
RUN=/run/ecf
ns=$(jq -r '.addr.netns' "/dist/$job/gate.json")
proxy=$(jq -r '.addr.proxyEnv // empty' "/dist/$job/gate.json")
setsid nsenter --net="/var/run/netns/$ns" \
  env http_proxy="$proxy" https_proxy="$proxy" HTTP_PROXY="$proxy" HTTPS_PROXY="$proxy" \
  "$@" >"$out" 2>&1 &
pid=$!
echo "$pid" > "$RUN/active/$job.pgid"
printf '%s\n' "$pid"
