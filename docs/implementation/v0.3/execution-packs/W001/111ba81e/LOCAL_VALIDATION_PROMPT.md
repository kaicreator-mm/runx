# W001 Local Validation Handoff

Validate and, only where explicitly authorized below, minimally repair `kaicreator-mm/runx` W001 / Issue #37 on branch `task/v0.3-W001-woodpecker-318`.

## Authority

- Task: W001 / #37
- execution base: `111ba81e9a62cdf1347888fe8ce8ccab901350d7`
- target: `version/v0.3.0`
- upstream compatibility pin: `woodpecker-ci/woodpecker v3.18.1@128113e5efa7272a057b41288baf1d02f11de57b`
- Task Pack: `docs/implementation/v0.3/task-packs/W001_woodpecker-adapter.md`
- L3: `docs/implementation/v0.3/l3/W001_woodpecker-adapter.md`
- Execution Pack: this directory

Before running, fetch the task branch and bind all results to its current exact HEAD. Do not silently rebase.

## Controller-established 3.18.1 facts

At the pinned upstream revision:

- agent auth reads `WOODPECKER_AGENT_SECRET` / `WOODPECKER_AGENT_SECRET_FILE`; `WOODPECKER_AGENT_TOKEN` is not an agent config source;
- `WOODPECKER_MAX_WORKFLOWS` defaults to 1;
- `/api/queue/info` exposes pending/running/waiting-on-deps task slices plus `stats.*_count` and may serialize nil slices as null;
- `POST /api/agents` returns a created Agent with generated token; DELETE `/api/agents/:id` is the server-side cleanup seam.

Do not replace those facts with historical v3.8 observations.

## Baseline verification-fixture defect that must be repaired first

The exact execution base already contains a corrupted `verify/woodpecker-local/run-ac9.sh`: after the first complete final

```bash
if [ "$FAIL_COUNT" = "0" ]; then
  ...
else
  ...
fi
```

there is a duplicated/truncated old tail beginning with a stray `|| true)` and repeated cleanup/assertion code.

This is not caused by the 3.18.1 adapter changes, but AC9 cannot be decision-grade until fixed.

Authorized repair on the SAME W001 branch:

1. remove only the duplicate/truncated content after the first complete final `fi`;
2. update WSL-only comments/node IDs to neutral Docker-host wording only if needed for the actual host;
3. do not alter AC9 assertions/product semantics as part of this cleanup;
4. prove syntax with:

```bash
bash -n verify/woodpecker-local/run-ac9.sh
```

If more than this minimal cleanup is required, report `BLOCKED_FIXTURE_REPAIR_SCOPE`.

## Repository gates

```bash
pnpm --filter @ecf/woodpecker typecheck
pnpm --filter @ecf/woodpecker test
pnpm typecheck
pnpm test
```

Pay particular attention to:

- bootstrap emits `WOODPECKER_AGENT_SECRET`, not `WOODPECKER_AGENT_TOKEN`;
- MAX_WORKFLOWS remains exactly 1;
- `{}` or partial unknown queue wire shapes fail closed rather than producing zero demand;
- v3.18.1 null/task-array + stats queue shapes normalize correctly;
- create-agent rollback removes the new WP record only when no live ECF lease exists;
- ambiguous acquire with a live lease preserves the WP record;
- idle release removes ECF-owned WP agent record;
- repeated tick remains idempotent.

## Real 3.18.1 profile

On an authorized Linux Docker host:

```bash
cd verify/woodpecker-local
WP_SERVER_IMAGE=woodpeckerci/woodpecker-server:v3.18.1 \
WP_AGENT_TAG=v3.18.1 \
sudo -E bash ./setup.sh

sudo -E bash ./run-ac9.sh
```

Record, sanitized:

- exact runx HEAD;
- server image identity;
- agent digest from generated `state.json` WITHOUT leaking any other state/token fields;
- AC9 pass/fail count;
- whether queue/agent APIs matched the pinned 3.18.1 contract;
- no committed `.env`, `.gitea-pass`, `state.json`, admin/agent/OAuth tokens.

Fixture/unit PASS is not equivalent to this real local integration PASS.

## Stop conditions

STOP rather than broaden W001 if passing requires:

- Generic Job/Lease/provider/network contract changes;
- new Woodpecker autoscaling authority outside ECF;
- credential authority changes;
- relaxing malformed-response fail-closed behavior;
- changing `WOODPECKER_MAX_WORKFLOWS=1`;
- production changes justified only by the broken AC9 baseline script.

## Required closeout

Post to #37 and the W001 PR:

```text
VALIDATED_HEAD=<sha>
AC9_SCRIPT_SYNTAX=PASS|FAIL
WOODPECKER_TYPECHECK=PASS|FAIL|BLOCKED
WOODPECKER_TEST=PASS|FAIL|BLOCKED
PNPM_TYPECHECK=PASS|FAIL|BLOCKED
PNPM_TEST=PASS|FAIL|BLOCKED
WP318_REAL_PROFILE=PASS|FAIL|BLOCKED
SERVER_IMAGE=<sanitized identity>
AGENT_DIGEST=<digest only>
QUEUE_SHAPE=PASS|FAIL
AGENT_SECRET_ENV=PASS|FAIL
MAX_WORKFLOWS=PASS|FAIL
ROLLBACK=PASS|FAIL
SECRETS_COMMITTED=NO|YES
FINDINGS=P0:<n>,P1:<n>,P2:<n>,P3:<n>
FINAL=PASS|CHANGES_REQUIRED|BLOCKED
```

Do not merge. W001 review remains recommended; if the final patch changes release image/bootstrap security behavior beyond the frozen adapter scope, escalate review to REQUIRED.
