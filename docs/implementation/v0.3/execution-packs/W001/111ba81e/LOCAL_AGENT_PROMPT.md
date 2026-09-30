# W001 Builder Handoff

Execute `kaicreator-mm/runx` Issue #37 on branch `task/v0.3-W001-woodpecker-318`.

You are the bounded lower-cost/local Builder. Read, in order:

1. `docs/implementation/v0.3/task-packs/W001_woodpecker-adapter.md`
2. `docs/implementation/v0.3/l3/W001_woodpecker-adapter.md`
3. every file in `docs/implementation/v0.3/execution-packs/W001/111ba81e/`

Exact execution base is `111ba81e9a62cdf1347888fe8ce8ccab901350d7`. Upstream compatibility authority is `woodpecker-ci/woodpecker v3.18.1@128113e5efa7272a057b41288baf1d02f11de57b`.

Retarget/harden the existing `verify/woodpecker-local/**` profile from historical 3.8 defaults to the 3.18.1 tuple and make adapter/bootstrap assumptions evidence-backed. Do not create a second verification stack. Preserve ECF lifecycle authority and `WOODPECKER_MAX_WORKFLOWS=1` unless exact evidence contradicts it; contradiction means STOP and escalate.

Forbidden: Generic Job/Lease/Provider redesign, credential-authority changes, provider/network work, upstream autoscaler takeover, real secrets in fixtures/logs.

Run focused + regression gates; execute the real 3.18.1 local profile when an authorized Docker/Ubuntu host is available and classify fixture evidence separately from real integration evidence.

On completion commit only W001-owned changes, report exact HEAD/results to #37, open one focused PR to `version/v0.3.0`, and do not self-merge.