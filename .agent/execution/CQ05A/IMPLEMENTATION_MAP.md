# CQ05A implementation source map
Base source: `801c1b53473428ebef9e30d054ba52281c075d9b` (first CQ00 integrated; baseline untouched product modules).
Admin server.ts blob bd0606cdc475c27840bf1effc7c30c4cb36e727b; index.ts blob 1f39290219e60f44b898816be06fd46d0742c6a7; cp-client.ts blob 938740e39d3b9703e940e6619cd8245441373fae. Types and finite capability context only; server owns all auth and route registration.
Architecture: R-ARCH-ADMIN #566@6287863302 bounded design PASS P2=2. Verify old source anchors against actual JIT HEAD before editing; no sibling PR as an implicit input. Write boundaries: packages/admin/src/server.ts, packages/admin/src/server-types.ts, packages/admin/src/routes/read-context.ts, related Admin/type tests.
