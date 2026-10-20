# CQ03A exact-SHA review / closure
- [ ] Verify native #560 predecessor closed and current integration material unchanged; JIT pack equals actual source base.
- [ ] Verify R-ARCH-STORE #563@6287849484 P0/P1/P2=0/0/0; no new authority or spec.
- [ ] Exact allowed source/tests only: packages/control-plane/src/store/sqlite.ts, packages/control-plane/src/store/records.ts, packages/control-plane/src/store/store-contract.ts, packages/control-plane/src/store/errors.ts, packages/control-plane/src/index.ts, related Store tests.
- [ ] Extract only record/type declarations, Store interface and ORIGINAL runtime error constructors once. Preserve every re-export and class identity across direct sqlite and index. Keep single DatabaseSync owner, constructor, BEGIN/ROLLBACK, schema head, CAS SQL and parameter order absolutely unchanged; no row codecs and no generic repository.
- [ ] control-plane tsc; Store + single-active + environment + runtime revisions; error identity and direct import oracles; nonroot real SQLite; reject cycles.
- [ ] Independent required code/security review on exact candidate HEAD.
- [ ] Node24, frozen pnpm, nonroot Linux targeted tests and typecheck record actual exits; none may be inferred from source-only work.
- [ ] Controller serial integration; refresh parallel sibling after first merge and merge CQ01 documentation last.
- [ ] CQ11 final Release independent.
