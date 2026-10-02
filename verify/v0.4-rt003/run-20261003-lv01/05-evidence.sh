#!/usr/bin/env bash
# RT003-P5 run-20261003-lv01 — step 05: evidence assembly + ONE evidence-only commit on the branch.
set -euo pipefail
cd /root/runx-rt003-p5
RUN=verify/v0.4-rt003/run-20261003-lv01
{
  echo "=== RT003-P5 evidence assembly ($(date -u +%FT%TZ)) ==="
  echo "--- remove runtime-only module-resolution symlink (not evidence) ---"
  rm -rf "$RUN/node_modules"
  echo "--- git status (expect only the run dir untracked) ---"
  git status --porcelain
  echo "--- record outcome line ---"
  node -e 'const r=require("./'"$RUN"'/p5-record.json"); console.log("outcome:",r.outcome,"assertions:",r.assertions.length,"all_pass:",r.assertions.every(a=>a.pass))'
  cat > "$RUN/host.txt" <<EOF2
host: WSL Ubuntu (ext4) on win32 10.0.26200; kernel $(uname -r)
node: $(node -v) at /usr/local/bin (real tuple)
pnpm: $(pnpm -v)
git: $(git --version)
tested_sha (C): 9e46c0435b776d59775cb6816991e6047339ccf8
tree (C): $(git rev-parse 9e46c0435b776d59775cb6816991e6047339ccf8^{tree})
branch head at run start: 8c9e9a5363a957fdae830ed8deea69b4e99375fb (= requested_head_sha of v0.4-RT003-V1; C..head touches only verify/v0.4-rt003/run-20261003-lb01/**)
branch: task/v0.4-RT003-revision-binding
date: $(date -u +%FT%TZ)
dispatch: v0.4-RT003-V1 (operator other:local-validator-01, PLATFORM_VALIDATOR, oracle RT003-P5 only — the five pack gates were run by B2 on the same C)
outcome: RT003-P5 real tuple PASS per p5-record.json (all assertions true)
real_tuple: WSL Ubuntu; docker client/server 29.1.3; buildx 0.30.1; docker-container builder runx-rt003-p5-builder created with network=host and buildkitd [registry."127.0.0.1:5000"] http=true; throwaway loopback registry:2 on 127.0.0.1:5000, no TLS, no auth; cold runtime = fresh privileged docker:dind (own dockerd, empty image store, dedicated user-defined bridge network runx-rt003-p5-net, registry resolved by container name — see p5-record.json cold_retrieval.deviation_note); all three destroyed after the run (04-teardown.txt)
infra_notes: validator-side infra retries only, no product/test file touched. (1) The first dind variant used --network host; its inner dockerd deleted the host docker0 bridge (twice), which the validator recovered by restarting the WSL docker daemon (shared woodpecker/gitea containers auto-restarted healthy). The final passing run uses the dedicated-bridge dind that never touches the host netns. (2) The throwaway registry was recreated twice after that collateral damage (original creation in 02-infra.txt); the final registry instance served the passing run.
EOF2
  echo "--- SHA256SUMS (repo-relative; excludes SHA256SUMS itself) ---"
  find "$RUN" -type f ! -name SHA256SUMS | sort | xargs sha256sum > "$RUN/SHA256SUMS"
  cat "$RUN/SHA256SUMS"
  echo "--- final file list ---"
  ls -la "$RUN"
  echo "--- commit (one evidence-only commit) ---"
  git add "$RUN"
  git status --porcelain
  git commit -q -m "chore(v0.4): record v0.4-RT003-V1 RT003-P5 real-tuple evidence for 9e46c04"
  git log --oneline -3
  git show --stat --format='commit %H%nparent %P' HEAD | head -30
  echo "--- C..HEAD delta check (expect only the new run dir) ---"
  git diff --name-only 8c9e9a5363a957fdae830ed8deea69b4e99375fb..HEAD
  echo "EVIDENCE_COMMIT=$(git rev-parse HEAD)"
  echo "exit=0"
} 2>&1 | tee /root/rt003-p5-logs/05-evidence.txt
tail -3 /root/rt003-p5-logs/05-evidence.txt
