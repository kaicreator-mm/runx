#!/bin/sh
# VAL002 blob-identity binding — binds the ACCEPTED task-level evidence to the
# candidate by BLOB IDENTITY (git ls-tree at HEAD = 794e6e1). NOT a re-run:
# each row asserts "the accepted evidence bytes are exactly these blobs in the
# candidate tree". Issue/comment references are recorded as accepted elsewhere
# (gh API unavailable during VAL001); the blob identities are the binding.
# Run from the VAL001 worktree root:
#   sh bind-accepted-evidence.sh <evidence-dir> > bound-evidence.tsv
set -eu
EV="$1"
cd "C:/Dev/xCode/runx-val002-wt"
CAND=$(git rev-parse HEAD)
TREE=$(git rev-parse HEAD^{tree})
echo "# candidate=$CAND tree=$TREE"
echo "# format: concern	blob_sha_at_candidate	path	what"
bind() {
  concern="$1"; path="$2"; what="$3"
  b=$(git ls-tree HEAD -- "$path" | awk '{print $3}')
  if [ -z "$b" ]; then echo "BIND-MISSING: $path" >&2; exit 1; fi
  printf '%s\t%s\t%s\t%s\n' "$concern" "$b" "$path" "$what"
}
# D001 — provider lifecycle/reconciliation (accepted task evidence)
bind D001 verify-reports/v2-lifecycle-aliyun.json "provider lifecycle record (aliyun)"
bind D001 verify-reports/v2-lifecycle-tencent.json "provider lifecycle record (tencent)"
bind D001 verify-reports/cleanup-aliyun-1790520484848.json "provider cleanup record"
bind D001 docs/implementation/v0.3/execution-packs/D001/2fad5a22/MANIFEST.yaml "D001 execution pack manifest"
# D002 — NodeImage durability (accepted task evidence; T09 regression re-passes in candidate full suite)
bind D002 docs/implementation/v0.3/execution-packs/D002/111ba81e/TEST_MATRIX.yaml "D002 test matrix (pack)"
bind D002 docs/implementation/v0.3/execution-packs/D002/111ba81e/SEMANTIC_KERNEL_SEED.md "D002 kernel seed (pack)"
bind D002 verify/v0.3-d003/evidence/d003-20260930-195714-linux/identity.md "carries D002 T09 registry-durability regression record"
# I001 — private worker image + provenance chain (live-rechecked in THIS packet raw/01+02+47)
bind I001 docs/implementation/v0.3/execution-packs/I001/111ba81e/evidence-r2/provider-image.json "provider image record"
bind I001 docs/implementation/v0.3/execution-packs/I001/111ba81e/evidence-r2/oss-digest.json "OSS object digest record"
bind I001 docs/implementation/v0.3/execution-packs/I001/111ba81e/evidence-r2/sealed-manifest.json "sealed worker manifest"
bind I001 docs/implementation/v0.3/execution-packs/I001/111ba81e/evidence-r2/build-manifest.json "image build manifest"
bind I001 docs/implementation/v0.3/execution-packs/I001/111ba81e/evidence-r2/provider-tuple.txt "provider validation tuple"
bind I001 docs/implementation/v0.3/execution-packs/I001/111ba81e/evidence-r2/cloud-state.json "I001 cloud state record"
# W001 — Woodpecker real path, AC9 7/7 record
bind W001 verify-reports/v3-woodpecker-ac9.json "AC9 7/7 real-path record"
bind W001 verify/woodpecker-local/run-ac9.sh "AC9 runner script"
bind W001 verify/v0.3-w-env/evidence/wenv-20261001-1245-win/identity.md "W-ENV build-host identity"
# S001 — admin bootstrap (#91)
bind S001 verify/v0.3-s001/evidence/s001-r4-20261001-014844/identity.txt "S001 r4 identity (accepted record)"
bind S001 verify/v0.3-s001/evidence/s001-r4-20261001-014844/SHA256SUMS "S001 r4 evidence digest manifest"
# D003 — SQLite single-active (#82)
bind D003 verify/v0.3-d003/evidence/d003-20260930-195714-linux/identity.md "D003 linux run identity"
bind D003 verify/v0.3-d003/evidence/d003-20260930-195714-win/identity.md "D003 windows run identity"
# E002 — assignment delivery/dedupe (#68)
bind E002 docs/implementation/v0.3/execution-packs/E002/e66f30ce/TEST_MATRIX.yaml "E002 test matrix (pack)"
bind E002 docs/implementation/v0.3/execution-packs/E002/e66f30ce/EXECUTION_CONTRACT.md "E002 execution contract (pack)"
# N002 — network hard gate REAL E3 (accepted)
bind N002 verify/v0.3-n002/evidence/e3-20261001T090601Z-aliyun-r1/identity.md "E3 run1 identity (22/22 final)"
bind N002 verify/v0.3-n002/evidence/e3-20261001T090601Z-aliyun-r2/identity.md "E3 run2 identity"
bind N002 verify/v0.3-n002/evidence/e3-20261001T090601Z-aliyun-r1/SHA256SUMS "E3 r1 evidence digests"
bind N002 verify/v0.3-n002/evidence/e3-20261001T090601Z-aliyun-r2/SHA256SUMS "E3 r2 evidence digests"
# INT001 — production wiring convergence (accepted; LOCAL builder gates only)
bind INT001 verify/v0.3-int001/evidence/int001-20261001T114408Z-win/identity.md "INT001 LOCAL builder identity + gate record"
