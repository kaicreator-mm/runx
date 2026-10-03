# ENV003 review checklist — DRAFT

> A reviewer must return BLOCKED/PACK_INVALID if this pack still contains `<BIND_AT_ENV002_MERGE>` or was not rebound by the Controller after ENV002 merge.

## Authority/currentness

- [ ] Exact candidate HEAD/tree and target `version/v0.4.0` are recorded.
- [ ] W1-R1 §ENV003 authority is `b418ca97edda627557426fefdc7db75162f69424` / blob `75326dcf0122d5b562929100955a2c6c5771b6af`.
- [ ] Actual `ENV002@<40-hex>` and NET001 completion identities are bound and ancestral/current as required.
- [ ] No literal bind placeholder remains; material-path drift and S2/S3 ownership were checked at binding/claim.
- [ ] Shared-file edits match the bound web/local split and local shared files have zero unauthorized deletions.

## Contract / K1 full-envelope fencing

- [ ] Typed command/result schemas include env, generation, owner, incarnation, operation/execution and allocation fence identity.
- [ ] Full-envelope currentness is enforced at the exported CP admission/transaction surface, not only by a helper.
- [ ] `ENV003-DC-K1-generation/owner/incarnation/operation/lease` directly construct stale public inputs and prove zero authoritative mutation.
- [ ] Mismatched results are retained only as sanitized evidence; they cannot advance Environment/operation/execution state.

## K2 capability-before-send

- [ ] Environment send is impossible through the exported registry without successful ENV001 capability negotiation for protocol/workspace/NET001 tuple.
- [ ] Legacy/incompatible agents receive zero Environment commands in `ENV003-N3` and DC tests.
- [ ] Legacy Job assignment/heartbeat/status paths are unchanged (`ENV003-F4`).

## K3 quiescence

- [ ] Idle requires owned descendants absent, owned workload/container absent, verified NET001 gate teardown and authoritative fenced execution-terminal admission.
- [ ] Parent shell exit alone cannot produce idle.
- [ ] F2 real/unit adversarial cases cover background descendants and failed teardown.
- [ ] Timeout/cancel/error paths all run cleanup and refuse false idle/success claims.

## K4 allocation retention

- [ ] No ENV003 path calls Environment allocation release or sets owner ended_at.
- [ ] P2/DC release-spy tests prove allocation identity unchanged on success/failure/timeout/cancel.
- [ ] Generic Job `handleTerminal`/lease cleanup is not reused for Environment commands.

## K5 incarnation/dedupe

- [ ] New incarnation revokes prior execution authority.
- [ ] F1 maps in-flight old authority to interrupted/ambiguous and never reattaches/replays.
- [ ] N2 same immutable command/execution redelivery launches once; conflicting same identity fails closed.
- [ ] There is no automatic replay for side-effect commands.

## K6 Workspace Root / seed

- [ ] Workspace Root is derived only from validated owner identity under an agent-owned Environment root and cannot be caller-selected/escaped.
- [ ] Root is outside Job scratch and not removed by Job finally cleanup.
- [ ] Seed only consumes bound CHK001-validated layout/source authority; absolute/traversal/symlink/special entries fail before unsafe writes.
- [ ] Seed API cannot carry/execute hook/ENTRYPOINT/command authority.
- [ ] Prebuilt-only create produces an empty root when no authorized seed exists.

## Execution/result behavior

- [ ] P1 captures explicit argv/env/workdir, bounded timeout/cancel, private stdout/stderr refs and exact exit/result history.
- [ ] Exactly one execution per owner is admitted locally and by ENV002 authority.
- [ ] NET001 adapter is the only OCI path; no bridge/host/ungated/process fallback for Environment execution.
- [ ] Owner labels use env/owner/generation and are verified before destructive cleanup.
- [ ] Create verification reports owner + actual digest + root materialized + enforcer ready only when all are true.
- [ ] F3 node/operator loss is unavailable/ambiguous, never fabricated RELEASED.

## Scope / composition

- [ ] No Save/Restore/Release/Resume implementation.
- [ ] No allocator/scheduler/policy/public API/UI changes.
- [ ] No generic Job terminal semantic change or broad JobRunner rewrite.
- [ ] RES001/RES002/WIR001 future wiring is absent.
- [ ] ENV002 consumed method/type names exactly match the landed/bound dependency.

## §3c direct-construction coverage

- [ ] Every ENV003-K1..K6 has at least one named `ENV003-DC-*` public-surface adversarial test.
- [ ] Builder report maps every checklist/K/oracle ID -> code location -> positive + adversarial test.
- [ ] Missing row/test is blocker before review dispatch.

## Gates/evidence

- [ ] Focused L3 exists and maps all K/P/N/F authority and exact transaction/export ownership.
- [ ] Exact tested code SHA C/tree and commands/counts are recorded; evidence-only E, if any, changes only `verify/v0.4-env003/**`.
- [ ] Bound package typechecks/focused suites/full `pnpm typecheck`/`pnpm test` PASS with counts >= binding baseline.
- [ ] ENV003-P5 is separate exact-SHA real Linux root + Docker + nft evidence; fake/unit evidence is never substituted.
- [ ] Real tests own private fixtures, never use host networking for nested daemons and never restart shared services.
