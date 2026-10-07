# V001 JIT Execution Contract

Issue: #39  
Task: `V001`  
Base: `version/v0.3.0@111ba81e9a62cdf1347888fe8ce8ccab901350d7`  
Branch: `task/v0.3-V001-validation-harness`  
Merge target: `version/v0.3.0`  
Agent freedom: `F1_BOUNDED_IMPLEMENTATION`  
Preferred executor: lower-cost/local Builder

## Authorities

- Frozen DAG: `docs/TASK-DAG-v0.3.md`
- Task Pack: `docs/implementation/v0.3/task-packs/V001_validation-harness.md`
- L3: `docs/implementation/v0.3/l3/V001_validation-harness.md`
- R002 adopted oracle: evidence `7890632fa5c2d8567d0b9579dfc9acdb41c116b3`, review #27
- R001 adopted oracle: research `50e303f6fc1266d3c6b6543108029bf89b73bc2d`, review #29

## Goal

Create deterministic reusable failure fixtures + evidence metadata without changing production behavior and without confusing local/integration evidence with E2/E3/release truth.

## Exact-base structure decision

Root `vitest.config.ts` runs `packages/*` projects. Therefore:

- behavior regressions stay beside the owning package under `packages/*/test/**`;
- cross-component validation-only evidence schema/scenario catalog belongs under `verify/harness/**` (or an equivalent validation-only path), not a new production package;
- do not add runtime dependencies solely for the harness.

## Allowed write set

- existing package-owned `test/**` helpers/fixtures needed by the scenario families;
- `verify/harness/**` validation-only schema, scenario metadata, sanitizer/validator scripts;
- validation docs directly describing evidence strength/identity.

Research-only files may be read/copied as oracle input but should not remain the production regression authority by path.

## Forbidden

- production behavior changes to make fixtures pass;
- changing Product/L2/Gate meaning;
- relabeling local deterministic output as E2/E3;
- weakening an adopted R001/R002 expected failure oracle;
- secrets/tokens/signed URLs/private keys in evidence;
- making V001 the Release Authority.

## Adopted scenarios to encode

### Execution

R002 exact failure must become a stable regression/oracle: same immutable assignment + delayed Preparing + continued heartbeat redelivery must be representable and expected to fail current code until E002 fixes it. V001 does not itself fix E002.

### Network

R001 scenario metadata must encode metadata deny, policy/enforcer identity/currentness, direct-IP/DNS bypass, budget action and enforcer availability as reusable validation scenarios. Local mocks/config generators may exercise shape/oracle only and MUST carry `scope=local`; repeated E3 remains N002/VAL001-owned.

## Evidence envelope

Implement/validate fields equivalent to L3:

`scenario_id`, `scenario_version`, `source_sha|candidate_sha`, `component`, `scope`, `real_under_test[]`, `fakes[]`, identities, injected_failure, expected, actual, `PASS|FAIL|BLOCKED|NOT_APPLICABLE`, timestamps, sanitized artifact refs, limitations.

`scope` must at least distinguish `local|integration|e2|e3|release`.

## Required commands

```bash
pnpm test
pnpm typecheck
```

Also execute any new `verify/harness` validator command documented by the implementation and run it twice against deterministic sample evidence to prove stable semantic output.

## Completion

One focused PR. Report exact HEAD, changed test/harness paths, deterministic repeated-run evidence, adopted R001/R002 oracle mapping, and proof that no local fixture is advertised as real E3/release evidence.