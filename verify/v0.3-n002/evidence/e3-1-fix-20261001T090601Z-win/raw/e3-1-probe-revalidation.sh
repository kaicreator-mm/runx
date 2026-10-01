#!/usr/bin/env bash
# E3-1 probe re-validation on REAL WSL2 Ubuntu (BIND dig 9.20.24).
# Probe-level only (NOT the full netns/nft E3 class): proves the OLD pipeline
# false-pass shape on a real dig, and that the NEW pipe-free parse judges
# dig's own exit status + answer section truthfully against a real resolver.
set -u
RESOLVER_OK="${1:?real resolver ip}"
RESOLVER_DEAD="${2:?unreachable resolver ip}"
NAME="example.com"

echo "dig: $(dig -v 2>&1 | head -1)"
echo "resolvers: reachable=$RESOLVER_OK unreachable=$RESOLVER_DEAD name=$NAME"
echo

echo "=== A: OLD readiness pipeline shape (dig +short ... | grep -q .) against UNREACHABLE $RESOLVER_DEAD"
dig +short +time=2 +tries=1 "@$RESOLVER_DEAD" "$NAME" | grep -q .
rc_a=$?
echo "A rc=$rc_a   (rc=0 here = the E3-1 FALSE PASS: grep judged non-empty failure chatter)"
echo

echo "=== B: NEW probe command (pipe-free) against UNREACHABLE $RESOLVER_DEAD — stdout/stderr separated:"
b_out="$(dig +short +time=2 +tries=1 "@$RESOLVER_DEAD" "$NAME" 2>/tmp/e3-1-b.err)"
rc_b=$?
b_err="$(cat /tmp/e3-1-b.err)"
echo "B rc=$rc_b stdout_bytes=${#b_out} stdout=[$b_out]"
echo "B stderr=[$b_err]"
echo

echo "=== C: NEW probe command (pipe-free) against REAL resolver $RESOLVER_OK:"
c_out="$(dig +short +time=2 +tries=1 "@$RESOLVER_OK" "$NAME" 2>/tmp/e3-1-c.err)"
rc_c=$?
c_err="$(cat /tmp/e3-1-c.err)"
echo "C rc=$rc_c stdout_bytes=${#c_out} stdout=[$c_out]"
echo "C stderr=[$c_err]"
echo

echo "=== D: judge A/B/C feeds with the EXACT gate parse (packages/network/src/gate-runtime.ts):"
node -e '
function judge(code, stdout, expectA) {
  const answers = stdout.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith(";"));
  const ok = code === 0 && answers.length >= 1 && (expectA === undefined || answers.includes(expectA));
  return { result: ok ? "PASS" : "FAIL", answers };
}
// A feed: the OLD pipeline exited 0 — under the NEW parse the same dig result
// (non-zero exit + chatter-only stdout) is judged on dig itself:
console.log("A old-pipeline rc=" + process.argv[1] + " (false-pass shape; new probe runs dig pipe-free and reads its own rc)");
console.log("B unreachable  ->", JSON.stringify(judge(Number(process.argv[2]), process.argv[3], undefined)));
console.log("C real         ->", JSON.stringify(judge(Number(process.argv[4]), process.argv[5], undefined)));
' "$rc_a" "$rc_b" "$b_out" "$rc_c" "$c_out"
echo
echo "=== E: expectA positive check against real answer (first real A of $NAME vs itself):"
real_a="$(printf '%s\n' "$c_out" | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' | head -1)"
echo "expectA candidate: $real_a"
node -e '
function judge(code, stdout, expectA) {
  const answers = stdout.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith(";"));
  const ok = code === 0 && answers.length >= 1 && (expectA === undefined || answers.includes(expectA));
  return { result: ok ? "PASS" : "FAIL", answers };
}
console.log("C with expectA=" + process.argv[1] + " ->", JSON.stringify(judge(Number(process.argv[2]), process.argv[3], process.argv[1])));
' "$real_a" "$rc_c" "$c_out"
