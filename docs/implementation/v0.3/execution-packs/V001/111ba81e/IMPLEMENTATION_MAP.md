# V001 Implementation Map

Exact base: `111ba81e9a62cdf1347888fe8ce8ccab901350d7`  
Issue: #39

## Validation-only shared layer

Preferred new validation-owned path:

```text
verify/harness/
  evidence.schema.json        # or equivalent machine-readable schema
  validate-evidence.mjs       # deterministic validator/sanitizer checks
  scenarios/                  # metadata/oracle definitions, no secrets
  README.md                   # scope/evidence-strength rules + command
```

Equivalent validation-only factoring is acceptable. Do not create a new production runtime package for V001.

## Existing package-owned regression anchors

### Provider

- `packages/provider-aliyun/test/acquire.test.ts`
- `packages/provider-aliyun/test/observe.test.ts`
- `packages/provider-aliyun/test/release.test.ts`
- `packages/provider-aliyun/test/gc.test.ts`
- corresponding Tencent provider tests

### Control Plane

- `packages/control-plane/test/store.test.ts`
- `packages/control-plane/test/gateway.test.ts`
- `packages/control-plane/test/scheduler.test.ts`

### Node Agent

- `packages/node-agent/test/agent.test.ts`
- `packages/node-agent/test/runner.test.ts`
- `packages/node-agent/test/reaper.test.ts`
- `packages/node-agent/test/logs.test.ts`

### Network local-only anchors

- `packages/network/test/policy.test.ts`
- `packages/network/test/classifier.test.ts`
- `packages/network/test/gateway-config.test.ts`
- `packages/network/test/accountant.test.ts`
- `packages/network/test/rate-limit.test.ts`

## Adopted research inputs

### R002

Read oracle from:

`research/v0.3-assignment-delivery@7890632fa5c2d8567d0b9579dfc9acdb41c116b3:packages/node-agent/test/assignment-redelivery.research.test.ts`

Migrate only the proven smallest regression/oracle into an owning production test path when appropriate. The research path itself is not long-term production-test authority.

### R001

Read real E3 scenario/evidence metadata from:

`research/v0.3-network-hard-gate@50e303f6fc1266d3c6b6543108029bf89b73bc2d:docs/research/v0.3/R001-network-hard-gate-report.md`

V001 may encode reusable scenario definitions but not copy the E3 result as if a local fixture can reproduce its strength.

## Minimal implementation sequence

1. Define and test evidence envelope/scope semantics in `verify/harness`.
2. Add sanitizer/secret negative checks.
3. Encode stable scenario IDs/version metadata for provider, ownership, execution and network families.
4. Migrate/seed the exact R002 regression at the narrowest owning package test seam without production fixes.
5. Encode R001 network cases as scenario definitions with explicit `scope=local` for local helpers and required-real-profile metadata for E3.
6. Run deterministic sample validation twice.
7. Run `pnpm test` + `pnpm typecheck`; classify pre-existing unrelated failures rather than weakening gates.
8. Open one focused PR; no production semantics changes.
