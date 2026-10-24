# CQ05A exact-SHA review / closure
- [ ] Verify native #560 predecessor closed and current integration material unchanged; JIT pack equals actual source base.
- [ ] Verify R-ARCH-ADMIN #566@6287863302 bounded design PASS P2=2; no new authority or spec.
- [ ] Exact allowed source/tests only: packages/admin/src/server.ts, packages/admin/src/server-types.ts, packages/admin/src/routes/read-context.ts, related Admin/type tests.
- [ ] Move public type declarations only, retain EXACT original Zod runtime values and public legacy exports. Define finite read-only server-injected capabilities; opaque server-minted authorized principal must be checked at runtime, no structural interface as sole security. Never inject raw CpClient/AdminStore/AdminRuntime or move any route/auth/tenant/CSRF/mutation. Fail closed for listLeases and get-by-id ownership uncertainty; preserve stronger /console/observations 503/403 logic.
- [ ] admin/CLI tsc public exports, role/tenant/CSRF/unauthorized negatives, direct route table unchanged, no CP call on denial; required independent security review.
- [ ] Independent required code/security review on exact candidate HEAD.
- [ ] Node24, frozen pnpm, nonroot Linux targeted tests and typecheck record actual exits; none may be inferred from source-only work.
- [ ] Controller serial integration; refresh parallel sibling after first merge and merge CQ01 documentation last.
- [ ] CQ11 final Release independent.
